import 'dotenv/config';
import http from 'http';
import path from 'path';
import crypto from 'crypto';
import express from 'express';
import { WebSocketServer } from 'ws';
import { createProxyMiddleware, responseInterceptor } from 'http-proxy-middleware';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT || 3000);
const SESSION_TTL_MS = Number(process.env.SESSION_TTL_MINUTES || 60) * 60 * 1000;
const ROOM_CREATE_TOKEN = (process.env.ROOM_CREATE_TOKEN || '').trim();
const ALLOW_TEST_HEADER_RELAXATION = process.env.ALLOW_TEST_HEADER_RELAXATION === 'true';

// Aura API v1 config (server-side only; never exposed to client)
const AURA_API_BASE_URL = (process.env.AURA_API_BASE_URL || 'https://api.slotgames.to/v1').replace(/\/+$/, '');
const AURA_PUBLIC_KEY = (process.env.AURA_PUBLIC_KEY || '').trim();
const AURA_PRIVATE_KEY = (process.env.AURA_PRIVATE_KEY || '').trim();
const AURA_GAMES_CACHE_TTL_MS = Math.max(5, Number(process.env.AURA_GAMES_CACHE_TTL_SECONDS || 60)) * 1000;
const AURA_DEMO_RETURN_URL = (process.env.AURA_DEMO_RETURN_URL || '').trim();

const ALLOWED_ORIGINS = (process.env.ALLOWED_PROXY_ORIGINS || '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean)
  .map((raw) => {
    const u = new URL(raw);
    return u.origin;
  });

let iceServers = [{ urls: 'stun:stun.l.google.com:19302' }];
if (process.env.ICE_SERVERS_JSON) {
  try {
    const parsed = JSON.parse(process.env.ICE_SERVERS_JSON);
    if (Array.isArray(parsed) && parsed.length > 0) {
      iceServers = parsed;
    }
  } catch (err) {
    console.warn('[WARN] Invalid ICE_SERVERS_JSON, falling back to default STUN:', err.message);
  }
}

const app = express();
app.use(express.json({ limit: '64kb' }));

// In-memory isolated rooms map (no persistent token logging)
const rooms = new Map();

function cleanupExpiredRooms() {
  const now = Date.now();
  for (const [code, room] of rooms.entries()) {
    if (now > room.expiresAt) {
      for (const peer of room.peers.values()) {
        try { peer.ws.close(4008, 'Room expired'); } catch {}
      }
      rooms.delete(code);
    }
  }
}
setInterval(cleanupExpiredRooms, 60_000).unref();

function generateRoomCode() {
  return crypto.randomBytes(3).toString('hex').toUpperCase();
}

function hashToken(token) {
  return crypto.createHash('sha256').update(token).digest('hex').slice(0, 12);
}

// Catalog cache + rate limiters (GET /games: 12 req/min, POST /games/:id/start/demo: 30 req/min)
const gamesCache = {
  data: null,
  expiresAt: 0,
  fetchedAt: null,
};

function createRateLimiter(limitPerMinute) {
  const timestamps = [];
  return function tryAcquire() {
    const now = Date.now();
    const windowStart = now - 60_000;
    while (timestamps.length > 0 && timestamps[0] <= windowStart) {
      timestamps.shift();
    }
    if (timestamps.length >= limitPerMinute) {
      const retryAfterMs = Math.max(1000, timestamps[0] + 60_000 - now);
      return { allowed: false, retryAfterSec: Math.ceil(retryAfterMs / 1000) };
    }
    timestamps.push(now);
    return { allowed: true, remaining: limitPerMinute - timestamps.length };
  };
}

const consumeGamesQuota = createRateLimiter(12);
const consumeDemoQuota = createRateLimiter(30);

function buildCatalogAuthHeaders() {
  const signature = crypto
    .createHmac('sha256', AURA_PRIVATE_KEY)
    .update('')
    .digest('hex');

  return {
    'Accept': 'application/json',
    'X-Public-Key': AURA_PUBLIC_KEY,
    'X-Signature': signature,
    'X-Idempotency-Key': crypto.randomUUID(),
  };
}

function getAuraStatus() {
  return {
    baseUrl: AURA_API_BASE_URL,
    hasKeys: Boolean(AURA_PUBLIC_KEY && AURA_PRIVATE_KEY),
    catalogRateLimitPerMin: 12,
    demoStartRateLimitPerMin: 30,
    demoModeNotes: 'Public demo mode fixes mobile: false and language: en; no webhook needed.',
  };
}

// Config endpoint for client ICE servers & allowlist metadata (never exposes secrets)
app.get('/api/config', (req, res) => {
  res.json({
    iceServers,
    allowedProxyOrigins: ALLOWED_ORIGINS,
    headerRelaxationEnabled: ALLOW_TEST_HEADER_RELAXATION,
    sessionTtlMinutes: Math.round(SESSION_TTL_MS / 60_000),
    aura: getAuraStatus(),
  });
});

// Aura API: GET /games with caching and 12 req/min rate limit
app.get('/api/aura/games', async (req, res) => {
  const forceRefresh = req.query.refresh === '1';
  const now = Date.now();

  if (!forceRefresh && Array.isArray(gamesCache.data) && now < gamesCache.expiresAt) {
    return res.json({
      ok: true,
      cached: true,
      fetchedAt: gamesCache.fetchedAt,
      expiresAt: gamesCache.expiresAt,
      count: gamesCache.data.length,
      games: gamesCache.data,
    });
  }

  if (!AURA_PUBLIC_KEY || !AURA_PRIVATE_KEY) {
    return res.status(503).json({
      error: 'AURA_KEYS_MISSING',
      message: 'Укажите AURA_PUBLIC_KEY и AURA_PRIVATE_KEY в .env на сервере.',
    });
  }

  const quota = consumeGamesQuota();
  if (!quota.allowed) {
    res.setHeader('Retry-After', String(quota.retryAfterSec));
    return res.status(429).json({
      error: 'RATE_LIMIT_EXCEEDED',
      message: `Превышен лимит каталога Aura (12 запросов/мин). Повторите через ${quota.retryAfterSec} сек.`,
      retryAfterSec: quota.retryAfterSec,
    });
  }

  const targetUrl = `${AURA_API_BASE_URL}/games`;
  try {
    const response = await fetch(targetUrl, {
      method: 'GET',
      headers: buildCatalogAuthHeaders(),
    });
    const text = await response.text();
    let payload;
    try { payload = JSON.parse(text); } catch { payload = { raw: text }; }

    if (!response.ok) {
      return res.status(response.status).json({
        error: 'AURA_UPSTREAM_ERROR',
        upstreamStatus: response.status,
        targetUrl,
        detail: payload,
      });
    }

    if (!Array.isArray(payload)) {
      return res.status(502).json({
        error: 'AURA_UNEXPECTED_FORMAT',
        message: 'Ожидался массив игр напрямую от GET /games.',
        targetUrl,
        detail: payload,
      });
    }

    const normalized = payload.map((g) => ({
      id: g.id,
      title: g.title,
      provider_name: g.provider_name,
      has_demo: Boolean(g.has_demo),
      is_mobile: Boolean(g.is_mobile),
    }));

    gamesCache.data = normalized;
    gamesCache.fetchedAt = now;
    gamesCache.expiresAt = now + AURA_GAMES_CACHE_TTL_MS;

    return res.json({
      ok: true,
      cached: false,
      fetchedAt: gamesCache.fetchedAt,
      expiresAt: gamesCache.expiresAt,
      count: normalized.length,
      games: normalized,
    });
  } catch (err) {
    return res.status(502).json({
      error: 'AURA_NETWORK_ERROR',
      message: err.message,
      targetUrl,
    });
  }
});

// Aura API: POST /games/:id/start/demo (no auth required, 30 req/min rate limit)
app.post('/api/aura/demo-session', async (req, res) => {
  const { gameId, return_url } = req.body || {};
  if (!gameId) {
    return res.status(400).json({ error: 'MISSING_GAME_ID', message: 'gameId is required' });
  }

  const quota = consumeDemoQuota();
  if (!quota.allowed) {
    res.setHeader('Retry-After', String(quota.retryAfterSec));
    return res.status(429).json({
      error: 'RATE_LIMIT_EXCEEDED',
      message: `Превышен лимит запуска демоигр Aura (30 запросов/мин). Повторите через ${quota.retryAfterSec} сек.`,
      retryAfterSec: quota.retryAfterSec,
    });
  }

  const bodyObj = { currency: 'USD' };
  const effectiveReturnUrl = (typeof return_url === 'string' && return_url.trim())
    ? return_url.trim()
    : AURA_DEMO_RETURN_URL;
  if (effectiveReturnUrl) {
    bodyObj.return_url = effectiveReturnUrl;
  }

  const encodedId = encodeURIComponent(String(gameId));
  const targetUrl = `${AURA_API_BASE_URL}/games/${encodedId}/start/demo`;

  try {
    const response = await fetch(targetUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Accept': 'application/json',
      },
      body: JSON.stringify(bodyObj),
    });
    const text = await response.text();
    let payload;
    try { payload = JSON.parse(text); } catch { payload = { raw: text }; }

    if (!response.ok) {
      return res.status(response.status).json({
        error: 'AURA_UPSTREAM_ERROR',
        upstreamStatus: response.status,
        targetUrl,
        detail: payload,
      });
    }

    const url = typeof payload?.url === 'string' ? payload.url : null;
    return res.json({
      ok: true,
      url,
      targetUrl,
      data: payload,
    });
  } catch (err) {
    return res.status(502).json({
      error: 'AURA_NETWORK_ERROR',
      message: err.message,
      targetUrl,
    });
  }
});

// Create an isolated room with a room code and per-peer join tokens
app.post('/api/rooms', (req, res) => {
  if (ROOM_CREATE_TOKEN) {
    const provided = req.get('x-room-token') || '';
    if (provided !== ROOM_CREATE_TOKEN) {
      return res.status(401).json({ error: 'Unauthorized room creation' });
    }
  }

  cleanupExpiredRooms();
  const code = generateRoomCode();
  const peerTokens = {
    A: crypto.randomBytes(16).toString('hex'),
    B: crypto.randomBytes(16).toString('hex'),
  };

  const room = {
    code,
    createdAt: Date.now(),
    expiresAt: Date.now() + SESSION_TTL_MS,
    tokenHashes: new Map([
      [hashToken(peerTokens.A), 'A'],
      [hashToken(peerTokens.B), 'B'],
    ]),
    peers: new Map(),
  };
  rooms.set(code, room);

  res.status(201).json({
    roomCode: code,
    expiresAt: room.expiresAt,
    peerTokens,
    note: 'Share each peer token only with its respective device. Tokens are never logged.',
  });
});

// Static diagnostic UI
app.use(express.static(path.join(__dirname, 'public')));

// Safe allowlisted reverse proxy for approved demo slot origins (HTTP + WebSocket upgrade)
const proxyCache = new Map();

function getOriginProxy(targetOrigin) {
  if (proxyCache.has(targetOrigin)) return proxyCache.get(targetOrigin);

  const proxy = createProxyMiddleware({
    target: targetOrigin,
    changeOrigin: true,
    ws: true,
    selfHandleResponse: ALLOW_TEST_HEADER_RELAXATION,
    pathRewrite: (pathname) => {
  const prefix = `/proxy/${encodeURIComponent(targetOrigin)}`;
  if (pathname.startsWith(prefix)) {
    return pathname.slice(prefix.length) || '/';
  }
  return pathname.replace(/^\/[^/]+/, '') || '/';
},
    on: {
      proxyReq: (proxyReq) => {
        proxyReq.removeHeader('cookie');
        proxyReq.removeHeader('authorization');
        proxyReq.setHeader('x-diagnostic-proxy', 'saivnt-kit');
      },
      proxyRes: (proxyRes) => {
  console.log('[PROXY DIAG]', JSON.stringify({
    origin: targetOrigin,
    status: proxyRes.statusCode,
    contentType: proxyRes.headers['content-type'],
    redirect: Boolean(proxyRes.headers.location),
    csp: Boolean(proxyRes.headers['content-security-policy']),
    frameOptions: proxyRes.headers['x-frame-options']
  }));
},
        : undefined,
      error: (err, _req, res) => {
        if (res && typeof res.headersSent === 'boolean' && !res.headersSent) {
          res.status(502).json({ error: 'Proxy error', detail: err.message });
        }
      },
    },
  });

  proxyCache.set(targetOrigin, proxy);
  return proxy;
}

function parseProxyTarget(rawUrl) {
  const parts = rawUrl.replace(/^\/+/, '').split('/');
  const encodedOrigin = parts.shift();
  if (!encodedOrigin) return { error: 'Missing encoded origin' };

  let targetOrigin;
  try {
    targetOrigin = new URL(decodeURIComponent(encodedOrigin)).origin;
  } catch {
    return { error: 'Invalid encoded origin' };
  }

  if (!ALLOWED_ORIGINS.includes(targetOrigin)) {
    return { error: 'Origin is not in ALLOWED_PROXY_ORIGINS', targetOrigin, status: 403 };
  }

  return { targetOrigin };
}

app.use('/proxy', (req, res, next) => {
  const parsed = parseProxyTarget(req.url);
  if (parsed.error) {
    return res.status(parsed.status || 400).json(parsed);
  }
  const proxy = getOriginProxy(parsed.targetOrigin);
  return proxy(req, res, next);
});

const server = http.createServer(app);
const wss = new WebSocketServer({ noServer: true });

server.on('upgrade', (req, socket, head) => {
  const reqUrl = req.url || '';
  if (reqUrl.startsWith('/ws-signal')) {
    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit('connection', ws, req);
    });
    return;
  }

  if (reqUrl.startsWith('/proxy/')) {
    const parsed = parseProxyTarget(reqUrl.slice('/proxy/'.length));
    if (parsed.error) {
      socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
      socket.destroy();
      return;
    }
    const proxy = getOriginProxy(parsed.targetOrigin);
    if (typeof proxy.upgrade === 'function') {
      proxy.upgrade(req, socket, head);
      return;
    }
  }

  socket.destroy();
});

function safeSend(ws, payload) {
  if (ws.readyState === ws.OPEN) {
    ws.send(JSON.stringify(payload));
  }
}

wss.on('connection', (ws, req) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const roomCode = (url.searchParams.get('room') || '').toUpperCase().trim();
  const token = (url.searchParams.get('token') || '').trim();

  cleanupExpiredRooms();
  const room = rooms.get(roomCode);
  if (!room) {
    ws.close(4004, 'Room not found or expired');
    return;
  }

  const slot = room.tokenHashes.get(hashToken(token));
  if (!slot) {
    ws.close(4001, 'Invalid peer token');
    return;
  }

  const existing = room.peers.get(slot);
  if (existing) {
    try { existing.ws.close(4009, 'Replaced by new connection'); } catch {}
  }

  room.peers.set(slot, { ws, slot, joinedAt: Date.now() });
  const peersList = Array.from(room.peers.keys());
  safeSend(ws, { type: 'joined', roomCode, slot, peers: peersList });

  for (const [otherSlot, peer] of room.peers.entries()) {
    if (otherSlot !== slot) {
      safeSend(peer.ws, { type: 'peer-joined', slot });
    }
  }

  ws.on('message', (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw.toString('utf8'));
    } catch {
      safeSend(ws, { type: 'error', error: 'Invalid JSON' });
      return;
    }

    if (!msg || typeof msg.type !== 'string') return;
    if (msg.type === 'ping') {
      safeSend(ws, { type: 'pong', ts: Date.now() });
      return;
    }

    if (['offer', 'answer', 'ice-candidate', 'diag-note'].includes(msg.type)) {
      for (const [otherSlot, peer] of room.peers.entries()) {
        if (otherSlot !== slot) {
          safeSend(peer.ws, {
            type: msg.type,
            from: slot,
            payload: msg.payload,
            ts: Date.now(),
          });
        }
      }
    }
  });

  ws.on('close', () => {
    const current = room.peers.get(slot);
    if (current && current.ws === ws) {
      room.peers.delete(slot);
      for (const peer of room.peers.values()) {
        safeSend(peer.ws, { type: 'peer-left', slot });
      }
    }
  });
});

server.listen(PORT, '0.0.0.0', () => {
  const aura = getAuraStatus();
  console.log(`[SAIVNT DIAG] Listening on http://0.0.0.0:${PORT}`);
  console.log(`[SAIVNT DIAG] Allowed proxy origins: ${ALLOWED_ORIGINS.length ? ALLOWED_ORIGINS.join(', ') : '(none)'}`);
  console.log(`[SAIVNT DIAG] Header relaxation enabled: ${ALLOW_TEST_HEADER_RELAXATION}`);
  console.log(`[SAIVNT DIAG] Aura API v1: ${aura.baseUrl} | keys configured: ${aura.hasKeys}`);
});
