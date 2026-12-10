/**
 * Taipei Digital Twin - Backend API
 * Express + Supabase (PostgreSQL)
 * 部署到 Render.com
 */
require('dotenv').config();
const crypto  = require('crypto');
const express = require('express');
const cors    = require('cors');
const { createClient } = require('@supabase/supabase-js');

const app  = express();
const PORT = process.env.PORT || 3000;

const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY);

app.set('trust proxy', 1);
app.use(cors());
app.use(express.json({ limit: '100kb' }));

// ============================================================
// 高併發記憶體快取（減少多人同時使用時的外部 API 與 DB 負擔）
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
// 共用工具
// ============================================================
const UUID_RE   = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DEVICE_RE = /^[A-Za-z0-9_.:-]{16,80}$/;

const fail = (res, status, message) => res.status(status).json({ success: false, message });

function serverError(res, e, where) {
  console.error(`[${where}]`, e);
  return fail(res, 500, 'Server error');
}

function requireAdmin(req, res, next) {
  const want = process.env.ADMIN_KEY || '';
  if (!want) return fail(res, 503, 'ADMIN_KEY is not configured on the server');
  const given = Buffer.from(req.get('x-admin-key') || '');
  const wantB = Buffer.from(want);
  if (given.length !== wantB.length || !crypto.timingSafeEqual(given, wantB)) {
    return fail(res, 401, 'Invalid admin key');
  }
  next();
}

function getDeviceId(req) {
  const v = (req.get('x-device-id') || '').trim();
  return DEVICE_RE.test(v) ? v : null;
}

function requireDevice(req, res, next) {
  const id = getDeviceId(req);
  if (!id) return fail(res, 400, 'Missing or invalid x-device-id');
  req.deviceId = id;
  next();
}

const cleanText = (v, max) => (typeof v === 'string' ? v.trim().slice(0, max) : '');

// ============================================================
// 健康檢查
// ============================================================
app.get('/', (req, res) => {
  res.json({ status: 'ok', message: 'Taipei Digital Twin API', time: new Date().toISOString() });
});

// ============================================================
// 真實 Google 帳戶登入驗證 + 讀取永久 KNN 偏好向量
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
        headers: { Authorization: `Bearer ${accessToken}` },
      });
      if (!infoRes.ok) return fail(res, 401, 'Invalid Google access token');
      const info = await infoRes.json();
      googleUser = {
        sub: info.sub,
        email: info.email,
        name: info.name || info.email?.split('@')[0] || 'Google 玩家',
        picture: info.picture || '',
      };
    } else if (idToken) {
      const tokenRes = await fetch(
        `https://oauth2.googleapis.com/tokeninfo?id_token=${encodeURIComponent(idToken)}`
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

    // 先查詢該 Google 帳號是否已有永久 KNN 紀錄
    const { data: existingUser } = await supabase
      .from('app_users')
      .select('*')
      .eq('google_sub', googleUser.sub)
      .maybeSingle();

    const userPayload = {
      google_sub: googleUser.sub,
      email: googleUser.email,
      display_name: googleUser.name,
      avatar_url: googleUser.picture,
      last_login_at: new Date().toISOString(),
    };

    const { data: savedUser } = await supabase
      .from('app_users')
      .upsert(userPayload, { onConflict: 'google_sub' })
      .select()
      .maybeSingle();

    return res.json({
      success: true,
      user: {
        id: savedUser?.id || existingUser?.id || `google_${googleUser.sub}`,
        google_sub: googleUser.sub,
        email: googleUser.email,
        name: googleUser.name,
        avatar: googleUser.picture,
        knn_prefs: savedUser?.knn_prefs || existingUser?.knn_prefs || {},
        swipe_count: savedUser?.swipe_count || existingUser?.swipe_count || 0,
        visit_history: savedUser?.visit_history || existingUser?.visit_history || [],
        provider: 'google',
      },
    });
  } catch (e) {
    serverError(res, e, 'POST /api/auth/google');
  }
});

// ============================================================
// 基本帳號密碼註冊 / 登入（使用 Node 內建 crypto.scryptSync）
// ============================================================
function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${hash}`;
}

function verifyPassword(password, storedHash) {
  if (!storedHash || !storedHash.includes(':')) return false;
  const [salt, keyHex] = storedHash.split(':');
  const derived = crypto.scryptSync(password, salt, 64);
  const keyBuf = Buffer.from(keyHex, 'hex');
  if (derived.length !== keyBuf.length) return false;
  return crypto.timingSafeEqual(derived, keyBuf);
}

function formatPublicUser(row, fallbackProvider = 'local') {
  return {
    id: row.id,
    user_key: row.user_key || '',
    google_sub: row.google_sub || undefined,
    name: row.display_name || row.user_key || '台北探索者',
    email: row.email || '',
    avatar: row.avatar_url || '',
    knn_prefs: row.knn_prefs || {},
    swipe_count: row.swipe_count || 0,
    visit_history: Array.isArray(row.visit_history) ? row.visit_history : [],
    provider: row.auth_provider || fallbackProvider,
  };
}

app.post('/api/auth/register', async (req, res) => {
  try {
    const b = req.body || {};
    const rawKey = cleanText(b.user_key || b.username || b.email || '', 64);
    const password = typeof b.password === 'string' ? b.password : '';
    const displayName = cleanText(b.display_name || b.name || rawKey, 40) || rawKey;
    const email = cleanText(b.email || (rawKey.includes('@') ? rawKey : ''), 120) || null;

    if (!rawKey || rawKey.length < 2) {
      return fail(res, 400, '帳號至少需 2 個字元');
    }
    if (password.length < 4) {
      return fail(res, 400, '密碼至少需 4 碼');
    }

    const { data: existing, error: findErr } = await supabase
      .from('app_users')
      .select('id')
      .eq('user_key', rawKey)
      .maybeSingle();
    if (findErr) throw findErr;
    if (existing) {
      return fail(res, 409, '此帳號已被註冊，請直接登入或更換帳號');
    }

    const { data: created, error: insErr } = await supabase
      .from('app_users')
      .insert([{
        user_key: rawKey,
        password_hash: hashPassword(password),
        auth_provider: 'local',
        display_name: displayName,
        email,
        knn_prefs: {},
        swipe_count: 0,
        visit_history: [],
        last_login_at: new Date().toISOString(),
      }])
      .select('*')
      .single();

    if (insErr) throw insErr;
    return res.status(201).json({
      success: true,
      user: formatPublicUser(created, 'local'),
    });
  } catch (e) {
    serverError(res, e, 'POST /api/auth/register');
  }
});

app.post('/api/auth/login', async (req, res) => {
  try {
    const b = req.body || {};
    const rawKey = cleanText(b.user_key || b.username || b.email || '', 64);
    const password = typeof b.password === 'string' ? b.password : '';

    if (!rawKey || !password) {
      return fail(res, 400, '請輸入帳號與密碼');
    }

    const { data: user, error: findErr } = await supabase
      .from('app_users')
      .select('*')
      .eq('user_key', rawKey)
      .maybeSingle();
    if (findErr) throw findErr;

    if (!user || !verifyPassword(password, user.password_hash)) {
      return fail(res, 401, '帳號或密碼錯誤');
    }

    await supabase
      .from('app_users')
      .update({ last_login_at: new Date().toISOString() })
      .eq('id', user.id);

    return res.json({
      success: true,
      user: formatPublicUser(user, 'local'),
    });
  } catch (e) {
    serverError(res, e, 'POST /api/auth/login');
  }
});

// ============================================================
// 永久儲存使用者的 KNN 偏好權重與足跡（同時支援 Google / 帳密 / 訪客裝置）
// ============================================================
app.post('/api/user/knn-sync', async (req, res) => {
  try {
    const { google_sub, user_key, knn_prefs, swipe_count, visit_history } = req.body || {};
    const hasSub = typeof google_sub === 'string' && google_sub.trim().length > 0;
    const hasKey = typeof user_key === 'string' && user_key.trim().length > 0;

    if (!hasSub && !hasKey) {
      return fail(res, 400, 'Missing google_sub or user_key');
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

    let query = supabase.from('app_users').update(updates);
    if (hasSub) {
      query = query.eq('google_sub', google_sub.trim());
    } else {
      query = query.eq('user_key', user_key.trim());
    }

    const { data, error } = await query
      .select('id, knn_prefs, swipe_count')
      .maybeSingle();
    if (error) throw error;

    // 若是首次滑卡的訪客裝置（資料庫還沒有這筆 user_key），自動建檔保存
    if (!data && hasKey && !hasSub) {
      const { data: created, error: insErr } = await supabase
        .from('app_users')
        .insert([{
          user_key: user_key.trim(),
          display_name: '訪客旅人',
          auth_provider: 'guest',
          knn_prefs: updates.knn_prefs || {},
          swipe_count: updates.swipe_count || 0,
          visit_history: updates.visit_history || [],
          last_login_at: updates.last_login_at,
        }])
        .select('id, knn_prefs, swipe_count')
        .maybeSingle();
      if (insErr) throw insErr;
      return res.json({ success: true, data: created });
    }

    return res.json({ success: true, data });
  } catch (e) {
    serverError(res, e, 'POST /api/user/knn-sync');
  }
});

// ============================================================
// 台灣地標與地址即時搜尋（含 10 分鐘快取）
// ============================================================
app.get('/api/geocode', async (req, res) => {
  const q = String(req.query.q || '').trim();
  const lat = Number(req.query.lat) || 25.0478;
  const lng = Number(req.query.lng) || 121.5170;
  if (!q) return res.json({ success: true, data: [] });

  const cacheKey = `geo:${q.toLowerCase()}:${lat.toFixed(2)},${lng.toFixed(2)}`;
  const cached = getCache(cacheKey);
  if (cached) return res.json({ success: true, data: cached });

  try {
    const tomtomKey = process.env.TOMTOM_API_KEY;
    if (tomtomKey) {
      const url =
        `https://api.tomtom.com/search/2/search/${encodeURIComponent(q)}.json` +
        `?key=${encodeURIComponent(tomtomKey)}` +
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
              id: `tt-${item.id || idx}`,
              name,
              fullAddress: addr.startsWith(name) ? addr : `${name} · ${addr}`,
              lat: Number(item.position?.lat),
              lng: Number(item.position?.lon),
            };
          })
          .filter((x) => Number.isFinite(x.lat) && Number.isFinite(x.lng));

        if (results.length > 0) {
          setCache(cacheKey, results, 10 * 60 * 1000);
          return res.json({ success: true, data: results });
        }
      }
    }

    const nomUrl =
      `https://nominatim.openstreetmap.org/search?format=json&countrycodes=tw&accept-language=zh-TW&limit=6&q=${encodeURIComponent(q)}`;
    const nr = await fetch(nomUrl, { headers: { 'User-Agent': 'TaipeiDigitalTwin/1.0' } });
    const nj = nr.ok ? await nr.json() : [];
    const fallback = (Array.isArray(nj) ? nj : [])
      .map((item, idx) => {
        const parts = String(item.display_name || q).split(',').map((s) => s.trim());
        return {
          id: `nom-${item.place_id || idx}`,
          name: parts[0] || q,
          fullAddress: parts.slice(0, 3).join(' '),
          lat: Number(item.lat),
          lng: Number(item.lon),
        };
      })
      .filter((x) => Number.isFinite(x.lat) && Number.isFinite(x.lng));

    setCache(cacheKey, fallback, 10 * 60 * 1000);
    return res.json({ success: true, data: fallback });
  } catch (e) {
    console.error('[GET /api/geocode]', e);
    return res.json({ success: true, data: [] });
  }
});

// ============================================================
// 活動 Events（讀取公開；新增 / 修改 / 刪除需要管理員）
// ============================================================
app.get('/api/events', async (req, res) => {
  try {
    let query = supabase.from('events').select('*').order('created_at', { ascending: false });

    if (req.query.active !== undefined) {
      query = query.eq('active', req.query.active === 'true');
    }
    if (req.query.tag) {
      query = query.contains('tags', [req.query.tag]);
    }

    const { data, error } = await query;
    if (error) throw error;

    res.json({ success: true, data, total: data.length });
  } catch (e) {
    res.status(500).json({ success: false, message: e.message });
  }
});

app.get('/api/events/:id', async (req, res) => {
  try {
    const { data, error } = await supabase
      .from('events').select('*').eq('id', req.params.id).single();
    if (error) throw error;
    res.json({ success: true, data });
  } catch (e) {
    res.status(404).json({ success: false, message: 'Event not found' });
  }
});

app.post('/api/events', requireAdmin, async (req, res) => {
  try {
    const { title, description, location, lat, lng, time, tags, image } = req.body;
    if (!title || !lat || !lng) {
      return res.status(400).json({ success: false, message: 'title, lat, lng are required' });
    }

    const { data, error } = await supabase.from('events').insert([{
      title,
      description: description || '',
      location:    location    || '',
      lat:         parseFloat(lat),
      lng:         parseFloat(lng),
      time:        time        || '',
      tags:        Array.isArray(tags) ? tags : (tags ? tags.split(',').map(t => t.trim()) : []),
      image:       image       || '',
      active:      true,
    }]).select().single();

    if (error) throw error;
    res.status(201).json({ success: true, data });
  } catch (e) {
    res.status(500).json({ success: false, message: e.message });
  }
});

app.put('/api/events/:id', requireAdmin, async (req, res) => {
  try {
    const updates = { ...req.body, updated_at: new Date().toISOString() };
    if (updates.lat) updates.lat = parseFloat(updates.lat);
    if (updates.lng) updates.lng = parseFloat(updates.lng);
    if (updates.tags && !Array.isArray(updates.tags)) {
      updates.tags = updates.tags.split(',').map(t => t.trim());
    }
    delete updates.id;

    const { data, error } = await supabase
      .from('events').update(updates).eq('id', req.params.id).select().single();
    if (error) throw error;
    res.json({ success: true, data });
  } catch (e) {
    res.status(500).json({ success: false, message: e.message });
  }
});

app.patch('/api/events/:id/toggle', requireAdmin, async (req, res) => {
  try {
    const { data: current, error: fetchErr } = await supabase
      .from('events').select('active').eq('id', req.params.id).single();
    if (fetchErr) throw fetchErr;

    const { data, error } = await supabase
      .from('events')
      .update({ active: !current.active, updated_at: new Date().toISOString() })
      .eq('id', req.params.id).select().single();
    if (error) throw error;
    res.json({ success: true, data });
  } catch (e) {
    res.status(500).json({ success: false, message: e.message });
  }
});

app.delete('/api/events/:id', requireAdmin, async (req, res) => {
  try {
    const { data, error } = await supabase
      .from('events').delete().eq('id', req.params.id).select().single();
    if (error) throw error;
    res.json({ success: true, data });
  } catch (e) {
    res.status(500).json({ success: false, message: e.message });
  }
});

// ============================================================
// 周邊真實景點與美食（已修復純 JS 語法 + 5 分鐘熱點記憶體快取）
// ============================================================
app.get('/api/nearby-places', async (req, res) => {
  try {
    const lat = parseFloat(req.query.lat) || 25.0478;
    const lng = parseFloat(req.query.lng) || 121.5170;
    const category = req.query.category || 'spot';

    const gridCacheKey = `places:${category}:${lat.toFixed(2)},${lng.toFixed(2)}`;
    const memHit = getCache(gridCacheKey);
    if (memHit) {
      return res.json({ source: 'memory_cache', places: memHit });
    }

    const SUPABASE_URL = process.env.SUPABASE_URL;
    const SUPABASE_KEY =
      process.env.SUPABASE_KEY ||
      process.env.SUPABASE_SERVICE_ROLE_KEY ||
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
          Authorization: `Bearer ${SUPABASE_KEY}`,
          'Content-Type': 'application/json',
        }
      : null;

    let nearbyCached = [];
    if (SUPABASE_URL && sbHeaders) {
      const cacheRes = await fetch(
        `${SUPABASE_URL}/rest/v1/taiwan_places?select=*&category=eq.${category}&rating=gte.4.0`,
        { headers: sbHeaders }
      ).catch(() => null);
      const existing = cacheRes && cacheRes.ok ? await cacheRes.json() : [];
      nearbyCached = (Array.isArray(existing) ? existing : [])
        .map((row) => ({
          ...row,
          distance_km: Number(calcDistKm(lat, lng, Number(row.lat), Number(row.lng)).toFixed(1)),
        }))
        .filter((row) => row.distance_km <= 3.5)
        .sort((a, b) => a.distance_km - b.distance_km);

      if (nearbyCached.length >= 6) {
        setCache(gridCacheKey, nearbyCached, 5 * 60 * 1000);
        return res.json({ source: 'supabase_cache', places: nearbyCached });
      }
    }

    const newRows = [];

    if (TOMTOM_KEY) {
      const categorySet =
        category === 'food'
          ? '7315,9376'
          : '7376,7317,9362,7318,7332';

      const ttUrl = `https://api.tomtom.com/search/2/nearbySearch/.json?key=${encodeURIComponent(
        TOMTOM_KEY
      )}&lat=${lat}&lon=${lng}&radius=3500&limit=20&categorySet=${categorySet}&language=zh-TW`;
      const ttRes = await fetch(ttUrl).catch(() => null);
      if (ttRes && ttRes.ok) {
        const ttJson = await ttRes.json();
        const results = ttJson.results || [];
        results.forEach((item) => {
          const poi = item.poi || {};
          const addrObj = item.address || {};
          const pos = item.position || {};
          const title = String(poi.name || '').trim();
          if (!title || pos.lat == null || pos.lon == null) return;

          const district =
            addrObj.municipalitySubdivision || addrObj.municipality || '大台北地區';
          const freeform = String(addrObj.freeformAddress || '')
            .replace(/^台灣\s*/, '')
            .trim();
          const phone = String(poi.phone || '').trim();
          const catLabel =
            Array.isArray(poi.categories) && poi.categories[0]
              ? poi.categories[0]
              : category === 'food'
              ? '在地餐飲'
              : '特色地標';

          const isIndoor =
            category === 'food' || /(館|中心|餐廳|咖啡|百貨|劇院)/.test(title);

          let hash = 0;
          for (let i = 0; i < title.length; i++) {
            hash = (hash * 31 + title.charCodeAt(i)) >>> 0;
          }

          newRows.push({
            id: `tt-${item.id}`,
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
              ? `分類：${catLabel} · 地址：${freeform || district} · 電話：${phone}`
              : `分類：${catLabel} · 地址：${freeform || district}`,
            opening_hours: phone,
          });
        });
      }
    }

    if (nearbyCached.length + newRows.length < 4) {
      const ovFilter =
        category === 'food'
          ? 'node["amenity"~"restaurant|cafe|fast_food"]["name"](around:2500,' + lat + ',' + lng + ');'
          : 'node["tourism"~"attraction|museum|viewpoint|gallery"]["name"](around:3000,' + lat + ',' + lng + ');way["leisure"="park"]["name"](around:2500,' + lat + ',' + lng + ');';
      const ovQuery = `[out:json][timeout:8];(${ovFilter});out center 15;`;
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
            id: `osm-${el.id}`,
            title: name,
            category,
            environment: category === 'food' ? 'indoor' : 'outdoor',
            rating: 4.3,
            district: el.tags?.['addr:district'] || '大台北地區',
            full_address: addr,
            lat: Number(eLat),
            lng: Number(eLng),
            image_url: '',
            tags: [category === 'food' ? '在地美食' : '在地景點', '地圖實景'],
            description: `地址：${addr}`,
            opening_hours: el.tags?.opening_hours || '',
          });
        }
      }
    }

    if (newRows.length > 0 && SUPABASE_URL && sbHeaders) {
      await fetch(`${SUPABASE_URL}/rest/v1/taiwan_places`, {
        method: 'POST',
        headers: { ...sbHeaders, Prefer: 'resolution=merge-duplicates' },
        body: JSON.stringify(newRows),
      }).catch(() => {});
    }

    const seen = new Set();
    const merged = [...nearbyCached, ...newRows]
      .filter((row) => {
        if (!row.title || seen.has(row.title)) return false;
        seen.add(row.title);
        return true;
      })
      .map((row) => ({
        ...row,
        distance_km: Number(calcDistKm(lat, lng, Number(row.lat), Number(row.lng)).toFixed(1)),
      }))
      .sort((a, b) => a.distance_km - b.distance_km);

    setCache(gridCacheKey, merged, 5 * 60 * 1000);
    res.json({ source: 'live_places', places: merged });
  } catch (err) {
    console.error('nearby-places error:', err);
    res.status(500).json({ error: err.message, places: [] });
  }
});

// ============================================================
// 組隊 Meetups（使用者發起 → 管理員審核 → 大家 +1）
// ============================================================
const MEETUP_SELECT = '*, meetup_members(count)';

function toPublicMeetup(row, deviceId, joinedIds) {
  const { host_id, meetup_members, ...rest } = row;
  return {
    ...rest,
    member_count: (meetup_members?.[0]?.count ?? 0) + 1,
    is_host: !!deviceId && host_id === deviceId,
    joined:  joinedIds.has(row.id),
  };
}

async function getJoinedIds(deviceId, meetupIds) {
  if (!deviceId || meetupIds.length === 0) return new Set();
  const { data, error } = await supabase
    .from('meetup_members').select('meetup_id')
    .eq('user_id', deviceId).in('meetup_id', meetupIds);
  if (error) throw error;
  return new Set((data || []).map(r => r.meetup_id));
}

app.get('/api/meetups', async (req, res) => {
  try {
    const deviceId = getDeviceId(req);
    const { data, error } = await supabase
      .from('meetups').select(MEETUP_SELECT)
      .eq('status', 'approved')
      .gte('starts_at', new Date().toISOString())
      .order('starts_at', { ascending: true })
      .limit(100);
    if (error) throw error;

    const joined = await getJoinedIds(deviceId, data.map(r => r.id));
    res.json({ success: true, data: data.map(r => toPublicMeetup(r, deviceId, joined)) });
  } catch (e) { serverError(res, e, 'GET /api/meetups'); }
});

app.get('/api/meetups/mine', requireDevice, async (req, res) => {
  try {
    const deviceId = req.deviceId;
    const { data: mem, error: memErr } = await supabase
      .from('meetup_members').select('meetup_id').eq('user_id', deviceId);
    if (memErr) throw memErr;

    const ids = (mem || []).map(r => r.meetup_id).filter(id => UUID_RE.test(id));
    const filter = ids.length
      ? `host_id.eq.${deviceId},id.in.(${ids.join(',')})`
      : `host_id.eq.${deviceId}`;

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
    res.json({
      success: true,
      data: { member_count: (Number(data.member_count) || 0) + 1, joined: true },
    });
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
        return { ...rest, member_count: (meetup_members?.[0]?.count ?? 0) + 1 };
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
    if (!data) return fail(res, 409, `Meetup is not in a state that can become "${to}"`);
    res.json({ success: true, data });
  } catch (e) { serverError(res, e, `admin ${to}`); }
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
// 公車與行程分享
// ============================================================
require('./bus')(app, { fail });
require('./trips')(app, { supabase, fail, requireDevice, getDeviceId });
require('./recommend')(app, { supabase, fail });

app.listen(PORT, () => {
  console.log(`✅ API running on port ${PORT}`);
  if (!process.env.ADMIN_KEY) console.warn('⚠️  ADMIN_KEY is not set: admin routes will return 503');
});