(() => {
  if (window.__vrxHookInstalled) return;
  window.__vrxHookInstalled = true;

  const isOurEmbed = /(^|[#&])vrx-helper(=|&|$)/.test(location.hash) || window.name === 'vrx-helper';
  const RETAIN_IDLE_BYTES = 2 * 1024 * 1024;
  const RETAIN_IDLE_APPENDS = 16;
  const RETAIN_ARMED_BYTES = 12 * 1024 * 1024;
  const RETAIN_ARMED_APPENDS = 120;
  const HEAD_MAX_BYTES = 1024 * 1024;
  const HEAD_MAX_APPENDS = 4;

  let captureEnabled = isOurEmbed;
  let armed = isOurEmbed;
  const post = (msg, transfer) => {
    try { window.postMessage(Object.assign({ __vrx: true }, msg), location.origin, transfer || []); } catch (e) {  }
  };
  const findPlayer = () => document.getElementById('movie_player') || document.querySelector('.html5-video-player') || (document.querySelector('ytmusic-player') && document.querySelector('ytmusic-player').playerApi);
  const adPlaying = () => {
    const p = document.getElementById('movie_player') || document.querySelector('.html5-video-player');
    return !!(p && p.classList && p.classList.contains('ad-interrupting'));
  };

  let msCounter = 0;
  const msInfo = new WeakMap();
  const sbInfo = new WeakMap();
  const liveBuffers = [];

  function toBytes(data) {
    if (data instanceof ArrayBuffer) return new Uint8Array(data.slice(0));
    if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength));
    return null;
  }

  function startsWithInit(bytes) {
    if (bytes.length < 8) return false;
    if (bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3) return true;
    const t = String.fromCharCode(bytes[4], bytes[5], bytes[6], bytes[7]);
    return t === 'ftyp' || t === 'moov';
  }

  function sameInit(info, view) {
    const prev = info.head.length && startsWithInit(info.head[0].bytes) ? info.head[0].bytes : null;
    if (!prev) return false;
    const n = Math.min(256, prev.length, view.length);
    if (n < 8) return false;
    for (let k = 0; k < n; k++) if (prev[k] !== view[k]) return false;
    return true;
  }

  function msDurationNow(info) {
    try { return info.ms.duration; } catch (e) { return NaN; }
  }

  function sendSegment(info, entry, retained) {
    const bytes = entry.bytes;
    let tsOffset = 0;
    try { tsOffset = info.sb.timestampOffset || 0; } catch (e) {  }
    const buf = info.head.some((h) => h.bytes === bytes) ? bytes.slice().buffer : bytes.buffer;
    post({ t: 'seg', key: info.key, mime: info.mime, tsOffset, msDuration: entry.msDuration, ad: !!entry.ad, retained: !!retained, buf }, [buf]);
    info.sent = true;
  }

  function retainBudget() { return armed ? [RETAIN_ARMED_APPENDS, RETAIN_ARMED_BYTES] : [RETAIN_IDLE_APPENDS, RETAIN_IDLE_BYTES]; }

  function retainReset(info) {
    if (info.retained.length ? info.retained[info.retained.length - 1] === null : !info.sent) return;
    if (info.retained.length >= retainBudget()[0]) { info.dropped = true; return; }
    info.retained.push(null);
  }

  function trimRetained(info) {
    const [maxAppends, maxBytes] = retainBudget();
    while (info.retained.length > maxAppends || info.retainedBytes > maxBytes) {
      const dropped = info.retained.pop();
      if (dropped === undefined) break;
      if (dropped) info.retainedBytes -= dropped.bytes.byteLength;
      info.dropped = true;
    }
  }

  function sendHead(info, force) {
    if (!info.head.length || (!force && !info.sent)) return;
    const firstRetained = info.retained.find((r) => r !== null);
    const nextIndex = firstRetained ? firstRetained.i : info.appends;
    let last = -1;
    for (const h of info.head) { if (h.i >= nextIndex) break; sendSegment(info, h, true); last = h.i; }
    if (last >= 0 && last + 1 !== nextIndex) post({ t: 'discontinuity', key: info.key });
  }

  function msOpen(info) {
    try { return info.ms.readyState !== 'closed'; } catch (e) { return false; }
  }

  function flushRetained(info) {
    const items = info.retained, dropped = info.dropped;
    info.retained = []; info.retainedBytes = 0; info.dropped = false;
    if (!msOpen(info)) return;
    for (const item of items) {
      if (item === null) post({ t: 'sb-reset', key: info.key, mime: info.mime });
      else sendSegment(info, item, true);
    }
    if (dropped) post({ t: 'discontinuity', key: info.key });
  }

  const origAddSB = MediaSource.prototype.addSourceBuffer;
  MediaSource.prototype.addSourceBuffer = function (mime) {
    const sb = origAddSB.call(this, mime);
    try {
      let mi = msInfo.get(this);
      if (!mi) { mi = { id: ++msCounter, sbCount: 0 }; msInfo.set(this, mi); }
      const info = {
        key: `${mi.id}:${mi.sbCount++}`, mime: String(mime), ms: this, sb, isAudio: /audio/i.test(String(mime)),
        appends: 0, head: [], headBytes: 0, retained: [], retainedBytes: 0, dropped: false, sent: false,
      };
      sbInfo.set(sb, info);
      liveBuffers.push(new WeakRef(sb));
      if (liveBuffers.length > 64) liveBuffers.splice(0, liveBuffers.length - 64);
      if (info.isAudio && captureEnabled) post({ t: 'sb-new', key: info.key, mime: info.mime });
    } catch (e) {  }
    return sb;
  };

  const origAppend = SourceBuffer.prototype.appendBuffer;
  SourceBuffer.prototype.appendBuffer = function (data) {
    const result = origAppend.call(this, data);
    try {
      const info = sbInfo.get(this);
      if (info && info.isAudio) {
        const i = info.appends++;
        const view = data instanceof ArrayBuffer ? new Uint8Array(data) : ArrayBuffer.isView(data) ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength) : null;
        if (view && startsWithInit(view) && (info.head.length || info.retained.length || info.sent) && !sameInit(info, view)) {
          info.head = []; info.headBytes = 0;
          info.retained = []; info.retainedBytes = 0; info.dropped = false;
          info.sent = false;
          if (captureEnabled) post({ t: 'sb-reset', key: info.key, mime: info.mime });
        }
        const [maxAppends, maxBytes] = retainBudget();
        const wantHead = info.head.length < HEAD_MAX_APPENDS && info.headBytes < HEAD_MAX_BYTES;
        const canRetain = !captureEnabled && info.retained.length < maxAppends && info.retainedBytes < maxBytes;
        if (!captureEnabled && !canRetain) info.dropped = true;
        const bytes = captureEnabled || canRetain || wantHead ? toBytes(data) : null;
        if (bytes) {
          const entry = { i, bytes, ad: adPlaying(), msDuration: msDurationNow(info) };
          if (wantHead) { info.head.push(entry); info.headBytes += bytes.byteLength; }
          if (captureEnabled) {
            if (info.retained.length || info.dropped) flushRetained(info);
            sendSegment(info, entry, false);
          } else if (canRetain) { info.retained.push(entry); info.retainedBytes += bytes.byteLength; }
        }
      }
    } catch (e) {  }
    return result;
  };

  const resetHook = (name) => {
    const orig = SourceBuffer.prototype[name];
    if (typeof orig !== 'function') return;
    SourceBuffer.prototype[name] = function (...args) {
      const result = orig.apply(this, args);
      try {
        const info = sbInfo.get(this);
        if (info) {
          if (name === 'changeType') { info.mime = String(args[0]); info.isAudio = /audio/i.test(info.mime); info.head = []; info.headBytes = 0; }
          if (!info.isAudio) { info.retained = []; info.retainedBytes = 0; info.dropped = false; }
          else if (captureEnabled) {
            if (info.retained.length || info.dropped) flushRetained(info);
            post({ t: 'sb-reset', key: info.key, mime: info.mime });
          } else retainReset(info);
        }
      } catch (e) {  }
      return result;
    };
  };
  resetHook('abort');
  resetHook('changeType');

  function setCapture(on) {
    if (on === captureEnabled) return;
    captureEnabled = on;
    if (!on) return;
    for (const ref of liveBuffers) {
      const sb = ref.deref();
      const info = sb && sbInfo.get(sb);
      if (!info || !info.isAudio || !msOpen(info)) continue;
      post({ t: 'sb-new', key: info.key, mime: info.mime });
      sendHead(info, false);
      flushRetained(info);
    }
  }

  function resendHeads() {
    for (const ref of liveBuffers) {
      const sb = ref.deref();
      const info = sb && sbInfo.get(sb);
      if (!info || !info.isAudio || !msOpen(info)) continue;
      post({ t: 'sb-new', key: info.key, mime: info.mime });
      sendHead(info, true);
    }
  }

  const volDesc = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'volume');
  const mutedDesc = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'muted');
  let takeover = false;
  let helperThrottled = false;
  let applyingVolume = false;
  let shadowed = null;

  function reportVolume() {
    if (shadowed) post({ t: 'vol', volume: shadowed.volume, muted: shadowed.muted });
  }
  function mainVideo() {
    return document.querySelector('#movie_player video.html5-main-video') || document.querySelector('#movie_player video') || document.querySelector('video.html5-main-video') || document.querySelector('video');
  }
  function installShadow(video) {
    if (!video || (shadowed && shadowed.video === video)) return;
    if (shadowed) removeShadow();
    shadowed = { video, volume: volDesc.get.call(video), muted: mutedDesc.get.call(video) };
    Object.defineProperty(video, 'volume', {
      configurable: true,
      get() { return shadowed && shadowed.video === video ? shadowed.volume : volDesc.get.call(video); },
      set(v) {
        if (shadowed && shadowed.video === video) {
          shadowed.volume = Math.min(1, Math.max(0, Number(v)));
          if (!takeover) { try { applyingVolume = true; volDesc.set.call(video, shadowed.volume); } finally { applyingVolume = false; } }
          reportVolume();
        } else volDesc.set.call(video, v);
      },
    });
    Object.defineProperty(video, 'muted', {
      configurable: true,
      get() { return shadowed && shadowed.video === video ? shadowed.muted : mutedDesc.get.call(video); },
      set(v) {
        if (shadowed && shadowed.video === video) {
          shadowed.muted = !!v;
          if (!takeover) { try { applyingVolume = true; mutedDesc.set.call(video, shadowed.muted); } finally { applyingVolume = false; } }
          reportVolume();
        } else mutedDesc.set.call(video, v);
      },
    });
    reportVolume();
  }
  function removeShadow() {
    if (!shadowed) return;
    const { video, volume, muted } = shadowed;
    try { delete video.volume; delete video.muted; } catch (e) {  }
    try { volDesc.set.call(video, volume); mutedDesc.set.call(video, muted); } catch (e) {  }
    shadowed = null;
  }
  function setTakeover(on) {
    takeover = !!on;
    if (!shadowed) return;
    const { video, volume, muted } = shadowed;
    try {
      applyingVolume = true;
      if (takeover) volDesc.set.call(video, 0);
      else { volDesc.set.call(video, volume); mutedDesc.set.call(video, muted); }
    } catch (e) {  } finally { applyingVolume = false; }
    reportVolume();
  }

  document.addEventListener('volumechange', (e) => {
    if (!shadowed || e.target !== shadowed.video || applyingVolume) return;
    if (takeover) {
      const real = volDesc.get.call(shadowed.video);
      if (real !== 0) { try { applyingVolume = true; volDesc.set.call(shadowed.video, 0); } catch (err) {  } finally { applyingVolume = false; } }
    } else {
      shadowed.volume = volDesc.get.call(shadowed.video);
      shadowed.muted = mutedDesc.get.call(shadowed.video);
    }
    reportVolume();
  }, true);

  window.addEventListener('message', (e) => {
    if (e.source !== window || !e.data || e.data.__vrxCmd !== true) return;
    const m = e.data;
    try {
      if (m.t === 'capture') setCapture(!!m.on);
      else if (m.t === 'heads') resendHeads();
      else if (m.t === 'arm') {
        armed = !!m.on;
        if (!armed) for (const ref of liveBuffers) { const sb = ref.deref(); const info = sb && sbInfo.get(sb); if (info) trimRetained(info); }
      }
      else if (m.t === 'throttle') helperThrottled = !!m.on;
      else if (m.t === 'shadow') installShadow(mainVideo());
      else if (m.t === 'unshadow') { setTakeover(false); removeShadow(); }
      else if (m.t === 'takeover') { if (m.on && !shadowed) installShadow(mainVideo()); setTakeover(!!m.on); }
      else if (m.t === 'ping') {
        const player = findPlayer();
        let videoId = null, duration = NaN;
        try { const d = player && typeof player.getVideoData === 'function' ? player.getVideoData() : null; videoId = d && d.video_id ? String(d.video_id) : null; } catch (err) {  }
        try { duration = player && typeof player.getDuration === 'function' ? Number(player.getDuration()) : NaN; } catch (err) {  }
        post({ t: 'pong', capture: captureEnabled, takeover, shadowed: !!shadowed, videoId, duration });
      }
    } catch (err) { post({ t: 'hook-error', message: String(err) }); }
  });

  if (isOurEmbed) {
    let qualitySet = false, lastErrorText = '', started = Date.now(), lastDom = 0, kicks = 0;
    const errorText = () => {
      for (const el of document.querySelectorAll('.ytp-error, #player-unavailable, .player-unavailable, .ytp-embed-error')) {
        if (el.offsetWidth === 0 && el.offsetHeight === 0) continue;
        const text = (el.textContent || '').replace(/\s+/g, ' ').replace(/Tap to unmute/gi, '').trim();
        if (!text) continue;
        return text.slice(0, 200);
      }
      return '';
    };
    const SEEK_KEEP_SECONDS = 3;
    const SEEK_MIN_GAIN_SECONDS = 2;
    const BUFFER_STILL_MS = 800;
    let finished = false, fetchedTo = 0, lastEnd = -1, endStillSince = 0, lastSeekAt = 0, lastSkipAt = 0;
    const HELPER_PREFS = [
      { key: 'yt-player-quality', helpers: (v) => typeof v === 'string' && /quality\\?":\s*\\?"?(144|tiny)\b/.test(v) },
      { key: 'yt-player-volume', helpers: (v) => typeof v === 'string' && (/muted\\?":\s*true/.test(v) || /volume\\?":\s*0(?![.\d])/.test(v)) },
    ];
    const readPrefs = () => new Map(HELPER_PREFS.map(({ key }) => { try { return [key, localStorage.getItem(key)]; } catch (e) { return [key, null]; } }));
    const prefsBefore = readPrefs();
    const restorePrefs = () => {
      for (const { key, helpers } of HELPER_PREFS) {
        const was = prefsBefore.get(key);
        let now;
        try { now = localStorage.getItem(key); } catch (e) { continue; }
        if (now === was || !helpers(now) || helpers(was)) continue;
        try { if (was === null) localStorage.removeItem(key); else localStorage.setItem(key, was); } catch (e) {  }
      }
    };
    const silenced = new WeakSet();
    const silence = (el) => {
      if (!(el instanceof HTMLMediaElement)) return;
      if (!silenced.has(el)) {
        silenced.add(el);
        const seen = { volume: volDesc.get.call(el), muted: mutedDesc.get.call(el) };
        try {
          Object.defineProperty(el, 'volume', { configurable: true, get() { return seen.volume; }, set(v) { seen.volume = Math.min(1, Math.max(0, Number(v) || 0)); } });
          Object.defineProperty(el, 'muted', { configurable: true, get() { return seen.muted; }, set(v) { seen.muted = !!v; } });
        } catch (e) {  }
      }
      try {
        if (!mutedDesc.get.call(el)) mutedDesc.set.call(el, true);
        if (volDesc.get.call(el) !== 0) volDesc.set.call(el, 0);
      } catch (e) {  }
    };
    for (const type of ['loadstart', 'play', 'playing', 'volumechange', 'seeking']) document.addEventListener(type, (e) => silence(e.target), true);
    const silenceAll = () => { for (const el of document.querySelectorAll('video, audio')) silence(el); };
    const bufferedEndAt = (video, t) => {
      try {
        for (let i = 0; i < video.buffered.length; i++) if (video.buffered.start(i) <= t + 0.5 && video.buffered.end(i) >= t) return video.buffered.end(i);
      } catch (e) {  }
      return null;
    };
    const drive = () => {
      const player = document.getElementById('movie_player');
      const video = (player && player.querySelector('video')) || document.querySelector('video');
      const inAd = adPlaying();
      if (inAd && Date.now() - lastSkipAt > 1000) {
        lastSkipAt = Date.now();
        for (const btn of document.querySelectorAll('.ytp-skip-ad-button, .ytp-ad-skip-button, .ytp-ad-skip-button-modern')) {
          if (btn.offsetWidth > 0 && btn.offsetHeight > 0) { try { btn.click(); } catch (e) {  } break; }
        }
      }
      if (finished || (helperThrottled && !inAd)) {
        if (video && !video.paused) { try { video.pause(); } catch (e) {  } }
        return;
      }
      if (player) {
        try {
          if (!qualitySet && typeof player.setPlaybackQualityRange === 'function') {
            player.setPlaybackQualityRange('tiny', 'tiny');
            qualitySet = true;
          }
        } catch (e) {  }
      }
      restorePrefs();
      const err = errorText();
      if (err && err !== lastErrorText) {
        lastErrorText = err;
        post({ t: 'embed', event: 'error', message: err });
      }
      silenceAll();
      if (video) silence(video);
      if (video) {
        if (video.paused && !video.ended && video.readyState >= 1) video.play().catch(() => {});
        if (video.paused && !video.ended && Date.now() - started > 2000 && kicks < 20) {
          kicks++;
          try { if (player && typeof player.playVideo === 'function') player.playVideo(); } catch (e) {  }
          const btn = document.querySelector('.ytp-large-play-button, .ytp-play-button');
          if (btn) { try { btn.click(); } catch (e) {  } }
        }
        const buffered = [];
        try { for (let i = 0; i < video.buffered.length; i++) buffered.push([video.buffered.start(i), video.buffered.end(i)]); } catch (e) {  }
        const ad = inAd;
        const duration = video.duration;
        const end = ad ? null : bufferedEndAt(video, video.currentTime);
        if (end !== null) {
          if (end > fetchedTo) fetchedTo = end;
          const now = Date.now();
          if (end !== lastEnd) { lastEnd = end; endStillSince = now; }
          const stillFor = now - endStillSince;
          const runway = end - video.currentTime;
          if (stillFor >= BUFFER_STILL_MS && runway >= SEEK_KEEP_SECONDS + SEEK_MIN_GAIN_SECONDS && now - lastSeekAt > 1000
              && Number.isFinite(duration) && end < duration - 0.5) {
            lastSeekAt = now;
            try { video.currentTime = end - SEEK_KEEP_SECONDS; } catch (e) {  }
          }
        }
        const complete = !ad && Number.isFinite(duration) && duration > 0 && (fetchedTo >= duration - 0.5 || video.ended);
        post({ t: 'embed', event: complete ? 'ended' : 'progress', currentTime: video.currentTime, duration, buffered, fetchedTo, rate: video.playbackRate, paused: video.paused, readyState: video.readyState, ad, networkState: video.networkState });
        if (complete) { finished = true; try { if (player && typeof player.pauseVideo === 'function') player.pauseVideo(); } catch (e) {  } }
      } else {
        if (Date.now() - started > 2000 && kicks < 20) {
          kicks++;
          try { if (player && typeof player.playVideo === 'function') player.playVideo(); } catch (e) {  }
          const btn = document.querySelector('.ytp-large-play-button, .ytp-play-button, #movie_player');
          if (btn) { try { btn.click(); } catch (e) {  } }
        }
        if (Date.now() - lastDom > 3000) {
          lastDom = Date.now();
          const body = document.body ? (document.body.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 160) : '';
          post({ t: 'embed', event: 'dom', hasPlayer: !!player, hasVideo: false, readyState: document.readyState, title: document.title, error: err, text: body, hidden: document.hidden, size: [window.innerWidth, window.innerHeight] });
        }
      }
    };
    setInterval(drive, 400);
    document.addEventListener('pause', (e) => {
      const v = e.target;
      if (v && v.tagName === 'VIDEO' && !v.ended && !finished && !helperThrottled) setTimeout(() => { if (v.paused && !v.ended && !finished && !helperThrottled) v.play().catch(() => {}); }, 200);
    }, true);
    post({ t: 'embed', event: 'alive', href: location.href, top: window === window.top, kind: location.pathname.startsWith('/embed/') ? 'embed' : 'watch' });
  }

  post({ t: 'hook-ready', embed: isOurEmbed });
})();
