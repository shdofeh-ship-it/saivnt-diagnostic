const $ = (id) => document.getElementById(id);

const state = {
  config: null,
  ws: null,
  pc: null,
  localStream: null,
  roomCode: null,
  slot: null,
  makingOffer: false,
  ignoreOffer: false,
  lastOutbound: null,
  lastInbound: null,
  statsTimer: null,
};

function log(msg, level = 'info') {
  const ts = new Date().toISOString().slice(11, 23);
  const el = $('logBox');
  el.textContent = `[${ts}] [${level.toUpperCase()}] ${msg}\n` + el.textContent;
}

function setBadge(id, text, cls = '') {
  const el = $(id);
  el.textContent = text;
  el.className = `badge ${cls}`.trim();
}

function detectEnvironment() {
  const ua = navigator.userAgent || '';
  const isTelegram = Boolean(window.Telegram && window.Telegram.WebApp);
  const isIOS = /iPhone|iPad|iPod/i.test(ua);
  const isAndroid = /Android/i.test(ua);
  const iosMatch = ua.match(/OS (\d+[_\d]+)/i);
  const iosVer = iosMatch ? iosMatch[1].replace(/_/g, '.') : null;

  const parts = [];
  if (isTelegram) parts.push('Telegram WebView');
  if (isIOS) parts.push(`iOS ${iosVer || 'unknown'}`);
  else if (isAndroid) parts.push('Android');
  else parts.push('Desktop/Other');

  $('envBadge').textContent = `Env: ${parts.join(' / ')}`;
  log(`Environment detected: ${parts.join(' / ')} | UA: ${ua}`);
}

async function loadConfig() {
  const res = await fetch('/api/config');
  state.config = await res.json();
  const aura = state.config.aura || {};
  if (aura.hasKeys) {
    setBadge('auraBadge', 'Aura API: keys ready', 'ok');
  } else {
    setBadge('auraBadge', 'Aura API: needs keys in .env', 'warn');
  }
  log(`Config loaded. Allowed proxy origins: ${state.config.allowedProxyOrigins.length}`);
}

async function fetchGamesCatalog(forceRefresh = false) {
  log(forceRefresh ? 'Refreshing Aura catalog (bypass cache)...' : 'Loading Aura catalog...');
  try {
    const query = forceRefresh ? '?refresh=1' : '';
    const res = await fetch(`/api/aura/games${query}`);
    const json = await res.json();
    if (!res.ok) {
      setBadge('auraBadge', `Aura API: ${res.status}`, 'err');
      log(`Aura games error (${res.status}): ${json.message || json.error}`, 'err');
      $('diagReport').textContent = JSON.stringify(json, null, 2);
      return;
    }

    const list = Array.isArray(json.games) ? json.games : [];
    const select = $('gameSelect');
    select.innerHTML = '<option value="">— выберите игру —</option>';
    list.forEach((g) => {
      const opt = document.createElement('option');
      opt.value = String(g.id);
      const flags = [
        g.has_demo ? 'demo' : 'no-demo',
        g.is_mobile ? 'mobile' : 'desktop',
      ].join(', ');
      opt.textContent = `${g.title} — ${g.provider_name} [${flags}]`;
      opt.disabled = !g.has_demo;
      select.appendChild(opt);
    });

    setBadge('auraBadge', `Aura API: ${list.length} games${json.cached ? ' (cached)' : ''}`, 'ok');
    log(`Loaded ${list.length} games (cached=${Boolean(json.cached)})`);
  } catch (err) {
    setBadge('auraBadge', 'Aura API: network error', 'err');
    log(`Aura games network error: ${err.message}`, 'err');
  }
}

$('loadGamesBtn').onclick = () => fetchGamesCatalog(false);
$('refreshGamesBtn').onclick = () => fetchGamesCatalog(true);

function openUrlViaProxy(rawUrl) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return log('Invalid URL', 'err');
  }

  const encodedOrigin = encodeURIComponent(parsed.origin);
  const proxyUrl = `/proxy/${encodedOrigin}${parsed.pathname}${parsed.search}`;
  const frame = $('slotFrame');
  frame.onload = () => log(`iframe loaded: ${parsed.origin}${parsed.pathname}`);
  frame.onerror = () => log(`iframe failed to load: ${parsed.origin}${parsed.pathname}`, 'err');
  frame.src = proxyUrl;
  log(`Loading iframe via allowlisted proxy: ${parsed.origin}${parsed.pathname}`);
}

$('startDemoBtn').onclick = async () => {
  const gameId = $('gameSelect').value;
  if (!gameId) return log('Select a demo game first', 'warn');

  const body = {};
  const returnUrl = $('returnUrlInput').value.trim();
  if (returnUrl) body.return_url = returnUrl;
  body.gameId = gameId;

  log(`Starting Aura public demo for gameId=${gameId}...`);
  try {
    const res = await fetch('/api/aura/demo-session', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const json = await res.json();
    if (!res.ok) {
      log(`Demo start error (${res.status}): ${json.message || json.error}`, 'err');
      $('diagReport').textContent = JSON.stringify(json, null, 2);
      return;
    }

    if (!json.url) {
      log('Demo response missing url field. Inspect diagnostics.', 'warn');
      $('diagReport').textContent = JSON.stringify(json, null, 2);
      return;
    }

    $('demoUrl').value = json.url;
    openUrlViaProxy(json.url);
  } catch (err) {
    log(`Demo start network error: ${err.message}`, 'err');
  }
};

$('createRoomBtn').onclick = async () => {
  const headers = { 'Content-Type': 'application/json' };
  const adminToken = $('adminToken').value.trim();
  if (adminToken) headers['x-room-token'] = adminToken;

  const res = await fetch('/api/rooms', { method: 'POST', headers });
  const data = await res.json();
  if (!res.ok) {
    log(`Create room failed: ${JSON.stringify(data)}`, 'err');
    return;
  }

  $('roomCode').value = data.roomCode;
  $('peerToken').value = data.peerTokens.A;
  const box = $('createdTokensBox');
  box.style.display = 'flex';
  box.innerHTML = `<span class="badge ok">Room ${data.roomCode}</span>
    <span class="badge">Token A: <code>${data.peerTokens.A}</code></span>
    <span class="badge">Token B: <code>${data.peerTokens.B}</code></span>`;
  log(`Room ${data.roomCode} created (TTL ${Math.round((data.expiresAt - Date.now()) / 60000)}m)`);
};

function ensurePeerConnection() {
  if (state.pc) return state.pc;

  const pc = new RTCPeerConnection({
    iceServers: state.config?.iceServers || [{ urls: 'stun:stun.l.google.com:19302' }],
  });

  pc.onicecandidate = (ev) => {
    if (ev.candidate && state.ws?.readyState === WebSocket.OPEN) {
      state.ws.send(JSON.stringify({ type: 'ice-candidate', payload: ev.candidate }));
    }
  };

  pc.onconnectionstatechange = () => {
    setBadge('pcBadge', `WebRTC: ${pc.connectionState}`, pc.connectionState === 'connected' ? 'ok' : 'warn');
    log(`PeerConnection state: ${pc.connectionState}`);
  };

  pc.ontrack = (ev) => {
    const stream = ev.streams[0] || new MediaStream([ev.track]);
    $('remoteVideo').srcObject = stream;
    log(`Remote track received: ${ev.track.kind}`);
  };

  pc.onnegotiationneeded = async () => {
    try {
      state.makingOffer = true;
      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      state.ws?.send(JSON.stringify({ type: 'offer', payload: pc.localDescription }));
    } catch (err) {
      log(`Negotiation error: ${err.message}`, 'err');
    } finally {
      state.makingOffer = false;
    }
  };

  state.pc = pc;
  startStatsLoop();
  return pc;
}

$('joinBtn').onclick = () => {
  const room = $('roomCode').value.trim().toUpperCase();
  const token = $('peerToken').value.trim();
  if (!room || !token) return log('Room code and peer token are required', 'warn');

  if (state.ws) state.ws.close();
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const wsUrl = `${proto}//${location.host}/ws-signal?room=${encodeURIComponent(room)}&token=${encodeURIComponent(token)}`;
  const ws = new WebSocket(wsUrl);
  state.ws = ws;

  ws.onopen = () => {
    setBadge('wsBadge', `WS: ${room}`, 'ok');
    log(`Signaling connected to room ${room}`);
    ensurePeerConnection();
  };

  ws.onclose = (ev) => {
    setBadge('wsBadge', `WS: closed (${ev.code})`, 'err');
    log(`Signaling closed: ${ev.code} ${ev.reason || ''}`, 'warn');
  };

  ws.onmessage = async (ev) => {
    const msg = JSON.parse(ev.data);
    const pc = ensurePeerConnection();
    const polite = state.slot === 'B';

    if (msg.type === 'joined') {
      state.roomCode = msg.roomCode;
      state.slot = msg.slot;
      log(`Joined room ${msg.roomCode} as Peer ${msg.slot}. Peers: ${msg.peers.join(',')}`);
    } else if (msg.type === 'peer-joined') {
      log(`Peer ${msg.slot} joined`);
      if (state.localStream) {
        pc.dispatchEvent(new Event('negotiationneeded'));
      }
    } else if (msg.type === 'offer') {
      const offerCollision = msg.payload.type === 'offer' && (state.makingOffer || pc.signalingState !== 'stable');
      state.ignoreOffer = !polite && offerCollision;
      if (state.ignoreOffer) return;

      await pc.setRemoteDescription(msg.payload);
      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);
      ws.send(JSON.stringify({ type: 'answer', payload: pc.localDescription }));
    } else if (msg.type === 'answer') {
      await pc.setRemoteDescription(msg.payload);
    } else if (msg.type === 'ice-candidate' && msg.payload) {
      try {
        await pc.addIceCandidate(msg.payload);
      } catch (err) {
        if (!state.ignoreOffer) log(`ICE error: ${err.message}`, 'warn');
      }
    }
  };
};

$('loadProxyBtn').onclick = () => {
  const raw = $('demoUrl').value.trim();
  if (!raw) return log('Enter an approved demo slot URL', 'warn');
  openUrlViaProxy(raw);
};
$('loadDirectBtn').onclick = () => {
  try {
    const url = new URL($('demoUrl').value.trim());
    if (url.protocol !== 'https:') {
      return log('HTTPS required', 'err');
    }
    const frame = $('slotFrame');
    frame.onload = () => log('Direct iframe loaded');
    frame.src = url.href;
    log('Loading direct iframe: ' + url.origin);
  } catch {
    log('Invalid URL', 'err');
  }
};

function inspectFrameTree() {
  const report = { topOrigin: location.origin, frames: [] };

  function walk(win, depth = 0, pathLabel = 'top') {
    const info = { depth, path: pathLabel, accessible: false, canvases: [], webglCheck: null, error: null };
    try {
      const doc = win.document;
      info.accessible = true;
      info.origin = win.location.origin;

      const canvases = Array.from(doc.querySelectorAll('canvas'));
      info.canvases = canvases.map((c, idx) => {
        const rect = c.getBoundingClientRect();
        return {
          index: idx,
          id: c.id || null,
          width: c.width,
          height: c.height,
          area: c.width * c.height,
          rect: { w: Math.round(rect.width), h: Math.round(rect.height) },
          hasCaptureStream: typeof c.captureStream === 'function',
        };
      });

      const firstCanvas = canvases[0];
      if (firstCanvas) {
        info.webglCheck = {
          note: 'Non-mutating check: does not call getContext with custom attributes',
          clientWidth: firstCanvas.clientWidth,
          clientHeight: firstCanvas.clientHeight,
        };
      }

      const childFrames = Array.from(doc.querySelectorAll('iframe'));
      childFrames.forEach((f, i) => {
        try {
          if (f.contentWindow) walk(f.contentWindow, depth + 1, `${pathLabel}.iframe[${i}]`);
        } catch (err) {
          report.frames.push({ depth: depth + 1, path: `${pathLabel}.iframe[${i}]`, accessible: false, error: err.message });
        }
      });
    } catch (err) {
      info.error = `${err.name}: ${err.message}`;
    }
    report.frames.push(info);
  }

  walk(window, 0, 'top');
  return report;
}

$('scanDomBtn').onclick = () => {
  const report = inspectFrameTree();
  $('diagReport').textContent = JSON.stringify(report, null, 2);
  log('DOM/Canvas/iframe scan completed');
};

function findLargestAccessibleCanvas() {
  const candidates = [];
  const frame = $('slotFrame');
  try {
    const doc = frame.contentDocument;
    if (doc) {
      for (const c of doc.querySelectorAll('canvas')) candidates.push(c);
      for (const sub of doc.querySelectorAll('iframe')) {
        try {
          for (const c of sub.contentDocument?.querySelectorAll('canvas') || []) candidates.push(c);
        } catch {}
      }
    }
  } catch (err) {
    log(`Cannot inspect iframe canvases (SOP/sandbox): ${err.message}`, 'warn');
  }
  candidates.sort((a, b) => (b.width * b.height) - (a.width * a.height));
  return candidates[0] || null;
}

$('startCaptureBtn').onclick = async () => {
  const canvas = findLargestAccessibleCanvas();
  if (!canvas) return log('No accessible <canvas> found in iframe tree.', 'err');
  if (typeof canvas.captureStream !== 'function') return log('canvas.captureStream() not supported.', 'err');

  try {
    const stream = canvas.captureStream(24);
    state.localStream = stream;
    $('localVideo').srcObject = stream;

    const pc = ensurePeerConnection();
    pc.getSenders().forEach((s) => pc.removeTrack(s));
    stream.getTracks().forEach((track) => pc.addTrack(track, stream));

    log(`Started Canvas capture (${canvas.width}x${canvas.height}) -> WebRTC`);
  } catch (err) {
    log(`captureStream failed (${err.name}): ${err.message}`, 'err');
  }
};

$('stopCaptureBtn').onclick = () => {
  if (state.localStream) {
    state.localStream.getTracks().forEach((t) => t.stop());
    state.localStream = null;
  }
  $('localVideo').srcObject = null;
  log('Local capture stopped');
};

function checkVideoBlackScreen(videoEl, label) {
  if (!videoEl.videoWidth || !videoEl.videoHeight) {
    setBadge('blackBadge', `BlackScreen: NO_FRAMES (${label})`, 'err');
    log(`${label}: no decoded video frames`, 'warn');
    return;
  }
  const c = document.createElement('canvas');
  c.width = 64;
  c.height = 36;
  const ctx = c.getContext('2d');
  try {
    ctx.drawImage(videoEl, 0, 0, c.width, c.height);
    const data = ctx.getImageData(0, 0, c.width, c.height).data;
    let sum = 0;
    for (let i = 0; i < data.length; i += 4) sum += data[i] + data[i + 1] + data[i + 2];
    const avgLuma = sum / (data.length / 4) / 3;
    const isBlack = avgLuma < 2.0;
    setBadge('blackBadge', `BlackScreen: ${isBlack ? 'YES' : 'NO'} (${label}, luma=${avgLuma.toFixed(1)})`, isBlack ? 'err' : 'ok');
    log(`${label} black-screen check: isBlack=${isBlack}, avgLuma=${avgLuma.toFixed(2)}`);
  } catch (err) {
    setBadge('blackBadge', `BlackScreen: ERR (${label})`, 'warn');
    log(`${label} black-screen check error: ${err.message}`, 'warn');
  }
}

$('checkBlackLocalBtn').onclick = () => checkVideoBlackScreen($('localVideo'), 'Local');
$('checkBlackRemoteBtn').onclick = () => checkVideoBlackScreen($('remoteVideo'), 'Remote');

function startStatsLoop() {
  if (state.statsTimer) clearInterval(state.statsTimer);
  state.statsTimer = setInterval(async () => {
    if (!state.pc) return;
    const report = await state.pc.getStats();
    let outFps = '-', outKbps = '-', outDropped = '-', rttMs = '-';
    let inFps = '-', inKbps = '-', inDropped = '-', jitterMs = '-';

    report.forEach((s) => {
      if (s.type === 'outbound-rtp' && s.kind === 'video') {
        outFps = s.framesPerSecond ?? '-';
        outDropped = s.framesDropped ?? '-';
        if (state.lastOutbound && s.timestamp > state.lastOutbound.timestamp) {
          const dt = (s.timestamp - state.lastOutbound.timestamp) / 1000;
          const db = (s.bytesSent || 0) - (state.lastOutbound.bytesSent || 0);
          outKbps = Math.round((db * 8) / dt / 1000);
        }
        state.lastOutbound = s;
      }
      if (s.type === 'inbound-rtp' && s.kind === 'video') {
        inFps = s.framesPerSecond ?? '-';
        inDropped = s.framesDropped ?? '-';
        jitterMs = s.jitter != null ? Math.round(s.jitter * 1000) : '-';
        if (state.lastInbound && s.timestamp > state.lastInbound.timestamp) {
          const dt = (s.timestamp - state.lastInbound.timestamp) / 1000;
          const db = (s.bytesReceived || 0) - (state.lastInbound.bytesReceived || 0);
          inKbps = Math.round((db * 8) / dt / 1000);
        }
        state.lastInbound = s;
      }
      if (s.type === 'candidate-pair' && s.state === 'succeeded' && s.currentRoundTripTime != null) {
        rttMs = Math.round(s.currentRoundTripTime * 1000);
      }
    });

    $('txFps').textContent = outFps;
    $('txBitrate').textContent = outKbps;
    $('txDropped').textContent = outDropped;
    $('txRtt').textContent = rttMs;
    $('rxFps').textContent = inFps;
    $('rxBitrate').textContent = inKbps;
    $('rxDropped').textContent = inDropped;
    $('rxJitter').textContent = jitterMs;
  }, 1500);
}

detectEnvironment();
loadConfig().catch((e) => log(`Config error: ${e.message}`, 'err'));
