(() => {
  const DEFAULT_SETTINGS = {
    enabled: false,
    vocalLevel: 0,
    semitones: 0,
    modelId: 'inst_hq_5',
    quality: 'balanced'
  };
  const SEMITONE_LIMIT = 7;
  const MINUS = '−';

  const toggle = document.getElementById('toggle');
  const pill = document.getElementById('pill');
  const strip = document.getElementById('strip');
  const playhead = document.getElementById('playhead');
  const progressMsg = document.getElementById('progressMsg');
  const vocalSlider = document.getElementById('vocalSlider');
  const vocalVal = document.getElementById('vocalVal');
  const stepDown = document.getElementById('stepDown');
  const stepUp = document.getElementById('stepUp');
  const transposeVal = document.getElementById('transposeVal');
  const resetTranspose = document.getElementById('resetTranspose');
  const modelSelect = document.getElementById('modelSelect');
  const qualitySelect = document.getElementById('qualitySelect');
  const clearCache = document.getElementById('clearCache');
  const meta = document.getElementById('meta');

  let current = { ...DEFAULT_SETTINGS };

  function isNum(v) {
    return typeof v === 'number' && isFinite(v);
  }

  function clamp(v, lo, hi) {
    return v < lo ? lo : v > hi ? hi : v;
  }

  function createRangeLayer(parent, className) {
    const slots = [];
    function place(index, start, end, duration) {
      let slot = slots[index];
      if (!slot) {
        const node = document.createElement('div');
        node.className = className;
        parent.appendChild(node);
        slot = { node, left: '', width: '', shown: true };
        slots[index] = slot;
      }
      const left = ((start / duration) * 100).toFixed(2) + '%';
      const width = (((end - start) / duration) * 100).toFixed(2) + '%';
      if (slot.left !== left) { slot.node.style.left = left; slot.left = left; }
      if (slot.width !== width) { slot.node.style.width = width; slot.width = width; }
      if (!slot.shown) { slot.node.style.display = ''; slot.shown = true; }
      return index + 1;
    }
    return {
      update(ranges, duration) {
        let used = 0;
        if (Array.isArray(ranges) && isNum(duration) && duration > 0) {
          const eps = duration * 0.001;
          let open = false, curStart = 0, curEnd = 0;
          for (let i = 0; i < ranges.length; i++) {
            const r = ranges[i];
            if (!r || !isNum(r[0]) || !isNum(r[1])) continue;
            const s = clamp(r[0], 0, duration);
            const e = clamp(r[1], 0, duration);
            if (e <= s) continue;
            if (open && s <= curEnd + eps) {
              if (e > curEnd) curEnd = e;
              continue;
            }
            if (open) used = place(used, curStart, curEnd, duration);
            curStart = s; curEnd = e; open = true;
          }
          if (open) used = place(used, curStart, curEnd, duration);
        }
        for (let i = used; i < slots.length; i++) {
          if (slots[i].shown) {
            slots[i].node.style.display = 'none';
            slots[i].shown = false;
          }
        }
      }
    };
  }

  const capturedLayer = createRangeLayer(strip, 'range captured');
  const decodedLayer = createRangeLayer(strip, 'range decoded');
  const processedLayer = createRangeLayer(strip, 'range processed');

  function renderSettings(s) {
    current = { ...DEFAULT_SETTINGS, ...(s || {}) };
    toggle.setAttribute('aria-checked', current.enabled ? 'true' : 'false');

    const pct = clamp(Math.round((current.vocalLevel ?? 0) * 100), 0, 100);
    vocalSlider.value = String(pct);
    vocalVal.textContent = pct + '%';

    const n = clamp(Math.round(current.semitones ?? 0), -SEMITONE_LIMIT, SEMITONE_LIMIT);
    transposeVal.textContent = n > 0 ? '+' + n : n < 0 ? MINUS + (-n) : '0';
    stepDown.disabled = n <= -SEMITONE_LIMIT;
    stepUp.disabled = n >= SEMITONE_LIMIT;
    resetTranspose.hidden = n === 0;

    if (current.modelId) modelSelect.value = current.modelId;
    if (current.quality) qualitySelect.value = current.quality;

    if (!current.enabled) {
      pill.textContent = 'Off';
      pill.setAttribute('data-phase', 'off');
      progressMsg.textContent = 'Off';
      meta.textContent = '';
      capturedLayer.update([], 0);
      decodedLayer.update([], 0);
      processedLayer.update([], 0);
      playhead.style.display = 'none';
    } else if (pill.getAttribute('data-phase') === 'off') {
      pill.textContent = 'Starting';
      pill.setAttribute('data-phase', 'starting');
      progressMsg.textContent = 'Starting…';
    }
  }

  function saveSettings(patch) {
    current = { ...current, ...patch };
    renderSettings(current);
    chrome.storage.local.set({ settings: current }).catch(() => {});
  }

  toggle.addEventListener('click', () => {
    saveSettings({ enabled: !current.enabled });
  });

  vocalSlider.addEventListener('input', () => {
    const pct = clamp(Number(vocalSlider.value) || 0, 0, 100);
    vocalVal.textContent = pct + '%';
    saveSettings({ vocalLevel: pct / 100 });
  });

  function stepSemitones(delta) {
    const next = clamp((current.semitones || 0) + delta, -SEMITONE_LIMIT, SEMITONE_LIMIT);
    if (next === current.semitones) return;
    saveSettings({ semitones: next });
  }

  stepDown.addEventListener('click', () => stepSemitones(-1));
  stepUp.addEventListener('click', () => stepSemitones(1));
  resetTranspose.addEventListener('click', () => saveSettings({ semitones: 0 }));

  modelSelect.addEventListener('change', () => {
    saveSettings({ modelId: modelSelect.value });
  });

  qualitySelect.addEventListener('change', () => {
    saveSettings({ quality: qualitySelect.value });
  });

  clearCache.addEventListener('click', () => {
    const orig = clearCache.textContent;
    clearCache.textContent = 'Cleared!';
    chrome.runtime.sendMessage({ type: 'popup-clear-cache' }).catch(() => {});
    setTimeout(() => { clearCache.textContent = orig; }, 1200);
  });

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && changes.settings) {
      renderSettings(changes.settings.newValue);
    }
  });

  async function pollEngineStatus() {
    if (!current.enabled) return;
    try {
      const res = await chrome.runtime.sendMessage({ type: 'popup-get-status' });
      if (res && res.ok && res.state) {
        const st = res.state;
        const phase = st.phase || 'starting';
        const duration = st.duration || 0;
        pill.setAttribute('data-phase', phase);
        if (phase === 'processing' && st.processedPct != null) {
          pill.textContent = `Processing ${st.processedPct}%`;
        } else if (phase === 'ready') {
          pill.textContent = st.fromCache ? 'From cache' : 'Ready';
        } else if (phase === 'capturing' || phase === 'decoding') {
          pill.textContent = `Fetching ${st.capturedPct ?? 0}%`;
        } else if (phase === 'error') {
          pill.textContent = 'Error';
        } else {
          pill.textContent = 'Starting';
        }

        progressMsg.textContent = st.message || pill.textContent;
        progressMsg.title = st.detail ? `${st.message || ''}\n${st.detail}` : (st.message || '');

        capturedLayer.update(st.captured, duration);
        decodedLayer.update(st.decoded, duration);
        processedLayer.update(st.processed, duration);
        strip.setAttribute('aria-valuenow', String(st.processedPct ?? 0));

        if (isNum(st.playhead) && isNum(duration) && duration > 0) {
          playhead.style.left = ((clamp(st.playhead, 0, duration) / duration) * 100).toFixed(2) + '%';
          playhead.style.display = 'block';
        } else {
          playhead.style.display = 'none';
        }

        let info = st.backend ? String(st.backend) : '';
        if (typeof st.speed === 'number' && st.speed > 0) {
          const sp = st.speed >= 10 ? Math.round(st.speed) : st.speed.toFixed(1);
          info += (info ? ' · ' : '') + sp + '×';
        }
        meta.textContent = info;
      }
    } catch (_) {}
  }

  chrome.storage.local.get('settings').then(({ settings }) => {
    renderSettings(settings);
    pollEngineStatus();
    setInterval(pollEngineStatus, 400);
  }).catch(() => {});
})();
