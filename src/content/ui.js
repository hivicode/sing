/*
 * Sing — Apple Music Sing UI module (classic content script).
 *
 * Exposes:
 *   globalThis.VRX_UI = { createPanel, createSeekbarOverlay, formatTime }
 */
(function () {
  'use strict';

  const SVG_NS = 'http://www.w3.org/2000/svg';

  function isNum(v) {
    return typeof v === 'number' && isFinite(v);
  }

  function clamp(v, lo, hi) {
    return v < lo ? lo : v > hi ? hi : v;
  }

  function pad2(n) {
    return n < 10 ? '0' + n : String(n);
  }

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = text;
    return node;
  }

  function svg(tag, attrs) {
    const node = document.createElementNS(SVG_NS, tag);
    for (const name in attrs) node.setAttribute(name, attrs[name]);
    return node;
  }

  function call(fn, arg) {
    if (typeof fn !== 'function') return;
    try {
      fn(arg);
    } catch (err) {
      console.error('[Sing UI] callback failed:', err);
    }
  }

  function formatTime(seconds) {
    const total = isNum(seconds) && seconds > 0 ? Math.floor(seconds) : 0;
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    return h > 0 ? h + ':' + pad2(m) + ':' + pad2(s) : m + ':' + pad2(s);
  }

  function sumRanges(ranges, duration) {
    if (!Array.isArray(ranges)) return 0;
    let total = 0;
    for (let i = 0; i < ranges.length; i++) {
      const r = ranges[i];
      if (!r || !isNum(r[0]) || !isNum(r[1])) continue;
      const s = clamp(r[0], 0, duration);
      const e = clamp(r[1], 0, duration);
      if (e > s) total += e - s;
    }
    return total;
  }

  function processedPercent(state) {
    const d = state.duration;
    if (!isNum(d) || d <= 0) return null;
    return clamp(Math.round((sumRanges(state.processed, d) / d) * 100), 0, 100);
  }

  function createRangeLayer(parent, className) {
    const slots = [];

    function place(index, start, end, duration) {
      let slot = slots[index];
      if (!slot) {
        slot = { node: el('div', className), left: '', width: '', shown: true };
        parent.appendChild(slot.node);
        slots[index] = slot;
      }
      const left = ((start / duration) * 100).toFixed(3) + '%';
      const width = (((end - start) / duration) * 100).toFixed(3) + '%';
      if (slot.left !== left) {
        slot.node.style.left = left;
        slot.left = left;
      }
      if (slot.width !== width) {
        slot.node.style.width = width;
        slot.width = width;
      }
      if (!slot.shown) {
        slot.node.style.display = '';
        slot.shown = true;
      }
      return index + 1;
    }

    function update(ranges, duration) {
      let used = 0;
      if (Array.isArray(ranges) && isNum(duration) && duration > 0) {
        const eps = duration * 0.001;
        let open = false;
        let curStart = 0;
        let curEnd = 0;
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
          curStart = s;
          curEnd = e;
          open = true;
        }
        if (open) used = place(used, curStart, curEnd, duration);
      }
      for (let i = used; i < slots.length; i++) {
        const slot = slots[i];
        if (slot.shown) {
          slot.node.style.display = 'none';
          slot.shown = false;
        }
      }
    }

    return { update: update };
  }

  /* ------------------------------------------------------------------ */
  /* Apple Music Sing icon: tilted microphone with 3 4-point sparkles   */
  /* ------------------------------------------------------------------ */

  function createSingIcon() {
    const node = svg('svg', {
      class: 'vrx-sing-icon',
      viewBox: '0 0 24 24',
      width: '22',
      height: '22',
      'aria-hidden': 'true',
      focusable: 'false'
    });

    // 4-point sparkles (top-left, bottom-right large, bottom-center small)
    node.appendChild(svg('path', {
      fill: 'currentColor',
      d: 'M7 4.2 L7.75 6.45 L10 7.2 L7.75 7.95 L7 10.2 L6.25 7.95 L4 7.2 L6.25 6.45 Z'
    }));
    node.appendChild(svg('path', {
      fill: 'currentColor',
      d: 'M17.2 12.2 L18.05 14.85 L20.7 15.7 L18.05 16.55 L17.2 19.2 L16.35 16.55 L13.7 15.7 L16.35 14.85 Z'
    }));
    node.appendChild(svg('path', {
      fill: 'currentColor',
      d: 'M11.6 16.8 L12.1 18.3 L13.6 18.8 L12.1 19.3 L11.6 20.8 L11.1 19.3 L9.6 18.8 L11.1 18.3 Z'
    }));

    // Tilted microphone rotated 45 deg around center (12, 12)
    const micGroup = svg('g', {
      transform: 'rotate(45 12 12)'
    });
    // Microphone head (top dome)
    micGroup.appendChild(svg('path', {
      fill: 'currentColor',
      d: 'M9.2 6.8 a2.8 2.8 0 0 1 5.6 0 Z'
    }));
    // Microphone head (bottom collar below band gap)
    micGroup.appendChild(svg('path', {
      fill: 'currentColor',
      d: 'M9.3 8.1 h5.4 a2.7 2.2 0 0 1 -5.4 0 Z'
    }));
    // Microphone handle body (hollow outline with rounded tip)
    micGroup.appendChild(svg('rect', {
      x: '10.6',
      y: '10.1',
      width: '2.8',
      height: '7.5',
      rx: '1.1',
      fill: 'none',
      stroke: 'currentColor',
      'stroke-width': '1.6'
    }));
    // Bottom connector stub
    micGroup.appendChild(svg('path', {
      d: 'M12 17.6 v1.7',
      stroke: 'currentColor',
      'stroke-width': '1.6',
      'stroke-linecap': 'round'
    }));

    node.appendChild(micGroup);
    return node;
  }

  /* ------------------------------------------------------------------ */
  /* Apple Music Sing Button & Vertical Slider Widget                   */
  /* ------------------------------------------------------------------ */

  function createPanel(options) {
    const opts = options || {};
    const on = opts.on || {};

    const current = { enabled: false, vocalLevel: 0.1, semitones: 0, modelId: '', quality: 'balanced' };
    let destroyed = false;
    let lastMount = opts.mount || null;
    let dragging = false;

    const root = el('div', 'vrx-sing-widget vrx-disabled');
    root.setAttribute('data-phase', 'off');

    const pill = el('div', 'vrx-sing-pill');
    pill.setAttribute('role', 'slider');
    pill.setAttribute('aria-label', 'Sing Vocal Level');
    pill.setAttribute('aria-valuemin', '0');
    pill.setAttribute('aria-valuemax', '100');
    pill.setAttribute('aria-valuenow', '0');
    pill.tabIndex = 0;

    const fill = el('div', 'vrx-sing-fill');
    const iconWrap = el('div', 'vrx-sing-icon-wrap');
    iconWrap.appendChild(createSingIcon());

    pill.append(fill, iconWrap);
    root.appendChild(pill);

    // Prevent clicks/drags from bubbling to YouTube's video player (which would pause/play video)
    root.addEventListener('click', function (e) { e.stopPropagation(); });
    root.addEventListener('dblclick', function (e) { e.stopPropagation(); });
    root.addEventListener('mousedown', function (e) { e.stopPropagation(); });
    root.addEventListener('pointerdown', function (e) { e.stopPropagation(); });

    function updateFillVisual() {
      const pct = clamp(Math.round(current.vocalLevel * 100), 0, 100);
      const visualPct = current.enabled ? pct : 0;
      fill.style.width = visualPct + '%';
      pill.setAttribute('aria-valuenow', String(pct));
      root.classList.toggle('vrx-icon-on-white', current.enabled && visualPct >= 22);
    }

    function applyEnabled(enabled) {
      current.enabled = !!enabled;
      root.classList.toggle('vrx-disabled', !current.enabled);
      root.classList.toggle('vrx-enabled', current.enabled);
      pill.setAttribute('aria-checked', current.enabled ? 'true' : 'false');
      updateFillVisual();
    }

    function applyVocalLevel(level) {
      const clamped = clamp(Number(level) || 0, 0, 1);
      current.vocalLevel = clamped;
      updateFillVisual();
    }

    function setSettings(settings) {
      if (destroyed || !settings) return;
      if (typeof settings.enabled === 'boolean') applyEnabled(settings.enabled);
      if (isNum(settings.vocalLevel)) applyVocalLevel(settings.vocalLevel);
      if (isNum(settings.semitones)) current.semitones = settings.semitones;
      if (settings.modelId != null) current.modelId = String(settings.modelId);
      if (settings.quality != null) current.quality = String(settings.quality);
    }

    // Pointer interaction (horizontal slider):
    // - Hovering expands the pill horizontally via CSS (:hover), or when dragging (.vrx-dragging).
    // - Clicking when disabled turns it ON.
    // - Clicking the left mic icon when enabled turns it OFF.
    // - Dragging or clicking along the horizontal pill adjusts vocalLevel (and turns it ON if it was OFF).
    let pointerStartX = 0;
    let pointerMoved = false;
    let startedOnIcon = false;

    function levelFromClientX(clientX) {
      const rect = pill.getBoundingClientRect();
      if (rect.width <= 0) return current.vocalLevel;
      const leftPad = 6;
      const rightPad = 6;
      const usable = Math.max(1, rect.width - leftPad - rightPad);
      const rel = clamp(clientX - rect.left - leftPad, 0, usable);
      return clamp(rel / usable, 0, 1);
    }

    pill.addEventListener('pointerdown', function (e) {
      if (e.button !== 0) return;
      e.preventDefault();
      e.stopPropagation();
      pill.setPointerCapture(e.pointerId);
      dragging = true;
      pointerMoved = false;
      pointerStartX = e.clientX;
      const iconRect = iconWrap.getBoundingClientRect();
      startedOnIcon = e.clientX >= iconRect.left && e.clientX <= iconRect.right;
      root.classList.add('vrx-dragging');

      // If already expanded (on hover) and user clicks to the right of the icon on the slider track, immediately jump level
      const pillRect = pill.getBoundingClientRect();
      if (pillRect.width > 55 && !startedOnIcon) {
        pointerMoved = true;
        if (!current.enabled) {
          applyEnabled(true);
          call(on.toggle, true);
        }
        const nextLevel = levelFromClientX(e.clientX);
        applyVocalLevel(nextLevel);
        call(on.vocalLevel, current.vocalLevel);
      }
    });

    pill.addEventListener('pointermove', function (e) {
      if (!dragging) return;
      if (Math.abs(e.clientX - pointerStartX) > 4) {
        pointerMoved = true;
      }
      if (pointerMoved) {
        if (!current.enabled) {
          applyEnabled(true);
          call(on.toggle, true);
        }
        const nextLevel = levelFromClientX(e.clientX);
        applyVocalLevel(nextLevel);
        call(on.vocalLevel, current.vocalLevel);
      }
    });

    function endPointer(e) {
      if (!dragging) return;
      dragging = false;
      root.classList.remove('vrx-dragging');
      try { pill.releasePointerCapture(e.pointerId); } catch (_) {}

      if (!pointerMoved) {
        // Simple click without dragging
        if (!current.enabled) {
          applyEnabled(true);
          call(on.toggle, true);
        } else {
          // Clicking while enabled toggles Sing OFF
          applyEnabled(false);
          call(on.toggle, false);
        }
      }
    }

    pill.addEventListener('pointerup', endPointer);
    pill.addEventListener('pointercancel', endPointer);

    // Mouse wheel support on the pill to fine-tune vocal level when hovered
    pill.addEventListener('wheel', function (e) {
      e.preventDefault();
      e.stopPropagation();
      if (!current.enabled) {
        applyEnabled(true);
        call(on.toggle, true);
      }
      const delta = e.deltaY < 0 ? 0.05 : -0.05;
      applyVocalLevel(clamp(current.vocalLevel + delta, 0, 1));
      call(on.vocalLevel, current.vocalLevel);
    }, { passive: false });

    const shown = { phase: '', title: '' };

    function setState(state) {
      if (destroyed || !state) return;
      const phase = typeof state.phase === 'string' ? state.phase : 'off';
      const percent = processedPercent(state);

      if (shown.phase !== phase) {
        root.setAttribute('data-phase', phase);
        shown.phase = phase;
      }

      const pctVocal = Math.round(current.vocalLevel * 100);
      let tip = current.enabled ? 'Sing: Vocals ' + pctVocal + '%' : 'Sing: Off';
      if (current.enabled && phase === 'processing' && percent != null) {
        tip += ' · Processing ' + percent + '%';
      } else if (current.enabled && phase === 'error' && state.message) {
        tip += ' · ' + state.message;
      }
      if (shown.title !== tip) {
        pill.title = tip;
        shown.title = tip;
      }
    }

    function ensureMounted(mount) {
      if (destroyed) return false;
      const target = mount || lastMount;
      if (!target || typeof target.appendChild !== 'function') return false;
      lastMount = target;

      // On YouTube Music, look for the bottom-right lyrics control pill (the floating bar with 0.0s / sync / Romanize buttons)
      if (root.classList.contains('vrx-music')) {
        const all = document.querySelectorAll('ytmusic-player-page *');
        let bestBar = null;
        for (let i = 0; i < all.length; i++) {
          const el = all[i];
          if (el === root || root.contains(el)) continue;
          const r = el.getBoundingClientRect();
          // The floating lyrics action bar sits at the bottom-right of #side-panel (width ~120..360, height ~28..56)
          if (r.width >= 90 && r.width <= 380 && r.height >= 26 && r.height <= 56 && r.left > window.innerWidth * 0.55 && r.bottom > window.innerHeight - 160 && r.bottom < window.innerHeight - 65) {
            const cs = window.getComputedStyle(el);
            if ((cs.display === 'flex' || cs.display === 'inline-flex') && el.children.length >= 2) {
              bestBar = el;
            }
          }
        }
        if (bestBar) {
          if (root.isConnected && root.parentNode === bestBar) return true;
          bestBar.insertBefore(root, bestBar.firstChild);
          return true;
        }
      }

      if (root.isConnected && root.parentNode === target) return true;
      target.insertBefore(root, target.firstChild);
      return true;
    }

    function destroy() {
      if (destroyed) return;
      destroyed = true;
      lastMount = null;
      if (root.parentNode) root.parentNode.removeChild(root);
    }

    applyEnabled(false);
    applyVocalLevel(0);
    setSettings(opts.settings);
    ensureMounted(opts.mount);

    return {
      el: root,
      setSettings: setSettings,
      setState: setState,
      ensureMounted: ensureMounted,
      destroy: destroy
    };
  }

  /* ------------------------------------------------------------------ */
  /* Seek bar overlay (inside YouTube's .ytp-progress-bar)              */
  /* ------------------------------------------------------------------ */

  function createSeekbarOverlay(progressBar) {
    const root = el('div', 'vrx-seek-overlay');
    root.setAttribute('aria-hidden', 'true');
    const decoded = createRangeLayer(root, 'vrx-seek-range vrx-decoded');
    const processed = createRangeLayer(root, 'vrx-seek-range vrx-processed');
    let destroyed = false;

    if (progressBar && typeof progressBar.appendChild === 'function') {
      progressBar.appendChild(root);
    }

    function update(state) {
      if (destroyed || !state) return;
      decoded.update(state.decoded, state.duration);
      processed.update(state.processed, state.duration);
    }

    function destroy() {
      if (destroyed) return;
      destroyed = true;
      if (root.parentNode) root.parentNode.removeChild(root);
    }

    return { el: root, update: update, destroy: destroy };
  }

  globalThis.VRX_UI = {
    createPanel: createPanel,
    createSeekbarOverlay: createSeekbarOverlay,
    formatTime: formatTime
  };
})();
