(() => {
  const isTop = window === window.top;
  const isOurEmbed = /(^|[#&])vrx-helper(=|&|$)/.test(location.hash) || window.name === 'vrx-helper';
  if (!isTop && !isOurEmbed) return;

  const b64 = globalThis.VRX.b64;
  const R = globalThis.VRX.ranges;
  const log = (...a) => console.debug('[Sing]', ...a);
  const DEFAULT_SETTINGS = { enabled: false, vocalLevel: 0, semitones: 0, modelId: 'inst_hq_5', quality: 'balanced' };
  const MODELS = [
    { id: 'inst_hq_5', label: 'MDX-Net Inst HQ 5 (2025, default)' },
    { id: 'inst_hq_3', label: 'MDX-Net Inst HQ 3' },
  ];

  const hookListeners = new Set();
  window.addEventListener('message', (e) => {
    if (e.source !== window || !e.data || e.data.__vrx !== true) return;
    for (const l of hookListeners) { try { l(e.data); } catch (err) { log('hook listener error', err); } }
  });
  const cmdHook = (msg) => window.postMessage(Object.assign({ __vrxCmd: true }, msg), location.origin);

  const CONNECT_TIMEOUT_MS = 15000;
  async function connectEngine(name) {
    const res = await Promise.race([
      chrome.runtime.sendMessage({ type: 'ensure-offscreen' }),
      new Promise((_, reject) => setTimeout(() => reject(new Error("the extension's background worker did not answer")), CONNECT_TIMEOUT_MS)),
    ]);
    if (!res || !res.ok) throw new Error((res && res.error) || 'offscreen document unavailable');
    return chrome.runtime.connect({ name });
  }

  const taskChannel = new MessageChannel();
  const tasks = [];
  taskChannel.port1.onmessage = () => { const fn = tasks.shift(); if (fn) fn(); };
  const queueTask = (fn) => { tasks.push(fn); taskChannel.port2.postMessage(0); };

  function makeSegmentQueue(send) {
    const queue = [];
    let scheduled = false;
    const flush = () => {
      scheduled = false;
      const deadline = performance.now() + 4;
      while (queue.length) {
        send(queue.shift());
        if (performance.now() >= deadline) break;
      }
      if (queue.length) { scheduled = true; queueTask(flush); }
    };
    const push = (item) => {
      queue.push(item);
      if (!scheduled) { scheduled = true; queueTask(flush); }
    };
    return {
      segment(m) {
        const bytes = new Uint8Array(m.buf);
        if (bytes.length <= SEG_CHUNK_BYTES) { push({ m, bytes }); return; }
        for (let o = 0; o < bytes.length; o += SEG_CHUNK_BYTES) push({ m, bytes: bytes.subarray(o, Math.min(bytes.length, o + SEG_CHUNK_BYTES)) });
      },
      control(msg) { push({ ctrl: msg }); },
      clear() { queue.length = 0; },
    };
  }

  const SEG_CHUNK_BYTES = 192 * 1024;

  function segmentMessage(m, bytes) {
    return {
      type: 'seg', key: m.key, mime: m.mime, tsOffset: m.tsOffset || 0,
      msDuration: Number.isFinite(m.msDuration) ? m.msDuration : null, ad: !!m.ad, retained: !!m.retained,
      b64: b64.encode(bytes),
    };
  }

  if (isOurEmbed) {
    const videoId = location.pathname.startsWith('/embed/') ? location.pathname.slice('/embed/'.length).split(/[/?#]/)[0] : new URLSearchParams(location.search).get('v');
    const HELD_MAX = 500;
    let port = null, attached = false, everAttached = false, closed = false, reconnects = 0, failures = 0, helloRetries = 0;
    const held = [];
    const heldDropped = new Set();
    const send = (msg) => {
      if (port && attached) { try { port.postMessage(msg); return; } catch (e) { port = null; attached = false; } }
      if (held.length < HELD_MAX || msg.type !== 'seg') held.push(msg);
      else heldDropped.add(msg.key);
    };
    const flushHeld = () => {
      const items = held.splice(0);
      for (const key of heldDropped) items.push({ type: 'discontinuity', key });
      heldDropped.clear();
      for (let i = 0; i < items.length; i++) {
        try { port.postMessage(items[i]); } catch (e) { port = null; attached = false; held.unshift(...items.slice(i)); return; }
      }
    };
    const relayQueue = makeSegmentQueue((item) => send(item.ctrl || segmentMessage(item.m, item.bytes)));
    hookListeners.add((m) => {
      if (m.t === 'seg') relayQueue.segment(m);
      else if (m.t === 'sb-reset' || m.t === 'sb-new' || m.t === 'discontinuity') relayQueue.control({ type: m.t, key: m.key, mime: m.mime });
      else if (m.t === 'embed') { const { t, buf, ...rest } = m; send({ type: 'embed', ...rest }); }
    });
    send({ type: 'embed', event: 'alive', href: location.href, top: window === window.top, stage: 'content-script' });
    const hello = () => { if (port) { try { port.postMessage({ type: 'hello', role: 'capture', source: 'embed', videoId, href: location.href }); } catch (e) {  } } };
    const closeSelf = () => { closed = true; if (isTop) { try { window.close(); } catch (e) {  } } };
    const connect = () => {
      if (closed) return;
      connectEngine('vrx-capture').then((p) => {
        port = p; failures = 0;
        p.onMessage.addListener((msg) => {
          if (!msg) return;
          if (msg.type === 'throttle') cmdHook({ t: 'throttle', on: !!msg.on });
          else if (msg.type === 'attached') {
            attached = true; reconnects = 0; helloRetries = 0;
            if (everAttached) cmdHook({ t: 'heads' });
            everAttached = true;
            flushHeld();
          }
          else if (msg.type === 'no-session') { attached = false; if (helloRetries++ < 15) setTimeout(hello, 2000); else closeSelf(); }
          else if (msg.type === 'done') closeSelf();
        });
        p.onDisconnect.addListener(() => {
          if (port !== p) return;
          port = null; attached = false;
          if (!closed) setTimeout(connect, Math.min(10000, 1000 * Math.pow(2, reconnects++)));
        });
        hello();
      }).catch((e) => {
        log('embed relay could not connect', e);
        if (++failures < 6) setTimeout(connect, 2000 * failures); else closeSelf();
      });
    };
    connect();
    return;
  }

  const S = {
    settings: { ...DEFAULT_SETTINGS },
    videoId: null, video: null, duration: null,
    port: null, sessionActive: false, sessionToken: 0, engineReady: false, reconnectAttempts: 0,
    panel: null, overlay: null, overlayBar: null, mounting: null,
    helper: null, helperWatchdog: null, helperFailures: [], helperRetryAt: 0, captureNeeded: false,
    helperWanted: false, helperGateSince: null, helperThrottled: false, helperThrottledAt: 0, lastStallAt: 0,
    adShowing: false, adObserver: null,
    engineState: null, takeover: false, heartbeat: null, videoListeners: [], preflight: null,
    pending: [], pendingBytes: 0, pendingDropped: new Set(),
    lastPlayhead: 0, lastSentPlaying: null, durationMismatchTicks: 0, durationRestarts: 0,
    lastPong: null, pendingVideo: null, pendingVideoTicks: 0,
    qualityPrefBefore: undefined,
  };

  const wall = () => Date.now();
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  async function waitFor(fn, timeoutMs = 15000, interval = 250) {
    const t0 = Date.now();
    for (;;) {
      const v = fn();
      if (v) return v;
      if (Date.now() - t0 > timeoutMs) return null;
      await sleep(interval);
    }
  }
  const isMusic = location.hostname === 'music.youtube.com';
  const currentVideoId = () => {
    const v = new URLSearchParams(location.search).get('v');
    if (v && (location.pathname === '/watch' || isMusic)) return v;
    if (isMusic && S.lastPong && S.lastPong.videoId) return S.lastPong.videoId;
    return null;
  };
  function findMountTarget() {
    if (isMusic) {
      return document.querySelector('ytmusic-player-page #side-panel')
        || document.querySelector('ytmusic-player-page .side-panel')
        || document.querySelector('ytmusic-player-page #main-panel')
        || document.querySelector('ytmusic-player-page')
        || document.querySelector('ytmusic-app-layout');
    }
    return document.querySelector('#movie_player .ytp-right-controls')
      || document.querySelector('#movie_player')
      || document.querySelector('.html5-video-player');
  }
  function findProgressBar() {
    if (isMusic) return null;
    return document.querySelector('#movie_player .ytp-progress-bar');
  }
  const mainVideo = () => document.querySelector('#movie_player video.html5-main-video')
    || document.querySelector('#movie_player video')
    || (isMusic ? (document.querySelector('ytmusic-player video.html5-main-video') || document.querySelector('video.html5-main-video') || document.querySelector('video')) : null);

  const QUALITY_KEY = 'yt-player-quality';
  const readQualityPref = () => { try { return localStorage.getItem(QUALITY_KEY); } catch (e) { return null; } };
  const prefIsLowest = (v) => typeof v === 'string' && /quality\\?":\s*\\?"?144\b/.test(v);
  const writeQualityPref = (v) => { try { if (v === null) localStorage.removeItem(QUALITY_KEY); else localStorage.setItem(QUALITY_KEY, v); } catch (e) {  } };
  window.addEventListener('storage', (e) => {
    if (e.key !== QUALITY_KEY || !S.helper || S.qualityPrefBefore === undefined) return;
    if (prefIsLowest(e.newValue) && !prefIsLowest(S.qualityPrefBefore)) {
      log("restoring the quality preference the helper's player changed");
      writeQualityPref(S.qualityPrefBefore);
    }
  });
  async function repairQualityPreference() {
    try {
      const { qualityRepaired } = await chrome.storage.local.get('qualityRepaired');
      if (qualityRepaired) return;
      if (prefIsLowest(readQualityPref())) { writeQualityPref(null); log("cleared the 144p quality preference left by an earlier version's helper"); }
      await chrome.storage.local.set({ qualityRepaired: true });
    } catch (e) {  }
  }

  async function loadSettings() {
    try {
      const { settings } = await chrome.storage.local.get('settings');
      S.settings = { ...DEFAULT_SETTINGS, ...(settings || {}) };
    } catch (e) { log('settings load failed', e); }
  }
  function saveSettings(patch) {
    S.settings = { ...S.settings, ...patch };
    if (S.panel) S.panel.setSettings(S.settings);
    sendToEngine({ type: 'settings', settings: S.settings });
    try { chrome.storage.local.set({ settings: S.settings }).catch((e) => log('settings save failed', e)); } catch (e) { log('settings save failed', e); }
  }
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local' || !changes.settings) return;
    const next = { ...DEFAULT_SETTINGS, ...(changes.settings.newValue || {}) };
    const wasEnabled = S.settings.enabled;
    S.settings = next;
    if (S.panel) S.panel.setSettings(next);
    sendToEngine({ type: 'settings', settings: next });
    if (next.enabled !== wasEnabled) {
      const on = next.enabled && !!currentVideoId();
      cmdHook({ t: 'arm', on: on });
      cmdHook({ t: 'capture', on: on });
      if (next.enabled) startSession(); else stopSession();
    }
  });

  const uiCallbacks = {
    toggle: (enabled) => { cmdHook({ t: 'arm', on: enabled }); cmdHook({ t: 'capture', on: enabled }); if (!enabled) pendingClear(); saveSettings({ enabled }); if (enabled) startSession(); else stopSession(); },
    vocalLevel: (level) => saveSettings({ vocalLevel: Math.min(1, Math.max(0, level)) }),
    transpose: (n) => saveSettings({ semitones: Math.max(-7, Math.min(7, Math.round(n))) }),
    model: (modelId) => saveSettings({ modelId }),
    quality: (quality) => saveSettings({ quality }),
    retry: () => { stopSession(); startSession(); },
    clearCache: () => sendToEngine({ type: 'clear-cache' }),
  };

  function mountUI() {
    if (S.mounting) return S.mounting;
    S.mounting = (async () => {
      const mount = await waitFor(findMountTarget, 20000);
      if (!mount || !globalThis.VRX_UI) return;
      if (!S.panel) {
        S.panel = globalThis.VRX_UI.createPanel({ mount, models: MODELS, settings: S.settings, on: uiCallbacks });
        if (isMusic) S.panel.el.classList.add('vrx-music');
      } else S.panel.ensureMounted(mount);
      refreshOverlayTarget();
      pushUIState();
    })().finally(() => { S.mounting = null; });
    return S.mounting;
  }
  function refreshOverlayTarget() {
    const bar = findProgressBar();
    if (!bar || !globalThis.VRX_UI) return;
    if (S.overlay && S.overlayBar === bar && bar.isConnected) return;
    if (S.overlay) { try { S.overlay.destroy(); } catch (e) {  } }
    S.overlay = globalThis.VRX_UI.createSeekbarOverlay(bar);
    S.overlayBar = bar;
  }
  function pushUIState() {
    if (!S.panel) return;
    const es = S.engineState;
    const playhead = S.video ? S.video.currentTime : null;
    let state;
    if (!S.settings.enabled) {
      state = { phase: 'off', message: 'Turn on to remove vocals from this video. Processing happens on this device.', detail: null, backend: null, speed: null, duration: S.duration, captured: [], decoded: [], processed: [], playhead, fromCache: false };
    } else if (!es) {
      state = { phase: 'starting', message: S.preflight || 'Starting the audio engine…', detail: null, backend: null, speed: null, duration: S.duration, captured: [], decoded: [], processed: [], playhead, fromCache: false };
    } else {
      state = { ...es, playhead, duration: es.duration || S.duration };
    }
    S.panel.setState(state);
    if (S.overlay) S.overlay.update({ duration: state.duration, processed: state.processed || [], decoded: state.decoded || [] });
  }
  function setPreflight(message) {
    if (S.preflight === message) return;
    S.preflight = message;
    pushUIState();
  }

  function sendToEngine(msg) {
    if (!S.port) return false;
    try { S.port.postMessage(msg); return true; } catch (e) { log('port send failed', e); return false; }
  }

  function handleEngineMessage(m) {
    switch (m.type) {
      case 'plan':
        S.engineReady = true;
        S.reconnectAttempts = 0;
        pendingDrain();
        S.captureNeeded = !!m.needCapture;
        if (m.needCapture) wantHelper(); else { S.helperWanted = false; removeHelper(); }
        break;
      case 'need-embed': wantHelper(); break;
      case 'capture-complete': S.captureNeeded = false; S.helperWanted = false; removeHelper(); break;
      case 'embed-alive': if (S.helper) { S.helper.alive = true; log('helper', S.helper.kind, 'alive:', m.info || ''); } break;
      case 'embed-keepalive': if (S.helper) S.helper.alive = true; break;
      case 'embed-dom': if (S.helper) { S.helper.dom = m.info; S.helper.lastProgress = Date.now(); log('helper', S.helper.kind, 'page state:', m.info); } break;
      case 'embed-progress': if (S.helper) { S.helper.progress = true; S.helper.lastProgress = Date.now(); } break;
      case 'embed-ended': if (S.helper) { S.helper.progress = true; S.helper.ended = true; S.helper.lastProgress = Date.now(); } break;
      case 'embed-error': failHelper('helper player error: ' + (m.message || 'unknown')); break;
      case 'embed-failed': removeHelper(); break;
      case 'state':
        S.engineState = m.state;
        pushUIState();
        break;
      case 'takeover':
        setTakeover(!!m.on);
        break;
      case 'error':
        S.engineState = { ...(S.engineState || {}), phase: 'error', message: m.message || 'Engine error', detail: m.detail || null };
        pushUIState();
        break;
      default: break;
    }
  }

  const PLAYER_SWITCH_WAIT_MS = 10000;
  const DURATION_WAIT_MS = 30000;
  const AD_WAIT_MAX_MS = 5 * 60 * 1000;
  const MAX_DURATION_RESTARTS = 3;
  const MSE_WORKER_MESSAGE = 'YouTube is playing this video from a worker thread on this page, where the extension cannot capture the audio. Reloading the page may give you the normal player.';

  function mseInWorker(v) {
    try { return !!v.srcObject && typeof MediaSourceHandle === 'function' && v.srcObject instanceof MediaSourceHandle; } catch (e) { return false; }
  }
  function isLive(video) {
    if (video.duration === Infinity) return true;
    const player = document.getElementById('movie_player') || document.querySelector('.html5-video-player');
    return !!(player && player.querySelector('.ytp-time-display.ytp-live'));
  }
  async function waitForPlayerOn(videoId, alive) {
    const t0 = Date.now();
    for (;;) {
      if (!alive()) return false;
      cmdHook({ t: 'ping' });
      await sleep(250);
      const p = S.lastPong;
      if (p && (p.videoId === videoId || p.videoId == null)) return true;
      if (Date.now() - t0 > PLAYER_SWITCH_WAIT_MS) return true;
      setPreflight('Waiting for the player to switch to this video…');
    }
  }
  async function waitForDuration(video, alive) {
    const t0 = Date.now();
    let since = t0;
    for (;;) {
      if (!alive()) return null;
      if (isLive(video)) return 'live';
      if (Date.now() - t0 > AD_WAIT_MAX_MS) return null;
      cmdHook({ t: 'ping' });
      if (S.adShowing) { setPreflight('Waiting for the ad to finish…'); since = Date.now(); }
      else {
        const d = video.duration;
        const p = S.lastPong;
        const pd = p && p.videoId === S.videoId && Number.isFinite(p.duration) && p.duration > 0 ? p.duration : NaN;
        if (Number.isFinite(d) && d > 0 && (!Number.isFinite(pd) || Math.abs(d - pd) <= 2)) return d;
        if (Date.now() - since > DURATION_WAIT_MS) return Number.isFinite(pd) ? pd : (Number.isFinite(d) && d > 0 ? d : null);
      }
      await sleep(200);
    }
  }

  async function startSession() {
    if (!S.settings.enabled || S.sessionActive) return;
    const videoId = currentVideoId();
    if (!videoId) return;
    const token = ++S.sessionToken;
    const alive = () => S.sessionActive && S.sessionToken === token && S.videoId === videoId;
    S.sessionActive = true;
    S.videoId = videoId;
    S.engineState = null; S.engineReady = false;
    S.helperFailures = []; S.helperRetryAt = 0; S.captureNeeded = false;
    S.helperGateSince = null; S.helperThrottled = false; S.lastStallAt = 0; S.preflight = null; S.durationMismatchTicks = 0;
    pushUIState();
    const video = await waitFor(mainVideo, 20000);
    if (!alive()) return;
    if (!video) { failSession('Could not find the video player on this page.'); return; }
    S.video = video;
    attachAdObserver();
    await waitForPlayerOn(videoId, alive);
    if (!alive()) return;
    const duration = await waitForDuration(video, alive);
    if (!alive()) return;
    if (duration === 'live') { failSession('Live streams are not supported.'); return; }
    if (!duration) { failSession('The video duration is not available.'); return; }
    if (duration > 60 * 60) { failSession('Videos longer than 60 minutes are not supported (memory).'); return; }
    if (mseInWorker(video)) { failSession(MSE_WORKER_MESSAGE); return; }
    S.duration = duration;
    S.preflight = null;
    if (!playerSettled(video, ENGINE_MIN_BUFFER_SECONDS)) {
      setPreflight('Waiting for the video to finish buffering…');
      const t0 = Date.now();
      await waitFor(() => (playerSettled(video, ENGINE_MIN_BUFFER_SECONDS) || !alive() ? true : null), ENGINE_MAX_WAIT_MS, 250);
      if (!alive()) return;
      S.preflight = null;
      log('engine start gate waited', Date.now() - t0, 'ms');
    }
    try {
      const port = await connectEngine('vrx-controller');
      if (!alive()) { port.disconnect(); return; }
      S.port = port;
      port.onMessage.addListener(handleEngineMessage);
      port.onDisconnect.addListener(() => {
        if (S.port !== port) return;
        S.port = null; S.engineReady = false;
        setTakeover(false);
        if (S.sessionActive) {
          cmdHook({ t: 'capture', on: false });
          removeHelper();
          if (S.reconnectAttempts++ < 3) { S.sessionActive = false; setTimeout(startSession, 1500); }
          else failSession('Lost the connection to the audio engine. Reload the page to retry.');
        }
      });
      const title = (document.title || '').replace(/ - YouTube( Music)?$/, '');
      port.postMessage({ type: 'hello', role: 'controller', videoId, duration, title, settings: S.settings, wall: wall() });
    } catch (e) {
      failSession('Could not start the audio engine: ' + (e && e.message ? e.message : e));
      return;
    }
    attachVideo(video);
    cmdHook({ t: 'shadow' });
    cmdHook({ t: 'arm', on: true });
    cmdHook({ t: 'capture', on: true });
    log('capture enabled');
    sendSync('start');
  }

  function teardownSession() {
    S.sessionActive = false;
    S.helperGateSince = null;
    S.preflight = null;
    pendingClear();
    queueMainSegment.clear();
    setTakeover(false);
    cmdHook({ t: 'capture', on: false });
    cmdHook({ t: 'unshadow' });
    if (S.port) { try { S.port.postMessage({ type: 'bye' }); S.port.disconnect(); } catch (e) {  } }
    S.port = null; S.engineReady = false;
    S.helperWanted = false;
    cmdHook({ t: 'arm', on: !!S.settings.enabled });
    removeHelper();
    detachVideo();
    detachAdObserver();
  }

  function failSession(message) {
    teardownSession();
    S.engineState = { phase: 'error', message, detail: null, backend: null, speed: null, duration: S.duration, captured: [], decoded: [], processed: [], fromCache: false };
    pushUIState();
  }

  function stopSession() {
    teardownSession();
    S.engineState = null;
    pushUIState();
  }

  const PENDING_MAX_BYTES = 64 * 1024 * 1024;
  function pendingPush(m) {
    const size = m.buf ? m.buf.byteLength : 0;
    if (size && S.pendingBytes + size > PENDING_MAX_BYTES) { S.pendingDropped.add(m.key); return; }
    S.pending.push(m);
    S.pendingBytes += size;
  }
  function pendingDrain() {
    if (!S.pending.length && !S.pendingDropped.size) return;
    const items = S.pending, dropped = S.pendingDropped;
    S.pending = []; S.pendingBytes = 0; S.pendingDropped = new Set();
    log('handing over', items.length, 'captured messages held while the engine started');
    for (const item of items) dispatchCapture(item);
    for (const key of dropped) dispatchCapture({ t: 'discontinuity', key });
  }
  function pendingClear() { S.pending = []; S.pendingBytes = 0; S.pendingDropped = new Set(); }
  function dispatchCapture(m) {
    if (m.t === 'seg') queueMainSegment.segment(m);
    else queueMainSegment.control({ type: m.t, key: m.key, mime: m.mime, source: 'main' });
  }

  hookListeners.add((m) => {
    if (m.t === 'pong') { S.lastPong = m; return; }
    if (m.t === 'vol') { if (S.port) sendToEngine({ type: 'vol', volume: m.volume, muted: m.muted }); return; }
    if (m.t === 'hook-error') { log('hook error', m.message); return; }
    if (m.t !== 'seg' && m.t !== 'sb-reset' && m.t !== 'sb-new' && m.t !== 'discontinuity') return;
    if (!S.settings.enabled) return;
    if (!S.port || !S.engineReady) { pendingPush(m); return; }
    dispatchCapture(m);
  });

  const queueMainSegment = makeSegmentQueue((item) => sendToEngine(item.ctrl || Object.assign(segmentMessage(item.m, item.bytes), { source: 'main' })));

  function isPlaying(v) {
    return !v.paused && !v.ended && !v.seeking && v.readyState >= 3;
  }
  function sendSync(reason) {
    const v = S.video;
    if (!v || !S.port) return;
    sendToEngine({
      type: 'sync', reason, mediaTime: v.currentTime, wall: wall(), rate: v.playbackRate || 1,
      playing: isPlaying(v) && !S.adShowing, ad: S.adShowing,
    });
    S.lastPlayhead = v.currentTime;
    S.lastSentPlaying = isPlaying(v) && !S.adShowing;
  }
  function attachVideo(video) {
    detachVideo();
    const on = (ev, fn) => { video.addEventListener(ev, fn); S.videoListeners.push([video, ev, fn]); };
    for (const ev of ['play', 'playing', 'pause', 'seeking', 'seeked', 'ratechange', 'waiting', 'stalled', 'ended', 'emptied', 'loadedmetadata']) on(ev, () => sendSync(ev));
    on('timeupdate', () => { sendSync('timeupdate'); });
    for (const ev of ['waiting', 'stalled']) on(ev, onMainStall);
    S.heartbeat = setInterval(heartbeat, 500);
  }
  function heartbeat() {
    if (S.video) {
      const playing = isPlaying(S.video) && !S.adShowing;
      if (playing !== S.lastSentPlaying) sendSync('state');
      else if (playing) sendSync('tick');
    }
    if (!S.helperWanted && S.captureNeeded && S.helperRetryAt && Date.now() >= S.helperRetryAt && !S.helper) { S.helperRetryAt = 0; S.helperFailures = []; log('helper: retrying after the earlier failures'); wantHelper(); }
    maybeStartHelper();
    updateHelperThrottle();
    watchVideoElement();
    watchVideoSource();
    pushUIState(); refreshOverlayTarget();
    if (S.panel) { const mount = findMountTarget(); if (mount) S.panel.ensureMounted(mount); }
  }
  function detachVideo() {
    for (const [el, ev, fn] of S.videoListeners) el.removeEventListener(ev, fn);
    S.videoListeners = [];
    if (S.heartbeat) { clearInterval(S.heartbeat); S.heartbeat = null; }
  }
  function watchVideoElement() {
    const v = mainVideo();
    if (!v || v === S.video) { S.pendingVideo = null; return; }
    if (v !== S.pendingVideo) { S.pendingVideo = v; S.pendingVideoTicks = 0; return; }
    if (++S.pendingVideoTicks < 2) return;
    S.pendingVideo = null;
    log('the player moved to another <video> element; following it');
    setTakeover(false);
    S.video = v;
    attachVideo(v);
    cmdHook({ t: 'shadow' });
    sendSync('element');
  }
  function watchVideoSource() {
    const v = S.video;
    if (!v || !S.port || S.adShowing) { S.durationMismatchTicks = 0; return; }
    if (mseInWorker(v)) { failSession(MSE_WORKER_MESSAGE); return; }
    const d = v.duration;
    if (!S.duration || !Number.isFinite(d) || d <= 0 || Math.abs(d - S.duration) <= 0.5) { S.durationMismatchTicks = 0; return; }
    if (++S.durationMismatchTicks < 3) return;
    if (++S.durationRestarts > MAX_DURATION_RESTARTS) { failSession('The video length keeps changing (live streams are not supported).'); return; }
    log('video duration changed', S.duration, '->', d, 'outside an ad; restarting the session');
    stopSession();
    startSession();
  }
  function attachAdObserver() {
    detachAdObserver();
    const player = document.getElementById('movie_player') || document.querySelector('.html5-video-player');
    if (!player) return;
    const update = () => {
      const ad = player.classList.contains('ad-interrupting');
      if (ad !== S.adShowing) { S.adShowing = ad; sendSync('ad'); if (ad) setTakeover(false); }
    };
    update();
    S.adObserver = new MutationObserver(update);
    S.adObserver.observe(player, { attributes: true, attributeFilter: ['class'] });
  }
  function detachAdObserver() {
    if (S.adObserver) { S.adObserver.disconnect(); S.adObserver = null; }
    S.adShowing = false;
  }
  function setTakeover(on) {
    if (on && (S.adShowing || !S.sessionActive)) on = false;
    if (S.takeover === on) return;
    S.takeover = on;
    cmdHook({ t: 'takeover', on });
  }

  const ENGINE_MIN_BUFFER_SECONDS = 8;
  const ENGINE_MAX_WAIT_MS = 25000;

  function playerSettled(v, minBuffer) {
    return globalThis.VRX.gate.playerSettled({
      readyState: v ? v.readyState : 0,
      paused: v ? v.paused : true,
      hasPlayed: !!v && (v.currentTime > 0 || (!!v.played && v.played.length > 0)),
      bufferedAhead: v ? bufferedAhead(v) : 0,
      adShowing: S.adShowing,
    }, minBuffer);
  }

  const HELPER_MIN_BUFFER_SECONDS = 12;
  const HELPER_LOW_BUFFER_SECONDS = 5;
  const HELPER_RESUME_BUFFER_SECONDS = 8;
  const HELPER_THROTTLE_MAX_MS = 30000;
  const HELPER_MAX_WAIT_MS = 45000;
  const HELPER_RESUME_AFTER_MS = 6000;
  const HELPER_RETRY_MS = 5 * 60 * 1000;

  function bufferedAhead(v) {
    try {
      for (let i = 0; i < v.buffered.length; i++) {
        if (v.buffered.start(i) <= v.currentTime && v.buffered.end(i) > v.currentTime) return v.buffered.end(i) - v.currentTime;
      }
    } catch (e) {  }
    return 0;
  }
  function wantHelper() { S.helperWanted = true; if (S.helperGateSince == null) S.helperGateSince = Date.now(); maybeStartHelper(); }
  function helperGateOpen() {
    if (!S.video) return false;
    if (S.helperGateSince != null && Date.now() - S.helperGateSince > HELPER_MAX_WAIT_MS && !S.adShowing) return true;
    return playerSettled(S.video, HELPER_MIN_BUFFER_SECONDS);
  }
  function maybeStartHelper() {
    if (!S.helperWanted || S.helper || !S.sessionActive || !S.videoId) return;
    if (!helperGateOpen()) return;
    startHelper(0);
  }
  function throttleHelper(on, reason) {
    if (S.helperThrottled === on) return;
    S.helperThrottled = on;
    if (on) S.helperThrottledAt = Date.now();
    sendToEngine({ type: 'throttle', on });
    log('helper', on ? 'paused: ' + reason : 'resumed');
  }
  function onMainStall() {
    S.lastStallAt = Date.now();
    if (S.helper) throttleHelper(true, 'the video is rebuffering');
    else if (S.helperWanted) S.helperGateSince = Date.now();
  }
  function updateHelperThrottle() {
    const v = S.video;
    if (!v) return;
    if (!S.helperThrottled) {
      const nearEnd = Number.isFinite(v.duration) && v.duration - v.currentTime <= HELPER_LOW_BUFFER_SECONDS * 2;
      if (S.helper && isPlaying(v) && !nearEnd && bufferedAhead(v) < HELPER_LOW_BUFFER_SECONDS) { S.lastStallAt = Date.now(); throttleHelper(true, 'the video buffer is running low'); }
      return;
    }
    const settled = Date.now() - S.lastStallAt > HELPER_RESUME_AFTER_MS;
    const longEnough = Date.now() - S.helperThrottledAt > HELPER_THROTTLE_MAX_MS && v.readyState >= 3 && !v.seeking;
    if ((settled && (v.paused || (v.readyState >= 3 && bufferedAhead(v) >= HELPER_RESUME_BUFFER_SECONDS))) || longEnough) throttleHelper(false);
  }

  const HELPER_STAGES = ['embed-nocookie', 'embed-iframe', 'watch-iframe', 'watch-tab'];
  function helperUrl(kind) {
    if (kind === 'embed-nocookie' || kind === 'embed-iframe') {
      const host = kind === 'embed-nocookie' ? 'www.youtube-nocookie.com' : 'www.youtube.com';
      const url = new URL(`https://${host}/embed/${encodeURIComponent(S.videoId)}`);
      url.search = new URLSearchParams({ autoplay: '1', mute: '1', controls: '0', origin: location.origin }).toString();
      url.hash = 'vrx-helper';
      return url.toString();
    }
    const url = new URL('https://www.youtube.com/watch');
    url.search = new URLSearchParams({ v: S.videoId }).toString();
    url.hash = 'vrx-helper';
    return url.toString();
  }
  function startHelper(stage = 0) {
    if (S.helper || !S.sessionActive || !S.videoId) return;
    const kind = HELPER_STAGES[stage];
    if (!kind) return;
    if (kind === 'watch-tab') { startHelperTab(stage); return; }
    S.qualityPrefBefore = readQualityPref();
    const iframe = document.createElement('iframe');
    iframe.className = 'vrx-helper-embed';
    iframe.name = 'vrx-helper';
    iframe.setAttribute('aria-hidden', 'true');
    iframe.setAttribute('tabindex', '-1');
    iframe.referrerPolicy = 'strict-origin-when-cross-origin';
    iframe.sandbox = 'allow-scripts allow-same-origin';
    iframe.style.cssText = 'position:fixed;left:-10000px;top:0;width:640px;height:360px;opacity:0.01;pointer-events:none;border:0;';
    iframe.src = helperUrl(kind);
    iframe.addEventListener('load', () => log('helper', kind, 'iframe load event'));
    (document.body || document.documentElement).appendChild(iframe);
    S.helper = { kind, stage, el: iframe, tabId: null, started: Date.now(), alive: false, progress: false, lastProgress: Date.now(), dom: null };
    S.helperWatchdog = setInterval(checkHelper, 2000);
    sendToEngine({ type: 'embed-started', kind });
    log('helper', kind, 'started');
  }
  async function startHelperTab(stage) {
    if (!S.sessionActive || !S.videoId || S.helper) return;
    const kind = 'watch-tab';
    S.qualityPrefBefore = readQualityPref();
    S.helper = { kind, stage, el: null, tabId: null, started: Date.now(), alive: false, progress: false, lastProgress: Date.now(), dom: null, opening: true };
    let res = null;
    try { res = await chrome.runtime.sendMessage({ type: 'open-helper', url: helperUrl(kind) }); } catch (e) { res = { ok: false, error: String(e) }; }
    if (!S.helper || S.helper.kind !== kind) { if (res && res.ok) chrome.runtime.sendMessage({ type: 'close-helper', tabId: res.tabId }).catch(() => {}); return; }
    if (!res || !res.ok) { S.helper = null; sendToEngine({ type: 'embed-failed', reason: 'background tab could not be opened' }); return; }
    S.helper.tabId = res.tabId; S.helper.opening = false; S.helper.started = Date.now();
    S.helperWatchdog = setInterval(checkHelper, 2000);
    sendToEngine({ type: 'embed-started', kind });
    log('helper background tab started', res.tabId);
  }
  function checkHelper() {
    const h = S.helper;
    if (!h) return;
    const now = Date.now();
    if (h.opening) { if (now - h.started > 15000) failHelper('the background tab did not open'); return; }
    if (S.helperThrottled) { h.started = now; h.lastProgress = now; return; }
    if (h.ended) return;
    if (!h.alive && now - h.started > 15000) return failHelper('the helper player page never loaded');
    if (h.alive && !h.progress && now - h.started > 30000) return failHelper('the helper player did not start' + (h.dom ? ' (' + describeDom(h.dom) + ')' : ''));
    if (h.progress && now - h.lastProgress > 45000) return failHelper('the helper player stopped delivering audio');
  }
  function describeDom(d) {
    if (!d) return '';
    if (d.error) return d.error;
    return `player ${d.hasPlayer ? 'present' : 'missing'}, page "${(d.title || '').slice(0, 40)}", text "${(d.text || '').slice(0, 60)}"`;
  }
  function failHelper(reason) {
    const h = S.helper;
    if (!h) return;
    log('helper', h.kind, 'failed:', reason);
    removeHelper();
    S.helperFailures = (S.helperFailures || []).concat(`${h.kind}: ${reason}`);
    if (h.stage + 1 < HELPER_STAGES.length) { startHelper(h.stage + 1); return; }
    S.helperWanted = false; S.helperRetryAt = Date.now() + HELPER_RETRY_MS;
    sendToEngine({ type: 'embed-failed', reason: S.helperFailures.join(' · ') });
  }
  function removeHelper() {
    if (S.helperWatchdog) { clearInterval(S.helperWatchdog); S.helperWatchdog = null; }
    if (S.helperThrottled) { S.helperThrottled = false; sendToEngine({ type: 'throttle', on: false }); }
    const h = S.helper;
    S.helper = null;
    if (!h) return;
    if (h.el) h.el.remove();
    if (h.tabId != null) chrome.runtime.sendMessage({ type: 'close-helper', tabId: h.tabId }).catch(() => {});
  }
  document.addEventListener('securitypolicyviolation', (e) => {
    if (S.helper && S.helper.el && /youtube(-nocookie)?\.com/.test(e.blockedURI || '')) failHelper('the page blocked the helper iframe (' + e.violatedDirective + ')');
  });
  window.addEventListener('pagehide', () => { removeHelper(); });

  let lastHref = null, lastDetectedVideoId = null;
  async function onLocationMaybeChanged() {
    if (isMusic) cmdHook({ t: 'ping' });
    const videoId = currentVideoId();
    if (location.href === lastHref && videoId === lastDetectedVideoId) {
      if (videoId) {
        if (!S.panel) mountUI();
        else { const m = findMountTarget(); if (m) S.panel.ensureMounted(m); }
      }
      return;
    }
    lastHref = location.href;
    lastDetectedVideoId = videoId;
    if (!videoId) { if (S.sessionActive) stopSession(); if (S.panel) { S.panel.destroy(); S.panel = null; } if (S.overlay) { S.overlay.destroy(); S.overlay = null; S.overlayBar = null; } S.videoId = null; return; }
    if (videoId !== S.videoId) {
      const hadPreviousVideo = S.videoId !== null;
      if (S.sessionActive) stopSession();
      pendingClear();
      S.videoId = videoId; S.duration = null; S.engineState = null; S.durationRestarts = 0;
      if (hadPreviousVideo && S.settings.enabled) {
        saveSettings({ enabled: false });
      }
    }
    cmdHook({ t: 'arm', on: !!S.settings.enabled });
    cmdHook({ t: 'capture', on: !!S.settings.enabled });
    await mountUI();
    if (S.settings.enabled && !S.sessionActive) startSession();
  }

  async function init() {
    await loadSettings();
    repairQualityPreference();
    cmdHook({ t: 'arm', on: !!S.settings.enabled && !!currentVideoId() });
    cmdHook({ t: 'capture', on: !!S.settings.enabled && !!currentVideoId() });
    document.addEventListener('yt-navigate-start', () => { if (S.sessionActive) { log('navigation started; ending the session'); stopSession(); } }, true);
    document.addEventListener('yt-navigate-finish', () => { onLocationMaybeChanged(); }, true);
    document.addEventListener('yt-page-data-updated', () => { onLocationMaybeChanged(); }, true);
    setInterval(onLocationMaybeChanged, 1000);
    if (document.readyState === 'loading') await new Promise((r) => document.addEventListener('DOMContentLoaded', r, { once: true }));
    onLocationMaybeChanged();
  }

  init().catch((e) => log('init failed', e));
})();
