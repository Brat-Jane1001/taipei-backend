/**
 * bus.js - 公車路線、即時位置與站牌到站時間（台北市＋新北市）
 * - 嚴格比對 RouteName.Zh_tw（去空白後完全一致），避免 307 混入 307西藏
 * - 支援 city=Taipei | NewTaipei | ALL（跨雙北自動合併去重）
 * - 新增 GET /api/bus/stops?route=307（回傳去/返程站牌座標與即時預估到站）
 */

const TDX_BASE  = 'https://tdx.transportdata.tw/api/basic';
const TDX_TOKEN = 'https://tdx.transportdata.tw/auth/realms/TDXConnect/protocol/openid-connect/token';

const CITIES = ['Taipei', 'NewTaipei'];

const ROUTES_TTL_MS = 12 * 3600 * 1000;
const STOPS_TTL_MS  = 30 * 60 * 1000;
const LIVE_TTL_MS   = 15 * 1000;
const LIVE_STALE_MS = 90 * 1000;
const MAX_LIVE_KEYS = 200;
const MAX_BUSES     = 120;

const ROUTE_NAME_RE = /^[0-9A-Za-z\u4e00-\u9fff()（）\-]{1,24}$/;
const normRoute = (s) => String(s || '').replace(/\s+/g, '').toLowerCase();

// ───────── TDX 存取 ─────────
let token = { value: null, exp: 0 };
let tokenInflight = null;

async function getToken(force = false) {
  if (!force && token.value && Date.now() < token.exp) return token.value;
  if (tokenInflight) return tokenInflight;

  const id = process.env.TDX_CLIENT_ID;
  const secret = process.env.TDX_CLIENT_SECRET;
  if (!id || !secret) throw Object.assign(new Error('TDX credentials are not configured'), { code: 'no_credentials' });

  tokenInflight = (async () => {
    const res = await fetch(TDX_TOKEN, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'client_credentials', client_id: id, client_secret: secret }),
    });
    if (!res.ok) throw Object.assign(new Error(`TDX token failed (${res.status})`), { code: 'token' });
    const j = await res.json();
    token = { value: j.access_token, exp: Date.now() + Math.max((j.expires_in || 600) - 120, 60) * 1000 };
    return token.value;
  })().finally(() => { tokenInflight = null; });

  return tokenInflight;
}

async function tdx(path, retry = true) {
  const t = await getToken();
  const res = await fetch(`${TDX_BASE}${path}`, { headers: { Authorization: `Bearer ${t}`, Accept: 'application/json' } });
  if (res.status === 401 && retry) { await getToken(true); return tdx(path, false); }
  if (res.status === 429) throw Object.assign(new Error('TDX rate limited'), { code: 'rate' });
  if (!res.ok) throw Object.assign(new Error(`TDX ${res.status}`), { code: 'upstream' });
  const j = await res.json();
  return Array.isArray(j) ? j : (j?.value ?? []);
}

// ───────── 路線清單 ─────────
let routesCache = { data: null, at: 0 };
let routesInflight = null;

async function loadRoutes() {
  const lists = await Promise.all(CITIES.map(async (city) => {
    const rows = await tdx(
      `/v2/Bus/Route/City/${city}?$select=RouteUID,RouteName,DepartureStopNameZh,DestinationStopNameZh&$format=JSON`
    );
    return rows.map(r => ({
      n: r?.RouteName?.Zh_tw || '',
      c: city,
      f: r?.DepartureStopNameZh || '',
      t: r?.DestinationStopNameZh || '',
    }));
  }));

  const seen = new Set();
  const out = [];
  for (const r of lists.flat()) {
    if (!r.n || !ROUTE_NAME_RE.test(r.n)) continue;
    const key = `${r.c}:${r.n}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(r);
  }
  return out;
}

async function getRoutes() {
  const fresh = routesCache.data && Date.now() - routesCache.at < ROUTES_TTL_MS;
  if (fresh) return routesCache;
  if (!routesInflight) {
    routesInflight = loadRoutes()
      .then(data => { routesCache = { data, at: Date.now() }; return routesCache; })
      .finally(() => { routesInflight = null; });
  }
  try {
    return await routesInflight;
  } catch (e) {
    if (routesCache.data) return routesCache;
    throw e;
  }
}

// ───────── 即時位置（嚴格比對路線名＋跨雙北合併去重）─────────
const live = new Map();

function normalizeBuses(rows, targetRoute) {
  const want = normRoute(targetRoute);
  const seen = new Set();
  const out = [];
  for (const b of rows) {
    if (want && normRoute(b?.RouteName?.Zh_tw) !== want) continue;
    const lat = b?.BusPosition?.PositionLat;
    const lng = b?.BusPosition?.PositionLon;
    if (typeof lat !== 'number' || typeof lng !== 'number') continue;
    if (b.DutyStatus === 2) continue;
    const plate = String(b.PlateNumb || '');
    const dir = b.Direction === 1 ? 1 : 0;
    const dedupKey = plate ? `${plate}:${dir}` : `${lat},${lng}`;
    if (seen.has(dedupKey)) continue;
    seen.add(dedupKey);
    out.push({
      id: plate,
      d:  dir,
      lat, lng,
      h:  Math.round(b.Azimuth ?? b.Bearing ?? 0),
      v:  Math.round(b.Speed ?? 0),
      t:  b.GPSTime || b.SrcUpdateTime || null,
    });
    if (out.length >= MAX_BUSES) break;
  }
  return out;
}

async function getLive(cityParam, route) {
  const cities = CITIES.includes(cityParam) ? [cityParam] : CITIES;
  const key = `${cities.join('+')}:${normRoute(route)}`;
  let e = live.get(key);
  const now = Date.now();

  if (e?.data && now - e.at < LIVE_TTL_MS) return { buses: e.data, fetchedAt: e.at };

  if (!e) {
    if (live.size >= MAX_LIVE_KEYS) {
      const oldest = [...live.entries()].sort((a, b) => a[1].at - b[1].at)[0];
      if (oldest) live.delete(oldest[0]);
    }
    e = { data: null, at: 0, inflight: null };
    live.set(key, e);
  }

  if (!e.inflight) {
    e.inflight = Promise.all(
      cities.map(c =>
        tdx(`/v2/Bus/RealTimeByFrequency/City/${c}/${encodeURIComponent(route)}?$format=JSON`).catch(() => [])
      )
    )
      .then(lists => { e.data = normalizeBuses(lists.flat(), route); e.at = Date.now(); })
      .finally(() => { e.inflight = null; });
  }

  try {
    await e.inflight;
  } catch (err) {
    if (e.data && Date.now() - e.at < LIVE_STALE_MS) return { buses: e.data, fetchedAt: e.at, stale: true };
    throw err;
  }
  return { buses: e.data, fetchedAt: e.at };
}

// ───────── 去返程站牌與即時到站時間 ─────────
const stopsCache = new Map();

function formatEtaLabel(stopStatus, estimateTime) {
  if (stopStatus === 0 && typeof estimateTime === 'number') {
    return estimateTime <= 60 ? '即將進站' : `${Math.round(estimateTime / 60)} 分鐘`;
  }
  if (stopStatus === 2) return '交管不停靠';
  if (stopStatus === 3) return '末班已過';
  if (stopStatus === 4) return '今日未營運';
  return '尚未發車';
}

async function getStopsWithEta(cityParam, route) {
  const cities = CITIES.includes(cityParam) ? [cityParam] : CITIES;
  const want = normRoute(route);
  const cacheKey = `${cities.join('+')}:${want}`;

  let entry = stopsCache.get(cacheKey);
  if (!entry || Date.now() - entry.at >= STOPS_TTL_MS) {
    const rawLists = await Promise.all(
      cities.map(c =>
        tdx(`/v2/Bus/StopOfRoute/City/${c}/${encodeURIComponent(route)}?$format=JSON`)
          .then(rows => rows.map(r => ({ city: c, r })))
          .catch(() => [])
      )
    );
    const seen = new Set();
    const matchedCities = new Set();
    const baseStops = [];
    for (const { city, r } of rawLists.flat()) {
      if (normRoute(r?.RouteName?.Zh_tw) !== want) continue;
      matchedCities.add(city);
      const dir = r.Direction === 1 ? 1 : 0;
      for (const s of r.Stops || []) {
        const lat = Number(s?.StopPosition?.PositionLat);
        const lng = Number(s?.StopPosition?.PositionLon);
        const name = s?.StopName?.Zh_tw || '';
        if (!name || !Number.isFinite(lat) || !Number.isFinite(lng)) continue;
        const uidKey = `${s.StopUID || name}-${dir}`;
        if (seen.has(uidKey)) continue;
        seen.add(uidKey);
        baseStops.push({ uid: s.StopUID || uidKey, uidKey, name, lat, lng, d: dir, seq: Number(s.StopSequence || 0) });
      }
    }
    entry = { at: Date.now(), stops: baseStops, cities: [...matchedCities] };
    if (baseStops.length > 0) stopsCache.set(cacheKey, entry);
  }

  if (!entry.stops.length) return [];

  const etaLists = await Promise.all(
    entry.cities.map(c =>
      tdx(`/v2/Bus/EstimatedTimeOfArrival/City/${c}/${encodeURIComponent(route)}?$format=JSON`).catch(() => [])
    )
  );
  const etaMap = new Map();
  for (const e of etaLists.flat()) {
    if (normRoute(e?.RouteName?.Zh_tw) !== want) continue;
    const key = `${e.StopUID || e.StopName?.Zh_tw}-${e.Direction ?? 0}`;
    if (!etaMap.has(key)) etaMap.set(key, formatEtaLabel(e.StopStatus, e.EstimateTime));
  }

  return entry.stops.map(({ uidKey, ...rest }) => ({
    ...rest,
    eta: etaMap.get(uidKey) || '尚未發車',
  }));
}

// ───────── 簡易限流（每 IP 每分鐘）─────────
const hits = new Map();
function rateLimit(limit = 60) {
  return (req, res, next) => {
    const now = Date.now();
    const key = req.ip || 'unknown';
    const h = hits.get(key);
    if (!h || now - h.start > 60_000) { hits.set(key, { start: now, n: 1 }); return next(); }
    if (++h.n > limit) {
      res.set('Retry-After', '30');
      return res.status(429).json({ success: false, message: 'Too many requests, slow down' });
    }
    next();
  };
}
setInterval(() => {
  const cutoff = Date.now() - 120_000;
  for (const [k, v] of hits) if (v.start < cutoff) hits.delete(k);
  for (const [k, v] of live) if (Date.now() - v.at > 5 * 60_000 && !v.inflight) live.delete(k);
}, 60_000).unref();

// ───────── Express 路由 ─────────
function mountBus(app, { fail }) {
  const upstreamError = (res, e) => {
    console.error('[bus]', e.message);
    if (e.code === 'no_credentials') return fail(res, 503, 'Bus data is not configured on the server');
    if (e.code === 'rate')           return fail(res, 503, 'Bus data is busy, try again in a moment');
    return fail(res, 502, 'Bus data is temporarily unavailable');
  };

  app.get('/api/bus/routes', rateLimit(30), async (req, res) => {
    try {
      const { data, at } = await getRoutes();
      res.set('Cache-Control', 'public, max-age=3600');
      res.json({ success: true, data, updated_at: new Date(at).toISOString() });
    } catch (e) { upstreamError(res, e); }
  });

  // GET /api/bus/live?route=307（不帶 city 或帶 city=ALL 自動跨雙北查詢）
  app.get('/api/bus/live', rateLimit(60), async (req, res) => {
    const city  = String(req.query.city || 'ALL');
    const route = String(req.query.route || '').trim();
    if (city !== 'ALL' && !CITIES.includes(city)) return fail(res, 400, 'city must be Taipei, NewTaipei, or ALL');
    if (!ROUTE_NAME_RE.test(route)) return fail(res, 400, 'Invalid route name');
    try {
      const { buses, fetchedAt, stale } = await getLive(city, route);
      res.json({
        success: true,
        data: { buses, fetched_at: new Date(fetchedAt).toISOString(), ttl: LIVE_TTL_MS / 1000, stale: !!stale },
      });
    } catch (e) { upstreamError(res, e); }
  });

  // GET /api/bus/stops?route=307（跨雙北去返程站牌＋預估到站時間）
  app.get('/api/bus/stops', rateLimit(60), async (req, res) => {
    const city  = String(req.query.city || 'ALL');
    const route = String(req.query.route || '').trim();
    if (city !== 'ALL' && !CITIES.includes(city)) return fail(res, 400, 'city must be Taipei, NewTaipei, or ALL');
    if (!ROUTE_NAME_RE.test(route)) return fail(res, 400, 'Invalid route name');
    try {
      const stops = await getStopsWithEta(city, route);
      res.json({ success: true, data: { stops } });
    } catch (e) { upstreamError(res, e); }
  });
}

module.exports = mountBus;
module.exports._internals = { normalizeBuses, getLive, getRoutes, getStopsWithEta, ROUTE_NAME_RE };