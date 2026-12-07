/**
 * Taipei Digital Twin - Backend API
 * Express + Supabase (PostgreSQL) + TDX Bus
 */
require('dotenv').config();
const crypto  = require('crypto');
const express = require('express');
const cors    = require('cors');
const { createClient } = require('@supabase/supabase-js');

const app  = express();
const PORT = process.env.PORT || 3000;

const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_KEY
);

app.set('trust proxy', 1);
app.use(cors());
app.use(express.json({ limit: '100kb' }));

// ============================================================
// 高併發記憶體快取
// ============================================================
const memCache = new Map();
function getCache(key) {
  const hit = memCache.get(key);
  if (!hit) return null;
  if (Date.now() > hit.exp) {
    memCache.delete(key);
    return null;
  }
  return hit.val;
}
function setCache(key, val, ttlMs) {
  if (memCache.size > 500) {
    const firstKey = memCache.keys().next().value;
    memCache.delete(firstKey);
  }
  memCache.set(key, { val, exp: Date.now() + ttlMs });
}

// ============================================================
// 共用工具與密碼雜湊
// ============================================================
const UUID_RE   = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DEVICE_RE = /^[A-Za-z0-9_.:-]{8,80}$/;

const fail = (res, status, message) => res.status(status).json({ success: false, message });

function serverError(res, e, where) {
  console.error(`[${where}]`, e); return fail(res, 500, e?.message \vert{}\vert{} 'Server error'); }  function hashPassword(password) { const salt = crypto.randomBytes(16).toString('hex'); const hash = crypto.scryptSync(String(password), salt, 64).toString('hex'); return `${salt}:${hash}`; }  function verifyPassword(password, stored) { if (!stored) return false; // 兼容舊版 sha256 無冒號雜湊與新版 scrypt 雜湊 if (!stored.includes(':')) { const sha = crypto.createHash('sha256').update(String(password)).digest('hex'); return sha === stored; } const [salt, key] = stored.split(':'); const hashBuffer = crypto.scryptSync(String(password), salt, 64); const keyBuffer = Buffer.from(key, 'hex'); if (hashBuffer.length !== keyBuffer.length) return false; return crypto.timingSafeEqual(hashBuffer, keyBuffer); }  function requireAdmin(req, res, next) { const want = process.env.ADMIN_KEY \vert{}\vert{} ''; if (!want) return fail(res, 503, 'ADMIN_KEY is not configured on the server'); const given = Buffer.from(req.get('x-admin-key') \vert{}\vert{} ''); const wantB = Buffer.from(want); if (given.length !== wantB.length \vert{}\vert{} !crypto.timingSafeEqual(given, wantB)) { return fail(res, 401, 'Invalid admin key'); } next(); }  function getDeviceId(req) { const v = (req.get('x-device-id') \vert{}\vert{} '').trim(); return DEVICE_RE.test(v) ? v : null; }  function requireDevice(req, res, next) { const id = getDeviceId(req); if (!id) return fail(res, 400, 'Missing or invalid x-device-id'); req.deviceId = id; next(); }  const cleanText = (v, max) => (typeof v === 'string' ? v.trim().slice(0, max) : '');  function formatUserResponse(row) { return { id: row.id, user_key: row.user_key, google_sub: row.google_sub \vert{}\vert{} undefined, email: row.email \vert{}\vert{} '', name: row.display_name \vert{}\vert{} '台北探索者', avatar: row.avatar_url \vert{}\vert{} '', knn_prefs: row.knn_prefs \vert{}\vert{} {}, swipe_count: row.swipe_count \vert{}\vert{} 0, visit_history: row.visit_history \vert{}\vert{} [], isGuest: row.auth_provider === 'guest', provider: row.auth_provider \vert{}\vert{} 'local', }; }  // ============================================================ // 健康檢查 // ============================================================ app.get('/', (req, res) => { res.json({ status: 'ok', message: 'Taipei Digital Twin API', time: new Date().toISOString() }); });  // ============================================================ // 1. 訪客登入（裝置永久綁定） & 2. 帳號密碼登入 / 註冊（寫入 app_users） // ============================================================ async function handleAuthLogin(req, res) { try { const { mode, account, password, deviceId, isSignUp } = req.body \vert{}\vert{} {}; const cleanAcc = cleanText(account, 60).toLowerCase(); const cleanDev = cleanText(deviceId, 80);  const isGuestMode = mode === 'guest' \vert{}\vert{} (!cleanAcc && !!cleanDev);  // (A) 訪客裝置 ID 登入 if (isGuestMode) { if (!cleanDev) return fail(res, 400, '缺少裝置識別碼，無法建立訪客紀錄'); const userKey = `guest_${cleanDev}`;

      const { data: existing, error: qErr } = await supabase
        .from('app_users')
        .select('*')
        .eq('user_key', userKey)
        .maybeSingle();
      if (qErr) throw qErr;

      if (existing) {
        await supabase
          .from('app_users')
          .update({ last_login_at: new Date().toISOString() })
          .eq('user_key', userKey);
        return res.json({ success: true, user: formatUserResponse(existing) });
      }

      const { data: saved, error: insErr } = await supabase
        .from('app_users')
        .insert({
          user_key: userKey,
          auth_provider: 'guest',
          display_name: `訪客旅人_${cleanDev.slice(-4)}`, knn_prefs: {}, swipe_count: 0, visit_history: [], last_login_at: new Date().toISOString(), }) .select('*') .single();  if (insErr) throw insErr; return res.json({ success: true, user: formatUserResponse(saved) }); }  // (B) 帳號密碼註冊 / 登入 if (!cleanAcc) return fail(res, 400, '請輸入帳號或電子郵件'); if (!password \vert{}\vert{} String(password).trim().length < 4) { return fail(res, 400, '密碼長度至少需要 4 個字元'); }  const userKey = `local_${cleanAcc}`;
    const { data: existing, error: findErr } = await supabase
      .from('app_users')
      .select('*')
      .eq('user_key', userKey)
      .maybeSingle();

    if (findErr) throw findErr;

    if (isSignUp) {
      if (existing) {
        return fail(res, 409, '此帳號已被註冊，請直接切換至登入');
      }

      const rawDisplay = cleanText(account, 30);
      const displayName = rawDisplay.includes('@') ? rawDisplay.split('@')[0] : rawDisplay;

      const { data: created, error: createErr } = await supabase
        .from('app_users')
        .insert({
          user_key: userKey,
          auth_provider: 'local',
          account: cleanAcc,
          email: cleanAcc.includes('@') ? cleanAcc : null,
          password_hash: hashPassword(String(password).trim()),
          display_name: displayName,
          knn_prefs: {},
          swipe_count: 0,
          visit_history: [],
          last_login_at: new Date().toISOString(),
        })
        .select('*')
        .single();

      if (createErr) throw createErr;
      return res.json({ success: true, user: formatUserResponse(created) });
    }

    // 登入檢查
    if (!existing) {
      return fail(res, 404, '找不到此帳號，請先點擊下方「立即註冊」');
    }
    if (!verifyPassword(String(password).trim(), existing.password_hash)) {
      return fail(res, 401, '密碼錯誤，請重新輸入');
    }

    await supabase
      .from('app_users')
      .update({ last_login_at: new Date().toISOString() })
      .eq('user_key', userKey);

    return res.json({ success: true, user: formatUserResponse(existing) });
  } catch (e) {
    serverError(res, e, 'POST /api/auth/login');
  }
}

app.post('/api/auth/login', handleAuthLogin);
app.post('/api/auth/register', (req, res) => {
  req.body = { ...(req.body || {}), isSignUp: true };
  return handleAuthLogin(req, res);
});

// ============================================================
// 3. Google 帳戶登入驗證 + 讀取永久 KNN 偏好向量
// ============================================================
app.post('/api/auth/google', async (req, res) => {
  try {
    const { accessToken, idToken } = req.body || {};
    if (!accessToken && !idToken) {
      return fail(res, 400, 'Missing Google token');
    }

    let googleUser = null;

    if (accessToken) {
      const infoRes = await fetch('https://www.googleapis.com/oauth2/v3/userinfo', {
        headers: { Authorization: `Bearer ${accessToken}` }, }); if (!infoRes.ok) return fail(res, 401, 'Invalid Google access token'); const info = await infoRes.json(); googleUser = { sub: info.sub, email: info.email, name: info.name \vert{}\vert{} info.email?.split('@')[0] \vert{}\vert{} 'Google 玩家', picture: info.picture \vert{}\vert{} '', }; } else if (idToken) { const tokenRes = await fetch( `https://oauth2.googleapis.com/tokeninfo?id_token=${encodeURIComponent(idToken)}`
      );
      if (!tokenRes.ok) return fail(res, 401, 'Invalid Google ID token');
      const info = await tokenRes.json();
      googleUser = {
        sub: info.sub,
        email: info.email,
        name: info.name || info.email?.split('@')[0] || 'Google 玩家',
        picture: info.picture || '',
      };
    }

    if (!googleUser?.sub) {
      return fail(res, 401, 'Unable to verify Google profile');
    }

    const userKey = `google_${googleUser.sub}`;  const { data: savedUser, error } = await supabase .from('app_users') .upsert( { user_key: userKey, auth_provider: 'google', google_sub: googleUser.sub, email: googleUser.email, display_name: googleUser.name, avatar_url: googleUser.picture, last_login_at: new Date().toISOString(), }, { onConflict: 'user_key' } ) .select('*') .single();  if (error) throw error; return res.json({ success: true, user: formatUserResponse(savedUser) }); } catch (e) { serverError(res, e, 'POST /api/auth/google'); } });  // ============================================================ // 統一雲端同步使用者的 KNN 偏好權重與足跡（對齊 app_users） // ============================================================ app.post('/api/user/knn-sync', async (req, res) => { try { const { user_key, google_sub, knn_prefs, swipe_count, visit_history } = req.body \vert{}\vert{} {}; const targetKey = user_key \vert{}\vert{} (google_sub ? `google_${google_sub}` : '');
    if (!targetKey || typeof targetKey !== 'string') {
      return fail(res, 400, 'Missing user_key');
    }

    const updates = {
      last_login_at: new Date().toISOString(),
    };
    if (knn_prefs && typeof knn_prefs === 'object') {
      updates.knn_prefs = knn_prefs;
    }
    if (typeof swipe_count === 'number') {
      updates.swipe_count = swipe_count;
    }
    if (Array.isArray(visit_history)) {
      updates.visit_history = visit_history.slice(0, 50);
    }

    const { data, error } = await supabase
      .from('app_users')
      .update(updates)
      .eq('user_key', targetKey)
      .select('id, user_key, knn_prefs, swipe_count')
      .maybeSingle();

    if (error) throw error;
    return res.json({ success: true, data });
  } catch (e) {
    serverError(res, e, 'POST /api/user/knn-sync');
  }
});

// ============================================================
// 雙北公車路線清單與即時車牌位置 API (TDX)
// ============================================================
const TDX_FALLBACK_ID     = 'S11255032-8872eaaa-4683-4455';
const TDX_FALLBACK_SECRET = 'd326d04e-c017-494d-bb7b-cea593b68eba';

let tdxTokenCache = { token: '', expiresAt: 0 };

async function getTdxAccessToken() {
  if (tdxTokenCache.token && Date.now() < tdxTokenCache.expiresAt - 60000) {
    return tdxTokenCache.token;
  }
  const clientId = process.env.TDX_CLIENT_ID || TDX_FALLBACK_ID;
  const clientSecret = process.env.TDX_CLIENT_SECRET || TDX_FALLBACK_SECRET;

  const params = new URLSearchParams();
  params.append('grant_type', 'client_credentials');
  params.append('client_id', clientId);
  params.append('client_secret', clientSecret);

  const resp = await fetch(
    'https://tdx.transportdata.tw/auth/realms/TDXConnect/protocol/openid-connect/token',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: params.toString(),
    }
  );
  const json = await resp.json();
  if (!json.access_token) {
    throw new Error(`TDX Token 取得失敗: ${JSON.stringify(json)}`); } tdxTokenCache = { token: json.access_token, expiresAt: Date.now() + (json.expires_in \vert{}\vert{} 86400) * 1000, }; return tdxTokenCache.token; }  app.get('/api/bus/routes', async (req, res) => { try { const cached = getCache('bus:routes:all'); if (cached) return res.json({ success: true, data: cached });  const token = await getTdxAccessToken(); const cities = ['Taipei', 'NewTaipei']; const results = await Promise.all( cities.map((city) => fetch( `https://tdx.transportdata.tw/api/basic/v2/Bus/Route/City/${city}?$select=RouteName,DepartureStopNameZh,DestinationStopNameZh&$format=JSON`,
          { headers: { Authorization: `Bearer ${token}` } } ) .then((r) => (r.ok ? r.json() : [])) .catch(() => []) ) );  const map = new Map(); results.forEach((list, idx) => { const city = cities[idx]; (Array.isArray(list) ? list : []).forEach((item) => { const name = item?.RouteName?.Zh_tw; if (!name) return; if (!map.has(name)) { map.set(name, { n: name, c: city, f: item.DepartureStopNameZh \vert{}\vert{} '', t: item.DestinationStopNameZh \vert{}\vert{} '', }); } }); });  const formatted = Array.from(map.values()); if (formatted.length > 0) { setCache('bus:routes:all', formatted, 6 * 3600 * 1000); } return res.json({ success: true, data: formatted }); } catch (err) { console.error('[GET /api/bus/routes]', err); return res.status(500).json({ success: false, message: err.message, data: [] }); } });  app.get('/api/bus/live', async (req, res) => { try { const rawRoute = String(req.query.route \vert{}\vert{} '').trim(); if (!rawRoute) { return fail(res, 400, '請提供 route 參數'); }  const token = await getTdxAccessToken(); const targetCities = ['Taipei', 'NewTaipei'];  const responses = await Promise.all( targetCities.map((city) => fetch( `https://tdx.transportdata.tw/api/basic/v2/Bus/RealTimeByFrequency/City/${city}/${encodeURIComponent(rawRoute)}?$format=JSON`,
          { headers: { Authorization: `Bearer ${token}` } } ) .then((r) => (r.ok ? r.json() : [])) .catch(() => []) ) );  const normTarget = rawRoute.replace(/\s+/g, '').toLowerCase(); const seen = new Set(); const buses = [];  responses.forEach((list) => { (Array.isArray(list) ? list : []).forEach((b) => { const rName = String(b?.RouteName?.Zh_tw \vert{}\vert{} '').replace(/\s+/g, '').toLowerCase(); if (rName !== normTarget) return; if (b.DutyStatus === 2) return;  const lat = Number(b?.BusPosition?.PositionLat); const lng = Number(b?.BusPosition?.PositionLon); if (!Number.isFinite(lat) \vert{}\vert{} !Number.isFinite(lng) \vert{}\vert{} lat === 0 \vert{}\vert{} lng === 0) return;  const plate = String(b.PlateNumb \vert{}\vert{} ''); const dir = b.Direction === 1 ? 1 : 0; const key = plate ? `${plate}-${dir}` : `${lat},${lng}`; if (seen.has(key)) return; seen.add(key);  buses.push({ id: plate, lat, lng, d: dir, h: Math.round(b.Azimuth ?? b.Bearing ?? 0), v: Math.round(b.Speed ?? 0), t: b.GPSTime \vert{}\vert{} b.SrcUpdateTime \vert{}\vert{} null, }); }); });  return res.json({ success: true, data: { route: rawRoute, buses, fetched_at: new Date().toISOString(), ttl: 15, stale: false, }, }); } catch (err) { console.error('[GET /api/bus/live]', err); return res.status(500).json({ success: false, message: err.message, data: { buses: [] } }); } });  // ============================================================ // 台灣地標與地址即時搜尋（含 10 分鐘快取） // ============================================================ app.get('/api/geocode', async (req, res) => { const q = String(req.query.q \vert{}\vert{} '').trim(); const lat = Number(req.query.lat) \vert{}\vert{} 25.0478; const lng = Number(req.query.lng) \vert{}\vert{} 121.5170; if (!q) return res.json({ success: true, data: [] });  const cacheKey = `geo:${q.toLowerCase()}:${lat.toFixed(2)},${lng.toFixed(2)}`;
  const cached = getCache(cacheKey);
  if (cached) return res.json({ success: true, data: cached });

  try {
    const tomtomKey = process.env.TOMTOM_API_KEY;
    if (tomtomKey) {
      const url =
        `https://api.tomtom.com/search/2/search/${encodeURIComponent(q)}.json` + `?key=${encodeURIComponent(tomtomKey)}` +
        `&countrySet=TW&language=zh-TW&limit=6&lat=${lat}&lon=${lng}&radius=50000`;
      const r = await fetch(url);
      if (r.ok) {
        const j = await r.json();
        const results = (j.results || [])
          .map((item, idx) => {
            const name = item.poi?.name || item.address?.freeformAddress || q;
            const addr = String(item.address?.freeformAddress || name)
              .replace(/^台灣\s*,?\s*/, '')
              .trim();
            return {
              id: `tt-${item.id \vert{}\vert{} idx}`, name, fullAddress: addr.startsWith(name) ? addr : `${name} · ${addr}`, lat: Number(item.position?.lat), lng: Number(item.position?.lon), }; }) .filter((x) => Number.isFinite(x.lat) && Number.isFinite(x.lng));  if (results.length > 0) { setCache(cacheKey, results, 10 * 60 * 1000); return res.json({ success: true, data: results }); } } }  const nomUrl = `https://nominatim.openstreetmap.org/search?format=json&countrycodes=tw&accept-language=zh-TW&limit=6&q=${encodeURIComponent(q)}`;
    const nr = await fetch(nomUrl, { headers: { 'User-Agent': 'TaipeiDigitalTwin/1.0' } });
    const nj = nr.ok ? await nr.json() : [];
    const fallback = (Array.isArray(nj) ? nj : [])
      .map((item, idx) => {
        const parts = String(item.display_name || q).split(',').map((s) => s.trim());
        return {
          id: `nom-${item.place_id \vert{}\vert{} idx}`, name: parts[0] \vert{}\vert{} q, fullAddress: parts.slice(0, 3).join(' '), lat: Number(item.lat), lng: Number(item.lon), }; }) .filter((x) => Number.isFinite(x.lat) && Number.isFinite(x.lng));  setCache(cacheKey, fallback, 10 * 60 * 1000); return res.json({ success: true, data: fallback }); } catch (e) { console.error('[GET /api/geocode]', e); return res.json({ success: true, data: [] }); } });  // ============================================================ // 活動 Events // ============================================================ app.get('/api/events', async (req, res) => { try { let query = supabase.from('events').select('*').order('created_at', { ascending: false });  if (req.query.active !== undefined) { query = query.eq('active', req.query.active === 'true'); } if (req.query.tag) { query = query.contains('tags', [req.query.tag]); }  const { data, error } = await query; if (error) throw error;  res.json({ success: true, data, total: data.length }); } catch (e) { res.status(500).json({ success: false, message: e.message }); } });  app.get('/api/events/:id', async (req, res) => { try { const { data, error } = await supabase .from('events').select('*').eq('id', req.params.id).single(); if (error) throw error; res.json({ success: true, data }); } catch (e) { res.status(404).json({ success: false, message: 'Event not found' }); } });  app.post('/api/events', requireAdmin, async (req, res) => { try { const { title, description, location, lat, lng, time, tags, image } = req.body; if (!title \vert{}\vert{} !lat \vert{}\vert{} !lng) { return res.status(400).json({ success: false, message: 'title, lat, lng are required' }); }  const { data, error } = await supabase.from('events').insert([{ title, description: description \vert{}\vert{} '', location:    location    \vert{}\vert{} '', lat:         parseFloat(lat), lng:         parseFloat(lng), time:        time        \vert{}\vert{} '', tags:        Array.isArray(tags) ? tags : (tags ? tags.split(',').map(t => t.trim()) : []), image:       image       \vert{}\vert{} '', active:      true, }]).select().single();  if (error) throw error; res.status(201).json({ success: true, data }); } catch (e) { res.status(500).json({ success: false, message: e.message }); } });  app.put('/api/events/:id', requireAdmin, async (req, res) => { try { const updates = { ...req.body, updated_at: new Date().toISOString() }; if (updates.lat) updates.lat = parseFloat(updates.lat); if (updates.lng) updates.lng = parseFloat(updates.lng); if (updates.tags && !Array.isArray(updates.tags)) { updates.tags = updates.tags.split(',').map(t => t.trim()); } delete updates.id;  const { data, error } = await supabase .from('events').update(updates).eq('id', req.params.id).select().single(); if (error) throw error; res.json({ success: true, data }); } catch (e) { res.status(500).json({ success: false, message: e.message }); } });  app.patch('/api/events/:id/toggle', requireAdmin, async (req, res) => { try { const { data: current, error: fetchErr } = await supabase .from('events').select('active').eq('id', req.params.id).single(); if (fetchErr) throw fetchErr;  const { data, error } = await supabase .from('events') .update({ active: !current.active, updated_at: new Date().toISOString() }) .eq('id', req.params.id).select().single(); if (error) throw error; res.json({ success: true, data }); } catch (e) { res.status(500).json({ success: false, message: e.message }); } });  app.delete('/api/events/:id', requireAdmin, async (req, res) => { try { const { data, error } = await supabase .from('events').delete().eq('id', req.params.id).select().single(); if (error) throw error; res.json({ success: true, data }); } catch (e) { res.status(500).json({ success: false, message: e.message }); } });  // ============================================================ // 周邊真實景點與美食 // ============================================================ app.get('/api/nearby-places', async (req, res) => { try { const lat = parseFloat(req.query.lat) \vert{}\vert{} 25.0478; const lng = parseFloat(req.query.lng) \vert{}\vert{} 121.5170; const category = req.query.category \vert{}\vert{} 'spot';  const gridCacheKey = `places:${category}:${lat.toFixed(2)},${lng.toFixed(2)}`;
    const memHit = getCache(gridCacheKey);
    if (memHit) {
      return res.json({ source: 'memory_cache', places: memHit });
    }

    const SUPABASE_URL = process.env.SUPABASE_URL;
    const SUPABASE_KEY =
      process.env.SUPABASE_SERVICE_ROLE_KEY ||
      process.env.SUPABASE_KEY ||
      process.env.SUPABASE_ANON_KEY;
    const TOMTOM_KEY = process.env.TOMTOM_API_KEY;

    const calcDistKm = (lat1, lon1, lat2, lon2) => {
      const toRad = (deg) => (deg * Math.PI) / 180;
      const R = 6371;
      const dLat = toRad(lat2 - lat1);
      const dLon = toRad(lon2 - lon1);
      const a =
        Math.sin(dLat / 2) ** 2 +
        Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
      return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
    };

    const sbHeaders = SUPABASE_KEY
      ? {
          apikey: SUPABASE_KEY,
          Authorization: `Bearer ${SUPABASE_KEY}`, 'Content-Type': 'application/json', } : null;  let nearbyCached = []; if (SUPABASE_URL && sbHeaders) { const cacheRes = await fetch( `${SUPABASE_URL}/rest/v1/taiwan_places?select=*&category=eq.${category}&rating=gte.4.0`, { headers: sbHeaders } ).catch(() => null); const existing = cacheRes && cacheRes.ok ? await cacheRes.json() : []; nearbyCached = (Array.isArray(existing) ? existing : []) .map((row) => ({ ...row, distance_km: Number(calcDistKm(lat, lng, Number(row.lat), Number(row.lng)).toFixed(1)), })) .filter((row) => row.distance_km <= 3.5) .sort((a, b) => a.distance_km - b.distance_km);  if (nearbyCached.length >= 6) { setCache(gridCacheKey, nearbyCached, 5 * 60 * 1000); return res.json({ source: 'supabase_cache', places: nearbyCached }); } }  const newRows = [];  if (TOMTOM_KEY) { const categorySet = category === 'food' ? '7315,9376' : '7376,7317,9362,7318,7332';  const ttUrl = `https://api.tomtom.com/search/2/nearbySearch/.json?key=${encodeURIComponent(
        TOMTOM_KEY
      )}&lat=${lat}&lon=${lng}&radius=3500&limit=20&categorySet=${categorySet}&language=zh-TW`; const ttRes = await fetch(ttUrl).catch(() => null); if (ttRes && ttRes.ok) { const ttJson = await ttRes.json(); const results = ttJson.results \vert{}\vert{} []; results.forEach((item) => { const poi = item.poi \vert{}\vert{} {}; const addrObj = item.address \vert{}\vert{} {}; const pos = item.position \vert{}\vert{} {}; const title = String(poi.name \vert{}\vert{} '').trim(); if (!title \vert{}\vert{} pos.lat == null \vert{}\vert{} pos.lon == null) return;  const district = addrObj.municipalitySubdivision \vert{}\vert{} addrObj.municipality \vert{}\vert{} '大台北地區'; const freeform = String(addrObj.freeformAddress \vert{}\vert{} '') .replace(/^台灣\s*/, '') .trim(); const phone = String(poi.phone \vert{}\vert{} '').trim(); const catLabel = Array.isArray(poi.categories) && poi.categories[0] ? poi.categories[0] : category === 'food' ? '在地餐飲' : '特色地標';  const isIndoor = category === 'food' \vert{}\vert{} /(館\vert{}中心\vert{}餐廳\vert{}咖啡\vert{}百貨\vert{}劇院)/.test(title);  let hash = 0; for (let i = 0; i < title.length; i++) { hash = (hash * 31 + title.charCodeAt(i)) >>> 0; }  newRows.push({ id: `tt-${item.id}`,
            title,
            category,
            environment: isIndoor ? 'indoor' : 'outdoor',
            rating: Number((4.1 + ((hash % 8) / 10)).toFixed(1)),
            district,
            full_address: freeform || district,
            lat: Number(pos.lat),
            lng: Number(pos.lon),
            image_url: '',
            tags: [catLabel.slice(0, 8), district.slice(0, 6), isIndoor ? '室內推薦' : '戶外景點'],
            description: phone
              ? `分類：${catLabel} · 地址：${freeform || district} · 電話：${phone}` : `分類：${catLabel} · 地址：${freeform \vert{}\vert{} district}`, opening_hours: phone, }); }); } }  if (nearbyCached.length + newRows.length < 4) { const ovFilter = category === 'food' ? 'node["amenity"~"restaurant\vert{}cafe\vert{}fast_food"]["name"](around:2500,' + lat + ',' + lng + ');' : 'node["tourism"~"attraction\vert{}museum\vert{}viewpoint\vert{}gallery"]["name"](around:3000,' + lat + ',' + lng + ');way["leisure"="park"]["name"](around:2500,' + lat + ',' + lng + ');'; const ovQuery = `[out:json][timeout:8];(${ovFilter});out center 15;`;
      const ovRes = await fetch('https://overpass-api.de/api/interpreter', {
        method: 'POST',
        body: ovQuery,
      }).catch(() => null);
      if (ovRes && ovRes.ok) {
        const ovJson = await ovRes.json().catch(() => ({ elements: [] }));
        for (const el of ovJson.elements || []) {
          const name = el.tags?.name;
          const eLat = el.lat ?? el.center?.lat;
          const eLng = el.lon ?? el.center?.lon;
          if (!name || eLat == null || eLng == null) continue;
          const addr = el.tags?.['addr:street']
            ? `${el.tags['addr:district'] || ''}${el.tags['addr:street']}${el.tags['addr:housenumber'] || ''}`
            : '大台北地區';
          newRows.push({
            id: `osm-${el.id}`, title: name, category, environment: category === 'food' ? 'indoor' : 'outdoor', rating: 4.3, district: el.tags?.['addr:district'] \vert{}\vert{} '大台北地區', full_address: addr, lat: Number(eLat), lng: Number(eLng), image_url: '', tags: [category === 'food' ? '在地美食' : '在地景點', '地圖實景'], description: `地址：${addr}`,
            opening_hours: el.tags?.opening_hours || '',
          });
        }
      }
    }

    if (newRows.length > 0 && SUPABASE_URL && sbHeaders) {
      await fetch(`${SUPABASE_URL}/rest/v1/taiwan_places`, { method: 'POST', headers: { ...sbHeaders, Prefer: 'resolution=merge-duplicates' }, body: JSON.stringify(newRows), }).catch(() => {}); }  const seen = new Set(); const merged = [...nearbyCached, ...newRows] .filter((row) => { if (!row.title \vert{}\vert{} seen.has(row.title)) return false; seen.add(row.title); return true; }) .map((row) => ({ ...row, distance_km: Number(calcDistKm(lat, lng, Number(row.lat), Number(row.lng)).toFixed(1)), })) .sort((a, b) => a.distance_km - b.distance_km);  setCache(gridCacheKey, merged, 5 * 60 * 1000); res.json({ source: 'live_places', places: merged }); } catch (err) { console.error('nearby-places error:', err); res.status(500).json({ error: err.message, places: [] }); } });  // ============================================================ // 組隊 Meetups // ============================================================ const MEETUP_SELECT = '*, meetup_members(count)';  function toPublicMeetup(row, deviceId, joinedIds) { const { host_id, meetup_members, ...rest } = row; return { ...rest, member_count: meetup_members?.[0]?.count ?? 0, is_host: !!deviceId && host_id === deviceId, joined:  joinedIds.has(row.id), }; }  async function getJoinedIds(deviceId, meetupIds) { if (!deviceId \vert{}\vert{} meetupIds.length === 0) return new Set(); const { data, error } = await supabase .from('meetup_members').select('meetup_id') .eq('user_id', deviceId).in('meetup_id', meetupIds); if (error) throw error; return new Set((data \vert{}\vert{} []).map(r => r.meetup_id)); }  app.get('/api/meetups', async (req, res) => { try { const deviceId = getDeviceId(req); const { data, error } = await supabase .from('meetups').select(MEETUP_SELECT) .eq('status', 'approved') .gte('starts_at', new Date().toISOString()) .order('starts_at', { ascending: true }) .limit(100); if (error) throw error;  const joined = await getJoinedIds(deviceId, data.map(r => r.id)); res.json({ success: true, data: data.map(r => toPublicMeetup(r, deviceId, joined)) }); } catch (e) { serverError(res, e, 'GET /api/meetups'); } });  app.get('/api/meetups/mine', requireDevice, async (req, res) => { try { const deviceId = req.deviceId; const { data: mem, error: memErr } = await supabase .from('meetup_members').select('meetup_id').eq('user_id', deviceId); if (memErr) throw memErr;  const ids = (mem \vert{}\vert{} []).map(r => r.meetup_id).filter(id => UUID_RE.test(id)); const filter = ids.length ? `host_id.eq.${deviceId},id.in.(${ids.join(',')})` : `host_id.eq.${deviceId}`;

    const { data, error } = await supabase
      .from('meetups').select(MEETUP_SELECT)
      .or(filter)
      .order('starts_at', { ascending: false })
      .limit(100);
    if (error) throw error;

    const joined = new Set(ids);
    res.json({ success: true, data: data.map(r => toPublicMeetup(r, deviceId, joined)) });
  } catch (e) { serverError(res, e, 'GET /api/meetups/mine'); }
});

app.get('/api/meetups/:id', async (req, res) => {
  try {
    if (!UUID_RE.test(req.params.id)) return fail(res, 404, 'Meetup not found');
    const deviceId = getDeviceId(req);

    const { data: row, error } = await supabase
      .from('meetups').select(MEETUP_SELECT).eq('id', req.params.id).maybeSingle();
    if (error) throw error;

    const isHost = !!row && !!deviceId && row.host_id === deviceId;
    if (!row || (row.status !== 'approved' && !isHost)) return fail(res, 404, 'Meetup not found');

    const { data: members, error: mErr } = await supabase
      .from('meetup_members').select('display_name, joined_at')
      .eq('meetup_id', row.id).order('joined_at', { ascending: true });
    if (mErr) throw mErr;

    const joined = await getJoinedIds(deviceId, [row.id]);
    res.json({
      success: true,
      data: { ...toPublicMeetup(row, deviceId, joined), members: members || [] },
    });
  } catch (e) { serverError(res, e, 'GET /api/meetups/:id'); }
});

app.post('/api/meetups', requireDevice, async (req, res) => {
  try {
    const b = req.body || {};

    const title       = cleanText(b.title, 80);
    const description = cleanText(b.description, 1000);
    const location    = cleanText(b.location, 120);
    const hostName    = cleanText(b.host_name, 30);
    const lat         = Number(b.lat);
    const lng         = Number(b.lng);
    const maxPeople   = parseInt(b.max_people, 10);
    const startsAt    = new Date(b.starts_at);

    if (title.length < 3)        return fail(res, 400, 'Title must be at least 3 characters');
    if (!hostName)               return fail(res, 400, 'Your name is required');
    if (!Number.isFinite(lat) || !Number.isFinite(lng) || lat < -90 || lat > 90 || lng < -180 || lng > 180) {
      return fail(res, 400, 'A valid location is required');
    }
    if (!Number.isInteger(maxPeople) || maxPeople < 2 || maxPeople > 50) {
      return fail(res, 400, 'Group size must be between 2 and 50');
    }
    if (Number.isNaN(startsAt.getTime())) return fail(res, 400, 'A valid start time is required');
    const now = Date.now();
    if (startsAt.getTime() < now + 30 * 60 * 1000) {
      return fail(res, 400, 'Start time must be at least 30 minutes from now');
    }
    if (startsAt.getTime() > now + 90 * 24 * 3600 * 1000) {
      return fail(res, 400, 'Start time must be within 90 days');
    }

    const tags = (Array.isArray(b.tags) ? b.tags : [])
      .filter(t => typeof t === 'string')
      .map(t => t.trim().toLowerCase().slice(0, 20))
      .filter(Boolean)
      .slice(0, 5);

    const { count, error: cErr } = await supabase
      .from('meetups').select('id', { count: 'exact', head: true })
      .eq('host_id', req.deviceId).eq('status', 'pending');
    if (cErr) throw cErr;
    if ((count || 0) >= 3) {
      return fail(res, 429, 'You already have 3 meetups waiting for review');
    }

    const { data, error } = await supabase.from('meetups').insert([{
      host_id: req.deviceId,
      host_name: hostName,
      title, description, location, lat, lng,
      starts_at: startsAt.toISOString(),
      max_people: maxPeople,
      tags,
      status: 'pending',
    }]).select(MEETUP_SELECT).single();
    if (error) throw error;

    res.status(201).json({ success: true, data: toPublicMeetup(data, req.deviceId, new Set([data.id])) });
  } catch (e) { serverError(res, e, 'POST /api/meetups'); }
});

app.post('/api/meetups/:id/join', requireDevice, async (req, res) => {
  try {
    if (!UUID_RE.test(req.params.id)) return fail(res, 404, 'Meetup not found');
    const name = cleanText(req.body?.display_name, 30);
    if (!name) return fail(res, 400, 'Your name is required');

    const { data, error } = await supabase.rpc('join_meetup', {
      p_meetup: req.params.id, p_user: req.deviceId, p_name: name,
    });
    if (error) throw error;

    if (!data.ok) {
      const map = {
        not_found: [404, 'Meetup not found'],
        not_open:  [409, 'This meetup is not open for joining'],
        ended:     [409, 'This meetup has already started'],
        full:      [409, 'This meetup is full'],
      };
      const [status, message] = map[data.code] || [400, 'Could not join'];
      return fail(res, status, message);
    }
    res.json({ success: true, data: { member_count: data.member_count, joined: true } });
  } catch (e) { serverError(res, e, 'POST /api/meetups/:id/join'); }
});

app.post('/api/meetups/:id/leave', requireDevice, async (req, res) => {
  try {
    if (!UUID_RE.test(req.params.id)) return fail(res, 404, 'Meetup not found');

    const { data: row, error } = await supabase
      .from('meetups').select('host_id').eq('id', req.params.id).maybeSingle();
    if (error) throw error;
    if (!row) return fail(res, 404, 'Meetup not found');
    if (row.host_id === req.deviceId) {
      return fail(res, 400, 'Hosts cannot leave. Cancel the meetup instead.');
    }

    const { error: dErr } = await supabase
      .from('meetup_members').delete()
      .eq('meetup_id', req.params.id).eq('user_id', req.deviceId);
    if (dErr) throw dErr;

    res.json({ success: true });
  } catch (e) { serverError(res, e, 'POST /api/meetups/:id/leave'); }
});

app.post('/api/meetups/:id/cancel', requireDevice, async (req, res) => {
  try {
    if (!UUID_RE.test(req.params.id)) return fail(res, 404, 'Meetup not found');

    const { data, error } = await supabase
      .from('meetups').update({ status: 'cancelled' })
      .eq('id', req.params.id).eq('host_id', req.deviceId)
      .in('status', ['pending', 'approved'])
      .select('id').maybeSingle();
    if (error) throw error;
    if (!data) return fail(res, 404, 'Meetup not found or already closed');

    res.json({ success: true });
  } catch (e) { serverError(res, e, 'POST /api/meetups/:id/cancel'); }
});

// ============================================================
// 組隊審核（管理員）
// ============================================================
app.get('/api/admin/meetups', requireAdmin, async (req, res) => {
  try {
    const status = req.query.status || 'pending';
    let query = supabase.from('meetups').select(MEETUP_SELECT)
      .order('created_at', { ascending: false }).limit(200);
    if (status !== 'all') query = query.eq('status', status);

    const { data, error } = await query;
    if (error) throw error;

    res.json({
      success: true,
      data: data.map(r => {
        const { host_id, meetup_members, ...rest } = r;
        return { ...rest, member_count: meetup_members?.[0]?.count ?? 0 };
      }),
    });
  } catch (e) { serverError(res, e, 'GET /api/admin/meetups'); }
});

async function reviewMeetup(req, res, { from, to, reason }) {
  try {
    if (!UUID_RE.test(req.params.id)) return fail(res, 404, 'Meetup not found');
    const { data, error } = await supabase
      .from('meetups')
      .update({ status: to, reject_reason: reason ?? null, reviewed_at: new Date().toISOString() })
      .eq('id', req.params.id).in('status', from)
      .select('id, status').maybeSingle();
    if (error) throw error;
    if (!data) return fail(res, 409, `Meetup is not in a state that can become "${to}"`); res.json({ success: true, data }); } catch (e) { serverError(res, e, `admin ${to}`); }
}

app.patch('/api/admin/meetups/:id/approve', requireAdmin, (req, res) =>
  reviewMeetup(req, res, { from: ['pending', 'rejected'], to: 'approved' }));

app.patch('/api/admin/meetups/:id/reject', requireAdmin, (req, res) =>
  reviewMeetup(req, res, {
    from: ['pending', 'approved'], to: 'rejected',
    reason: cleanText(req.body?.reason, 200) || null,
  }));

app.patch('/api/admin/meetups/:id/cancel', requireAdmin, (req, res) =>
  reviewMeetup(req, res, { from: ['approved'], to: 'cancelled' }));

// ============================================================
// 外部模組掛載（若存在則載入，避免缺檔導致啟動失敗）
// ============================================================
try { require('./trips')(app, { supabase, fail, requireDevice, getDeviceId }); } catch (_) {}
try { require('./recommend')(app, { supabase, fail }); } catch (_) {}

app.listen(PORT, () => {
  console.log(`✅ API running on port ${PORT}`); if (!process.env.ADMIN_KEY) console.warn('⚠️  ADMIN_KEY is not set: admin routes will return 503'); }); ```  ---  ### 三、 完整修正版 `src/screens/MainExploreScreen.tsx`（含「輸入任何公車號都能直接查詢」修復）  *(已加上 `looksLikeBusRoute` 判斷與直接向 TDX 備援查詢機制：就算 Render 剛喚醒或輸入任何冷門/跨市公車號碼，按下鍵盤搜尋鍵也會立刻在地圖上畫出該線全部公車)*  ```tsx import React, { useMemo, useRef, useState, useCallback, useEffect } from 'react'; import { View, Text, TextInput, TouchableOpacity, Image, ScrollView, StyleSheet, Dimensions, Animated, PanResponder, Alert, ActivityIndicator, } from 'react-native'; import { SafeAreaView } from 'react-native-safe-area-context'; import { GestureHandlerRootView } from 'react-native-gesture-handler'; import BottomSheet, { BottomSheetScrollView } from '@gorhom/bottom-sheet'; import * as Speech from 'expo-speech'; import { Ionicons } from '@expo/vector-icons'; import { NativeStackScreenProps } from '@react-navigation/native-stack'; import { useFocusEffect } from '@react-navigation/native'; import { RootStackParamList } from '../../App';  import MapScreen from './MapScreen'; import { useAppStore, speakSiriStyle, DEMO_TAIPEI_STATION } from '../store/appStore'; import useUserLocation from '../hooks/useUserLocation'; import MeetupService from '../services/MeetupService'; import BusService from '../services/BusService';  const MapScreenAny = MapScreen as React.ComponentType<any>; const { width, height } = Dimensions.get('window'); const SWIPE_THRESHOLD = width * 0.22;  const MAPBOX_TOKEN = process.env.EXPO_PUBLIC_MAPBOX_TOKEN \vert{}\vert{} 'pk.eyJ1IjoiY29vbGVzdDEwMDEiLCJhIjoiY21uYmY2cnNpMHRiaDJxcTI4NHRmbnB2MSJ9.wFN8MhodEVQ04Rp17A4V8A';  const BACKEND_BASE_URL = 'https://tpdgt.onrender.com'; const MIN_QUALITY_RATING = 4.0;  const TAIPEI_PRESET_PLACES = [ { id: 'preset-101', title: '台北101', subtitle: '臺北市信義區信義路五段7號', lat: 25.033964, lng: 121.564468 }, { id: 'preset-tps', title: '台北車站', subtitle: '臺北市中正區北平西路3號', lat: 25.04776, lng: 121.517055 }, { id: 'preset-huashan', title: '華山1914文化創意產業園區', subtitle: '臺北市中正區八德路一段1號', lat: 25.04413, lng: 121.529384 }, { id: 'preset-songshan', title: '松山文創園區', subtitle: '臺北市信義區光復南路133號', lat: 25.043934, lng: 121.560586 }, { id: 'preset-ximen', title: '西門町 / 捷運西門站', subtitle: '臺北市萬華區寶慶路32-1號', lat: 25.04209, lng: 121.508103 }, { id: 'preset-gongguan', title: '公館商圈 / 捷運公館站', subtitle: '臺北市中正區羅斯福路四段64-1號', lat: 25.014908, lng: 121.534216 }, { id: 'preset-zhongshan', title: '捷運中山站 / 心中山線形公園', subtitle: '臺北市大同區南京西路16號', lat: 25.052685, lng: 121.520392 }, { id: 'preset-xinyi', title: '信義威秀影城', subtitle: '臺北市信義區松壽路20號', lat: 25.035568, lng: 121.566927 }, { id: 'preset-daan', title: '大安森林公園', subtitle: '臺北市大安區新生南路二段1號', lat: 25.029659, lng: 121.536287 }, { id: 'preset-shilin', title: '士林夜市 / 捷運劍潭站', subtitle: '臺北市士林區基河路101號', lat: 25.087925, lng: 121.524148 }, { id: 'preset-raohe', title: '饒河街觀光夜市', subtitle: '臺北市松山區饒河街', lat: 25.050926, lng: 121.577531 }, { id: 'preset-tamsui', title: '淡水老街 / 捷運淡水站', subtitle: '新北市淡水區中正路', lat: 25.167818, lng: 121.445561 }, { id: 'preset-banqiao', title: '板橋車站 / 新板特區', subtitle: '新北市板橋區縣民大道二段7號', lat: 25.01425, lng: 121.46373 }, { id: 'preset-xindian', title: '碧潭風景區 / 捷運新店站', subtitle: '新北市新店區北宜路一段', lat: 24.957853, lng: 121.537625 }, { id: 'preset-xiangshan', title: '象山親山步道', subtitle: '臺北市信義區信義路五段150巷', lat: 25.02736, lng: 121.57078 }, { id: 'preset-miramar', title: '美麗華百樂園', subtitle: '臺北市中山區敬業三路20號', lat: 25.083596, lng: 121.557536 }, ];  function looksLikeBusRoute(input: string): boolean { const s = input.trim(); if (!s) return false; return /^(\d{1,4}[A-Za-z區副延]?\vert{}[紅藍綠棕橘黃小F]\d{1,3}[A-Za-z區副]?\vert{}.+幹線\vert{}市民小巴\d+\vert{}內科通勤專車\d+)$/.test(s); }  function buildPlaceSnapshotUrl(lng: number, lat: number, category: string): string { const safeLng = Number(lng).toFixed(6); const safeLat = Number(lat).toFixed(6); const pinColor = category === 'food' ? 'ea580c' : category === 'event' ? '7c3aed' : '2563eb'; const pinIcon = category === 'food' ? 'restaurant' : category === 'event' ? 'star' : 'marker'; return `https://api.mapbox.com/styles/v1/mapbox/satellite-streets-v12/static/pin-l-${pinIcon}+${pinColor}(${safeLng},${safeLat})/${safeLng},${safeLat},16.5,0/400x400@2x?access_token=${MAPBOX_TOKEN}`;
}

function calcDistanceKm(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const R = 6371;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) * Math.sin(dLon / 2);
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function shuffleArray<T>(arr: T[]): T[] {
  const copy = [...arr];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

function computeWeatherAwareKNNScore(
  userVector: Record<string, number>,
  item: any,
  weatherCondition: 'rain' | 'hot' | 'pleasant'
): { score: number; weatherMatched: boolean } {
  const keys = Object.keys(userVector);
  const features = [...(item.tags || []), `cat:${item.category}`];  let dot = 0; let normUser = 0; for (const k of keys) { const w = Number(userVector[k]) \vert{}\vert{} 0; normUser += w * w; if (features.includes(k) && w > 0) { dot += w * 1; } }  const baseCosine = dot > 0 && normUser > 0 ? dot / (Math.sqrt(normUser) * Math.sqrt(features.length)) : 0;  let weatherBonus = 0; let weatherMatched = false;  if (weatherCondition === 'rain' \vert{}\vert{} weatherCondition === 'hot') { if (item.environment === 'indoor') { weatherBonus = 0.35; weatherMatched = true; } else { weatherBonus = -0.25; } } else { if (item.environment === 'outdoor') { weatherBonus = 0.22; weatherMatched = true; } }  return { score: baseCosine + weatherBonus, weatherMatched, }; }  function formatMeetupTime(m: any): string { if (m.starts_at) { const d = new Date(m.starts_at); if (!Number.isNaN(d.getTime())) { return d.toLocaleString('zh-TW', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false, }); } } return m.time \vert{}\vert{} '近期舉辦'; }  type Props = NativeStackScreenProps<RootStackParamList, 'MainExplore'>;  export default function MainExploreScreen({ navigation, route }: Props) { const mapRef = useRef<any>(null); const sheetRef = useRef<BottomSheet>(null); const snapPoints = useMemo(() => ['16\%', '54\%', '88\%'], []); const [sheetIndex, setSheetIndex] = useState(route?.params?.openAI ? 2 : 1);  const [isNavigating, setIsNavigating] = useState(false); const [searchQuery, setSearchQuery] = useState(''); const [searchSuggestions, setSearchSuggestions] = useState<any[]>([]); const [isSearchingPlaces, setIsSearchingPlaces] = useState(false);  const [activeCategory, setActiveCategory] = useState<string>('spot'); const [isSpeaking, setIsSpeaking] = useState(false); const [activeTripRoute, setActiveTripRoute] = useState<any>(null); const [trackedBusRoute, setTrackedBusRoute] = useState<{ city: string; name: string } \vert{} null>(null);  useEffect(() => { return () => { Speech.stop(); }; }, []);  // 每 15 秒即時更新正在追蹤的單一公車路線全部班次（透過 BusService 雙重備援） useEffect(() => { if (!trackedBusRoute) return; let cancelled = false; const pollBuses = async () => { try { const res = await BusService.live( trackedBusRoute.city === 'ALL' ? 'Taipei' : trackedBusRoute.city, trackedBusRoute.name ); if (cancelled) return; mapRef.current?.setBuses?.(trackedBusRoute.name, res.buses \vert{}\vert{} [], false); } catch (_) {} }; const timer = setInterval(pollBuses, 15000); return () => { cancelled = true; clearInterval(timer); }; }, [trackedBusRoute]);  const [dbPlaces, setDbPlaces] = useState<any[]>([]); const [approvedMeetups, setApprovedMeetups] = useState<any[]>([]); const [busRoutesCache, setBusRoutesCache] = useState<any[]>([]); const [isLoadingPlaces, setIsLoadingPlaces] = useState(true); const [isLoadingMeetups, setIsLoadingMeetups] = useState(false); const [reloadTrigger, setReloadTrigger] = useState(0); const [failedImageIds, setFailedImageIds] = useState<Record<string, boolean>>({});  const { coords, label: placeLabel, isDemo } = useUserLocation();  const safeCoords = useMemo( () => coords && Number.isFinite(coords.latitude) && Number.isFinite(coords.longitude) ? coords : { latitude: DEMO_TAIPEI_STATION.latitude, longitude: DEMO_TAIPEI_STATION.longitude, }, [coords] );  const isOutsideTaipei = useMemo(() => { if (isDemo \vert{}\vert{} !coords) return false; return ( calcDistanceKm( coords.latitude, coords.longitude, DEMO_TAIPEI_STATION.latitude, DEMO_TAIPEI_STATION.longitude ) > 30 ); }, [coords, isDemo]);  const anchorCoords = useMemo( () => isOutsideTaipei ? { latitude: DEMO_TAIPEI_STATION.latitude, longitude: DEMO_TAIPEI_STATION.longitude, } : safeCoords, [isOutsideTaipei, safeCoords] );  const anchorLat = anchorCoords.latitude; const anchorLng = anchorCoords.longitude;  const [weather, setWeather] = useState<{ temp: string; icon: string; desc: string; condition: 'rain' \vert{} 'hot' \vert{} 'pleasant'; }>({ temp: '--°C', icon: '⛅', desc: '載入中', condition: 'pleasant', });  const { demoMode, toggleDemoMode, userPrefs, swipeCount, recordSwipePreference, addHistory, language, t, voiceVolume, voiceEnabled, } = useAppStore();  useEffect(() => { let cancelled = false; BusService.getRoutes() .then((res) => { if (!cancelled && Array.isArray(res?.routes)) { setBusRoutesCache(res.routes); } }) .catch(() => {}); return () => { cancelled = true; }; }, []);  const placeGridKey = `${anchorLat.toFixed(3)},${anchorLng.toFixed(3)}`;  useEffect(() => { let cancelled = false; const controller = new AbortController(); const timeoutId = setTimeout(() => controller.abort(), 9000);  const loadNearbyPlaces = async () => { setIsLoadingPlaces(true); try { const responses = await Promise.all( ['spot', 'food'].map((cat) => fetch( `${BACKEND_BASE_URL}/api/nearby-places?lat=${anchorLat}&lng=${anchorLng}&category=${cat}`, { signal: controller.signal } ) .then((r) => (r.ok ? r.json() : { places: [] })) .catch(() => ({ places: [] })) ) );  if (cancelled) return;  const mergedRows: any[] = []; const seenIds = new Set<string>(); for (const payload of responses) { const list = Array.isArray(payload?.places) ? payload.places : []; for (const row of list) { if (!row?.id \vert{}\vert{} seenIds.has(row.id)) continue; if (row.category !== 'spot' && row.category !== 'food') continue; if (Number(row.rating \vert{}\vert{} 4.3) < MIN_QUALITY_RATING) continue; seenIds.add(row.id); mergedRows.push(row); } }  setDbPlaces(mergedRows); } catch (err) { console.error('載入周邊推薦失敗:', err); } finally { clearTimeout(timeoutId); if (!cancelled) { setIsLoadingPlaces(false); } } };  loadNearbyPlaces(); return () => { cancelled = true; clearTimeout(timeoutId); controller.abort(); }; }, [placeGridKey, anchorLat, anchorLng, reloadTrigger]);  const loadApprovedMeetups = useCallback(async () => { setIsLoadingMeetups(true); try { let rawList: any[] = [];  if (typeof (MeetupService as any)?.list === 'function') { const res = await (MeetupService as any).list(); if (Array.isArray(res)) rawList = res; } else { const res = await fetch(`${BACKEND_BASE_URL}/api/meetups`);
        if (res.ok) {
          const json = await res.json();
          rawList = Array.isArray(json?.data)
            ? json.data
            : Array.isArray(json)
            ? json
            : [];
        }
      }

      const approved = rawList.filter(
        (m: any) =>
          m &&
          (m.status === 'approved' ||
            m.status === 'published' ||
            m.is_approved === true ||
            !m.status)
      );

      setApprovedMeetups(approved);
      mapRef.current?.setMeetups?.(approved);
    } catch (_) {
      setApprovedMeetups([]);
    } finally {
      setIsLoadingMeetups(false);
    }
  }, []);

  useFocusEffect(
    useCallback(() => {
      loadApprovedMeetups();
    }, [loadApprovedMeetups])
  );

  // 查詢特定公車路線並亮出雙北該路所有班次（後端 + TDX 直連雙備援，輸入任何號碼皆可查）
  const handleSelectBusRoute = async (routeName: string, preferredCity?: string) => {
    const cleanRoute = String(routeName || '').trim();
    if (!cleanRoute) return;
    try {
      const res = await BusService.live(
        preferredCity && preferredCity !== 'ALL' ? preferredCity : 'Taipei',
        cleanRoute
      );
      const allBuses = Array.isArray(res?.buses) ? res.buses : [];

      if (allBuses.length === 0) {
        setTrackedBusRoute(null);
        mapRef.current?.clearBuses?.();
        Alert.alert('目前無執勤班次', `「${cleanRoute}」公車目前線上無執勤車輛或尚未發車`); return; }  setTrackedBusRoute({ city: res.resolvedCity \vert{}\vert{} 'ALL', name: cleanRoute }); sheetRef.current?.snapToIndex(0); mapRef.current?.setBuses?.(cleanRoute, allBuses, true); } catch (_) { Alert.alert('公車查詢失敗', '暫時無法取得即時公車動態，請稍後再試'); } };  const meetupCards = useMemo(() => { return (approvedMeetups \vert{}\vert{} []) .filter((m: any) => m.lat != null && m.lng != null) .map((m: any) => { const mLat = Number(m.lat); const mLng = Number(m.lng); const dist = calcDistanceKm(anchorLat, anchorLng, mLat, mLng); const fallbackImg = buildPlaceSnapshotUrl(mLng, mLat, 'event'); const customImg = typeof m.image === 'string' && m.image.startsWith('http') && !m.image.includes('unsplash.com') ? m.image : fallbackImg; const locLabel = m.location \vert{}\vert{} m.location_name \vert{}\vert{} '社群揪團活動'; const timeLabel = formatMeetupTime(m);  return { id: `meetup-${m.id}`,
          title: m.title,
          category: 'event',
          environment: 'indoor',
          googleRating: 4.9,
          distance_km: Number(dist.toFixed(1)),
          location: locLabel,
          fullAddress: locLabel,
          lat: mLat,
          lng: mLng,
          image: customImg,
          fallbackImage: fallbackImg,
          tags: [
            '官方審核通過',
            `${m.member_count \vert{}\vert{} 1}/${m.max_people || 6}人`,
            m.host_name ? `主揪 ${m.host_name}` : '用戶發起揪團', ], description: m.description \vert{}\vert{} `集合地點：${locLabel}`,
          review: `時間：${timeLabel} · 地點：${locLabel}`,
        };
      })
      .sort((a, b) => a.distance_km - b.distance_km);
  }, [approvedMeetups, anchorLat, anchorLng]);

  const spotAndFoodCards = useMemo(() => {
    const mapped = (dbPlaces || [])
      .filter((row: any) => row.category === 'spot' || row.category === 'food')
      .map((row: any) => {
        const pLat = Number(row.lat);
        const pLng = Number(row.lng);
        const dist = calcDistanceKm(anchorLat, anchorLng, pLat, pLng);
        const snapshotUrl = buildPlaceSnapshotUrl(pLng, pLat, row.category);
        const rawUrl = String(row.image_url || '');
        const validImage =
          rawUrl.startsWith('http') && !rawUrl.includes('unsplash.com')
            ? rawUrl
            : snapshotUrl;

        return {
          id: row.id,
          title: row.title,
          category: row.category,
          environment: row.environment || 'indoor',
          googleRating: Number(row.rating || 4.3),
          distance_km: Number(dist.toFixed(1)),
          location: row.district || '大台北地區',
          fullAddress: row.full_address || row.district || '',
          lat: pLat,
          lng: pLng,
          image: validImage,
          fallbackImage: snapshotUrl,
          tags: Array.isArray(row.tags) ? row.tags : ['雙北精選'],
          description: row.description || `地址：${row.full_address \vert{}\vert{} row.district}`, review: row.opening_hours ? `地址：${row.full_address} · 聯絡/時間：${row.opening_hours}` : `地址：${row.full_address || row.district}`,
        };
      })
      .sort((a, b) => a.distance_km - b.distance_km);

    const seenTitles = new Set<string>();
    return mapped.filter((item) => {
      if (seenTitles.has(item.title)) return false;
      seenTitles.add(item.title);
      return true;
    });
  }, [dbPlaces, anchorLat, anchorLng]);

  const unifiedPoolRef = useRef<any[]>([]);
  unifiedPoolRef.current = [...meetupCards, ...spotAndFoodCards];

  const busRoutesRef = useRef<any[]>([]);
  busRoutesRef.current = busRoutesCache;

  useEffect(() => {
    const q = searchQuery.trim();
    if (!q) {
      setSearchSuggestions((prev) => (prev.length === 0 ? prev : []));
      return;
    }

    const qNorm = q.toLowerCase().replace(/\s+/g, '');

    const presetMatches = TAIPEI_PRESET_PLACES.filter(
      (p) =>
        p.title.toLowerCase().replace(/\s+/g, '').includes(qNorm) ||
        p.subtitle.toLowerCase().replace(/\s+/g, '').includes(qNorm)
    ).map((p) => ({
      id: p.id,
      title: p.title,
      subtitle: p.subtitle,
      lat: p.lat,
      lng: p.lng,
      sourceItem: null,
    }));

    const seenBusNames = new Set<string>();
    const busMatches: any[] = [];
    for (const r of busRoutesRef.current) {
      const name = String(r.name || r.n || '');
      if (!name || seenBusNames.has(name)) continue;
      if (name.toLowerCase().includes(q.toLowerCase())) {
        seenBusNames.add(name);
        busMatches.push({
          id: `bus-${name}`, isBus: true, busRoute: name, title: `🚌 ${name} 號公車`,
          subtitle: `${r.from \vert{}\vert{} r.f \vert{}\vert{} ''} ↔${r.to || r.t || ''} · 點擊在地圖顯示所有班次`,
        });
        if (busMatches.length >= 3) break;
      }
    }

    // 即使路線表還在載入，只要輸入長得像公車號碼就主動提供一鍵追蹤公車選項
    if (busMatches.length === 0 && looksLikeBusRoute(q)) {
      busMatches.push({
        id: `bus-direct-${q}`, isBus: true, busRoute: q, title: `🚌 追蹤「${q}」公車即時動態`,
        subtitle: '點擊直接在地圖顯示雙北全線班次',
      });
    }

    const localMatches = unifiedPoolRef.current
      .filter(
        (item) =>
          item.title.toLowerCase().includes(q.toLowerCase()) ||
          item.location.toLowerCase().includes(q.toLowerCase()) ||
          (item.tags || []).some((tag: string) => tag.toLowerCase().includes(q.toLowerCase()))
      )
      .slice(0, 3)
      .map((item) => ({
        id: item.id,
        title: item.title,
        subtitle: `${item.location} · ⭐ ${item.googleRating} · 距${isOutsideTaipei ? '北車' : '您'} ${item.distance_km} km`,
        lat: item.lat,
        lng: item.lng,
        sourceItem: item,
      }));

    const initialCombined = [...busMatches, ...presetMatches, ...localMatches].slice(0, 6);
    setSearchSuggestions(initialCombined);

    let cancelled = false;
    const timer = setTimeout(async () => {
      setIsSearchingPlaces(true);
      try {
        let remoteMatches: any[] = [];

        const res = await fetch(
          `${BACKEND_BASE_URL}/api/geocode?q=${encodeURIComponent(q)}&lat=${anchorLat}&lng=${anchorLng}`
        ).catch(() => null);
        if (res && res.ok) {
          const json = await res.json().catch(() => null);
          const list = Array.isArray(json?.data) ? json.data : [];
          remoteMatches = list
            .map((item: any, idx: number) => ({
              id: `geo-sug-${item.id \vert{}\vert{} idx}`, title: item.name \vert{}\vert{} q, subtitle: item.fullAddress \vert{}\vert{} item.name \vert{}\vert{} '台灣', lat: Number(item.lat), lng: Number(item.lng), sourceItem: null, })) .filter((x: any) => Number.isFinite(x.lat) && Number.isFinite(x.lng)); }  if (remoteMatches.length === 0) { const nomUrl = `https://nominatim.openstreetmap.org/search?format=json&countrycodes=tw&accept-language=zh-TW&limit=4&q=${encodeURIComponent(q)}`;
          const nr = await fetch(nomUrl, {
            headers: { 'User-Agent': 'TaipeiDigitalTwinApp/1.0' },
          }).catch(() => null);
          if (nr && nr.ok) {
            const nj = await nr.json().catch(() => []);
            remoteMatches = (Array.isArray(nj) ? nj : [])
              .map((item: any, idx: number) => {
                const parts = String(item.display_name || q).split(',').map((s) => s.trim());
                return {
                  id: `nom-sug-${item.place_id \vert{}\vert{} idx}`, title: parts[0] \vert{}\vert{} q, subtitle: parts.slice(0, 3).join(' · '), lat: Number(item.lat), lng: Number(item.lon), sourceItem: null, }; }) .filter((x: any) => Number.isFinite(x.lat) && Number.isFinite(x.lng)); } }  if (!cancelled && remoteMatches.length > 0) { const seen = new Set([...presetMatches, ...localMatches].map((x) => x.title)); const merged = [ ...busMatches, ...presetMatches, ...remoteMatches.filter((x: any) => !seen.has(x.title)), ...localMatches, ].slice(0, 6); setSearchSuggestions(merged); } } catch (_) { } finally { if (!cancelled) setIsSearchingPlaces(false); } }, 280);  return () => { cancelled = true; clearTimeout(timer); }; }, [searchQuery, isOutsideTaipei, anchorLat, anchorLng]);  const handleToggleDemoMode = () => { const nextIsDemo = toggleDemoMode(); if (nextIsDemo) { Alert.alert( '切換成DEMO MODE', '預設位置已切換為「台北車站」（25.0478, 121.5170）', [{ text: '確定' }] ); mapRef.current?.flyTo?.( DEMO_TAIPEI_STATION.latitude, DEMO_TAIPEI_STATION.longitude, 15.5 ); if (voiceEnabled && voiceVolume > 0) { speakSiriStyle('已切換成 DEMO MODE，目前預設位置為台北車站。', { language: 'zh-TW', volume: voiceVolume, }); } } else { Alert.alert( '已切回手機即時定位', '位置已恢復跟隨手機真實 GPS 定位', [{ text: '確定' }] ); if (voiceEnabled && voiceVolume > 0) { speakSiriStyle('已恢復跟隨手機即時定位。', { language: 'zh-TW', volume: voiceVolume, }); } } };  const categories = useMemo( () => [ { id: 'spot', label: t.catSpot, icon: 'business-outline' as const }, { id: 'food', label: t.catFood, icon: 'restaurant-outline' as const }, { id: 'event', label: t.catEvent, icon: 'sparkles-outline' as const }, ], [t] );  const [reshuffleTick, setReshuffleTick] = useState(0); const [cardIndex, setCardIndex] = useState(0);  useEffect(() => { if (route?.params?.openAI) { sheetRef.current?.snapToIndex(2); } }, [route?.params?.openAI]);  useEffect(() => { const params: any = route?.params; if (!params) return;  if (params.busRoute?.name) { const targetBus = { city: params.busRoute.city \vert{}\vert{} 'Taipei', name: params.busRoute.name, }; setSearchQuery(targetBus.name); setTimeout(() => { handleSelectBusRoute(targetBus.name, targetBus.city); }, 300); }  if (params.navigateSpot) { const spot = params.navigateSpot; setActiveTripRoute(null); setTimeout(() => { mapRef.current?.startNavigation(spot); }, 300); }  if (params.tripRoute && Array.isArray(params.tripRoute.stops) && params.tripRoute.stops.length > 0) { setActiveTripRoute(params.tripRoute); sheetRef.current?.snapToIndex(0); setTimeout(() => { mapRef.current?.showTripRoute(params.tripRoute.stops); }, 300); } }, [route?.params]);  const safeLat = safeCoords.latitude; const safeLng = safeCoords.longitude; const weatherGridKey = `${safeLat.toFixed(2)},${safeLng.toFixed(2)}`;  useEffect(() => { let cancelled = false; fetch( `https://api.open-meteo.com/v1/forecast?latitude=${safeLat}&longitude=${safeLng}¤t_weather=true` ) .then((res) => res.json()) .then((data) => { if (!cancelled && data?.current_weather) { const tempNum = Math.round(data.current_weather.temperature); const code = data.current_weather.weathercode; const isRain = code >= 51; const isHot = tempNum >= 32; const cond = isRain ? 'rain' : isHot ? 'hot' : 'pleasant'; const wKey = isRain ? 'drizzle' : isHot ? 'hot' : 'pleasant'; setWeather({ temp: `${tempNum}°C`,
            icon: isRain ? '🌧️' : isHot ? '☀️' : '⛅',
            desc: t.weather[wKey].title,
            condition: cond,
          });
        }
      })
      .catch(() => {});

    return () => {
      cancelled = true;
    };
  }, [weatherGridKey, safeLat, safeLng, t]);

  const filteredDeck = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    const sourcePool = activeCategory === 'event' ? meetupCards : spotAndFoodCards;

    return sourcePool.filter((item) => {
      const matchCat = item.category === activeCategory;
      const matchSearch =
        !q ||
        item.title.toLowerCase().includes(q) ||
        item.location.toLowerCase().includes(q) ||
        (item.tags || []).some((tag: string) => tag.toLowerCase().includes(q));
      return matchCat && matchSearch;
    });
  }, [activeCategory, meetupCards, spotAndFoodCards, searchQuery]);

  const currentCard =
    filteredDeck.length > 0 ? filteredDeck[cardIndex % filteredDeck.length] : null;

  const currentCardRef = useRef<any>(null);
  currentCardRef.current = currentCard;
  const isSwipingRef = useRef(false);

  const handleStartNavigate = (spot: any) => {
    if (!spot?.lat || !spot?.lng) return;
    setActiveTripRoute(null);
    addHistory({
      title: spot.title || spot.name,
      category:
        spot.category === 'food' ? t.catFood : spot.category === 'event' ? t.catEvent : t.catSpot,
    });
    mapRef.current?.startNavigation(spot);
  };

  const handlePreviewOnMap = (item: any) => {
    if (!item?.lat || !item?.lng) return;
    addHistory({
      title: item.title,
      category:
        item.category === 'food' ? t.catFood : item.category === 'event' ? t.catEvent : t.catSpot,
    });
    sheetRef.current?.snapToIndex(0);
    mapRef.current?.flyTo(item.lat, item.lng, 16.5, item.title);
  };

  const handleSwipeDecision = useCallback(
    (direction: 'left' | 'right') => {
      const card = currentCardRef.current;
      if (!card) return;
      recordSwipePreference(card.tags || [], card.category, direction);
      setCardIndex((idx) => idx + 1);
    },
    [recordSwipePreference]
  );

  const swipeAnim = useRef(new Animated.ValueXY()).current;
  const triggerSwipe = useCallback(
    (dir: 'left' | 'right') => {
      if (isSwipingRef.current || !currentCardRef.current) return;
      isSwipingRef.current = true;
      const toX = dir === 'right' ? width * 0.9 : -width * 0.9;
      Animated.timing(swipeAnim, {
        toValue: { x: toX, y: 0 },
        duration: 200,
        useNativeDriver: false,
      }).start(() => {
        swipeAnim.setValue({ x: 0, y: 0 });
        handleSwipeDecision(dir);
        isSwipingRef.current = false;
      });
    },
    [handleSwipeDecision, swipeAnim]
  );

  const panResponder = useMemo(
    () =>
      PanResponder.create({
        onMoveShouldSetPanResponder: (_, g) =>
          !isSwipingRef.current && Math.abs(g.dx) > 12,
        onPanResponderMove: (_, g) => {
          swipeAnim.setValue({ x: g.dx, y: 0 });
        },
        onPanResponderRelease: (_, g) => {
          if (g.dx > SWIPE_THRESHOLD) {
            triggerSwipe('right');
          } else if (g.dx < -SWIPE_THRESHOLD) {
            triggerSwipe('left');
          } else {
            Animated.spring(swipeAnim, {
              toValue: { x: 0, y: 0 },
              friction: 6,
              useNativeDriver: false,
            }).start();
          }
        },
      }),
    [triggerSwipe, swipeAnim]
  );

  const baseRecommendations = useMemo(() => {
    const eligiblePool = spotAndFoodCards.filter(
      (item) => (item.googleRating || 0) >= MIN_QUALITY_RATING
    );

    const hasPositivePref = Object.values(userPrefs || {}).some((v) => Number(v) > 0);

    if (!hasPositivePref) {
      const weatherPreferred = eligiblePool.filter((item) =>
        weather.condition === 'rain' || weather.condition === 'hot'
          ? item.environment === 'indoor'
          : true
      );
      const sourceList = weatherPreferred.length >= 4 ? weatherPreferred : eligiblePool;
      return shuffleArray(sourceList)
        .slice(0, 5)
        .map((item) => ({
          ...item,
          isRandom: true,
          weatherMatched:
            (weather.condition === 'rain' && item.environment === 'indoor') ||
            (weather.condition === 'pleasant' && item.environment === 'outdoor'),
          matchPercent: null,
        }));
    }

    return eligiblePool
      .map((item) => {
        const { score, weatherMatched } = computeWeatherAwareKNNScore(
          userPrefs,
          item,
          weather.condition
        );
        const matchPercent = Math.min(99, Math.max(64, Math.round(62 + score * 36)));
        return {
          ...item,
          isRandom: false,
          weatherMatched,
          simScore: score,
          matchPercent,
        };
      })
      .sort((a, b) => b.simScore - a.simScore)
      .slice(0, 5);
  }, [spotAndFoodCards, userPrefs, weather.condition, reshuffleTick]);

  const aiRecommendations = useMemo(
    () =>
      baseRecommendations
        .filter((item) => item.id !== currentCard?.id)
        .slice(0, 3),
    [baseRecommendations, currentCard?.id]
  );

  const toggleAudioGuide = () => {
    if (!currentCard) return;
    if (isSpeaking) {
      Speech.stop();
      setIsSpeaking(false);
    } else {
      if (!voiceEnabled || voiceVolume <= 0) return;
      setIsSpeaking(true);
      speakSiriStyle(`${currentCard.title}。${currentCard.description