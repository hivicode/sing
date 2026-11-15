import { ByteStreamParser, buildFile } from '../media/segments.js';
import { SAMPLE_RATE } from './buffers.js';

const R = globalThis.VRX.ranges;
const GAP_TOLERANCE = 0.04;
const WINDOW_SECONDS = 20;
const MIN_WINDOW_SECONDS = 1;
const SETTLE_MS = 1500;
const DECODE_TIMEOUT_MS = 20000;
const FAILED_RETRY_MS = 30000;
const FAILED_MAX_TRIES = 3;

const QUARANTINE_MS = 1200;
const AD_LEAD_MS = 8000;

export class SegmentStore {
  constructor({ quarantineMs = QUARANTINE_MS } = {}) {
    this.streams = new Map();
    this.version = 0;
    this.lastAppendAt = 0;
    this.youngestAcceptedAt = 0;
    this.quarantineMs = quarantineMs;
    this.droppedAd = 0;
    this.droppedAdRetro = 0;
    this.droppedForeign = 0;
  }

  _stream(key, source, mime) {
    let s = this.streams.get(key);
    if (!s) {
      s = { key, source, mime, parser: new ByteStreamParser(), init: null, initBytes: null, epoch: 0, segments: [], lastAppendAt: 0, firstSeenAt: Date.now() };
      this.streams.set(key, s);
    }
    return s;
  }

  _usable(seg, now) { return now - seg.acceptedAt >= this.quarantineMs; }

  ingest({ key, source, mime, bytes, tsOffset = 0, ad = false, expectedDuration = null, msDuration = null }) {
    const known = !!expectedDuration && Number.isFinite(msDuration) && msDuration > 0;
    if (known && Math.abs(msDuration - expectedDuration) > Math.max(10, expectedDuration * 0.1)) { this.droppedForeign++; return 0; }
    if (ad) {
      this.droppedAd++;
      const s = this.streams.get(key);
      if (s) s.parser.reset();
      return 0;
    }
    const s = this._stream(key, source, mime);
    let units;
    try { units = s.parser.push(bytes); } catch (e) { console.warn('[Sing] parser error, resetting stream', key, e); s.parser.reset(); return 0; }
    let accepted = 0;
    const now = Date.now();
    for (const u of units) {
      if (u.kind === 'init') { s.init = u.info; s.initBytes = u.bytes; s.initKey = hashBytes(u.bytes); s.epoch++; continue; }
      if (u.kind !== 'media' || !s.initBytes) continue;
      const start = u.info.start + tsOffset, end = u.info.end + tsOffset;
      if (!(end > start) || start < -0.5) continue;
      const seg = { start, end, bytes: u.bytes, epoch: s.epoch, initKey: s.initKey, stream: s, acceptedAt: now };
      const list = s.segments;
      let lo = 0, hi = list.length;
      while (lo < hi) { const mid = (lo + hi) >> 1; if (list[mid].start < start) lo = mid + 1; else hi = mid; }
      if ((list[lo] && Math.abs(list[lo].start - start) < 0.001) || (list[lo - 1] && Math.abs(list[lo - 1].start - start) < 0.001)) continue;
      list.splice(lo, 0, seg);
      accepted++;
    }
    if (accepted) { this.version++; this.lastAppendAt = s.lastAppendAt = now; this.youngestAcceptedAt = now; }
    return accepted;
  }

  quarantinedUntil() { return this.youngestAcceptedAt + this.quarantineMs; }

  reset(key) { const s = this.streams.get(key); if (s) s.parser.reset(); }

  onAdStart(keyPrefix) {
    const now = Date.now();
    let dropped = 0;
    for (const s of this.streams.values()) {
      if (!s.key.startsWith(keyPrefix)) continue;
      const young = now - s.firstSeenAt < AD_LEAD_MS;
      const kept = s.segments.filter((seg) => !young && this._usable(seg, now));
      if (kept.length !== s.segments.length) { dropped += s.segments.length - kept.length; s.segments = kept; s.parser.reset(); }
    }
    if (dropped) { this.droppedAdRetro += dropped; this.version++; }
    return dropped;
  }

  coverage() {
    const now = Date.now();
    const ranges = [];
    for (const s of this.streams.values()) for (const seg of s.segments) if (this._usable(seg, now)) ranges.push([seg.start, seg.end]);
    const merged = [];
    for (const r of R.normalize(ranges)) {
      const last = merged[merged.length - 1];
      if (last && r[0] - last[1] <= GAP_TOLERANCE) last[1] = Math.max(last[1], r[1]);
      else merged.push([r[0], r[1]]);
    }
    return merged;
  }

  nextCoveredStart(t) {
    const now = Date.now();
    let best = null;
    for (const s of this.streams.values()) {
      if (!s.initBytes) continue;
      for (const seg of s.segments) { if (seg.start > t + GAP_TOLERANCE && this._usable(seg, now)) { if (best === null || seg.start < best) best = seg.start; break; } }
    }
    return best;
  }

  runAt(t) {
    const now = Date.now();
    const groups = new Map();
    for (const s of this.streams.values()) {
      if (!s.initBytes) continue;
      for (const seg of s.segments) {
        if (!this._usable(seg, now)) continue;
        let g = groups.get(seg.initKey);
        if (!g) { g = { initBytes: null, init: null, segments: [], lastAppendAt: 0 }; groups.set(seg.initKey, g); }
        if (seg.initKey === s.initKey) { g.initBytes = s.initBytes; g.init = s.init; }
        g.segments.push(seg);
        if (s.lastAppendAt > g.lastAppendAt) g.lastAppendAt = s.lastAppendAt;
      }
    }
    let best = null;
    for (const g of groups.values()) {
      if (!g.initBytes) continue;
      g.segments.sort((a, b) => a.start - b.start);
      const list = [];
      for (const seg of g.segments) {
        const last = list[list.length - 1];
        if (last && seg.start - last.start < 0.001) { if (seg.end > last.end) list[list.length - 1] = seg; continue; }
        if (last && seg.end <= last.end) continue;
        list.push(seg);
      }
      let idx = -1;
      for (let i = 0; i < list.length; i++) {
        const seg = list[i];
        if (seg.start <= t + GAP_TOLERANCE && seg.end > t) { idx = i; break; }
        if (seg.start > t + GAP_TOLERANCE) break;
      }
      if (idx < 0) continue;
      let a = idx, b = idx;
      while (a > 0 && list[a].start - list[a - 1].end <= GAP_TOLERANCE) a--;
      while (b + 1 < list.length && list[b + 1].start - list[b].end <= GAP_TOLERANCE) b++;
      const run = { initBytes: g.initBytes, init: g.init, list, first: a, last: b, index: idx, settled: now - list[b].stream.lastAppendAt > SETTLE_MS };
      if (!best || list[b].end > best.list[best.last].end) best = run;
    }
    return best;
  }
}

function hashBytes(u8) {
  let h = 0x811c9dc5;
  for (let i = 0; i < u8.length; i++) { h ^= u8[i]; h = Math.imul(h, 0x01000193) >>> 0; }
  return u8.length + ':' + h.toString(16);
}

export class IncrementalDecoder {
  constructor(store, buffers, onProgress, { windowSeconds = WINDOW_SECONDS, minWindowSeconds = MIN_WINDOW_SECONDS, failedRetryMs = FAILED_RETRY_MS } = {}) {
    this.store = store;
    this.buffers = buffers;
    this.onProgress = onProgress;
    this.windowSeconds = windowSeconds;
    this.minWindowSeconds = minWindowSeconds;
    this.failedRetryMs = failedRetryMs;
    this.decodedSamples = [];
    this.failed = [];
    this.running = false;
    this.errorCount = 0;
    this.captureComplete = false;
    this.error = null;
    this.ctx = null;
    this.decodedSecondsTotal = 0;
    this.lastVersion = -1;
    this.settleTimer = null;
  }

  get totalSamples() { return this.buffers.totalSamples; }
  decodedRanges() { return this.decodedSamples.map(([a, b]) => [a / SAMPLE_RATE, b / SAMPLE_RATE]); }
  isComplete() { return this.decodedSamples.length === 1 && this.decodedSamples[0][0] === 0 && this.decodedSamples[0][1] >= this.totalSamples; }
  get failedRanges() { const now = Date.now(); return this.failed.filter((f) => !this._retryDue(f, now)).map((f) => [f.a, f.b]); }
  failedRangesSeconds() { return this.failedRanges.map(([a, b]) => [a / SAMPLE_RATE, b / SAMPLE_RATE]); }
  _attempted() { return R.normalize(this.decodedSamples.concat(this.failedRanges)); }
  _retryDue(f, now) { return f.tries < FAILED_MAX_TRIES && now - f.at >= this.failedRetryMs; }
  _recordFailure(a, b) {
    const hit = this.failed.find((f) => f.a < b && a < f.b);
    if (hit) { hit.a = Math.min(hit.a, a); hit.b = Math.max(hit.b, b); hit.tries++; hit.at = Date.now(); }
    else this.failed.push({ a, b, tries: 1, at: Date.now() });
  }
  _nextRetryAt() {
    let t = null;
    for (const f of this.failed) if (f.tries < FAILED_MAX_TRIES) { const due = f.at + this.failedRetryMs; if (t === null || due < t) t = due; }
    return t;
  }

  pump() {
    if (this.running) { this.rerun = true; return; }
    this.running = true;
    this.error = null;
    this._loop().then(() => { this.errorCount = 0; }, (e) => {
      this.error = e; this.errorCount++;
      console.error('[Sing] decoder failed', e);
      this._scheduleSettle(Math.min(30000, 1000 * 2 ** Math.min(this.errorCount, 5)));
    }).finally(() => {
      this.running = false;
      if (this.rerun) { this.rerun = false; this.pump(); }
      else { const due = this._nextRetryAt(); if (due !== null) this._scheduleSettle(Math.max(200, due - Date.now())); }
    });
  }

  _scheduleSettle(delay = SETTLE_MS + 200) {
    const at = Date.now() + delay;
    if (this.settleTimer && this.settleAt <= at) return;
    if (this.settleTimer) clearTimeout(this.settleTimer);
    this.settleAt = at;
    this.settleTimer = setTimeout(() => { this.settleTimer = null; this.pump(); }, delay);
    if (this.settleTimer && typeof this.settleTimer.unref === 'function') this.settleTimer.unref();
  }

  _quarantinePending() { return Date.now() < this.store.quarantinedUntil(); }

  async _loop() {
    let from = 0;
    let unsettled = false;
    for (;;) {
      const gap = R.firstGap(this._attempted(), from, this.totalSamples);
      if (gap === null) {
        if (from === 0 && !this.captureComplete) {
          this.captureComplete = true;
          if (this.failedRanges.length === 0) this.store.streams.clear();
          this.onProgress({ complete: true, failed: this.failedRanges.length > 0 });
        }
        if (unsettled || this._quarantinePending()) this._scheduleSettle();
        return;
      }
      const gapSec = gap / SAMPLE_RATE;
      const run = this.store.runAt(gapSec);
      if (!run) {
        if (this.finishing && this.totalSamples - gap < SAMPLE_RATE * 1.5) { this._silence(gap, this.totalSamples); continue; }
        const next = this.store.nextCoveredStart(gapSec);
        if (next === null) { if (unsettled || this._quarantinePending()) this._scheduleSettle(); return; }
        from = Math.max(gap + 1, Math.round(next * SAMPLE_RATE));
        continue;
      }
      const { list, first, last, index } = run;
      let j = index;
      while (j + 1 <= last && list[j + 1].end - list[index].start <= this.windowSeconds) j++;
      const available = list[j].end - Math.max(gapSec, list[index].start);
      const reachesEnd = list[last].end >= this.totalSamples / SAMPLE_RATE - 0.05;
      const hasTrailingMargin = j < last;
      const ready = reachesEnd || run.settled || this.finishing || (hasTrailingMargin && available >= this.minWindowSeconds);
      if (!ready) {
        unsettled = true;
        from = Math.max(gap + 1, Math.round(list[last].end * SAMPLE_RATE));
        continue;
      }
      const mStart = index > first ? index - 1 : index;
      const mEnd = j < last ? j + 1 : j;
      let ok = await this._decodeWindow(run, list, mStart, index, j, mEnd, gap);
      if (!ok) {
        const tries = [[mStart, index < last ? index + 1 : index], [index, index < last ? index + 1 : index], [mStart, index], [index, index]];
        const seen = new Set();
        for (const [a, b] of tries) {
          const key = a + ':' + b;
          if (seen.has(key) || (a === mStart && b === mEnd && j === index)) continue;
          seen.add(key);
          ok = await this._decodeWindow(run, list, a, index, index, b, gap);
          if (ok) break;
        }
      }
      if (!ok) {
        const b = Math.min(this.totalSamples, Math.max(gap + 1, Math.round(list[index].end * SAMPLE_RATE)));
        this._recordFailure(gap, b);
        this.onProgress({ decoded: this.decodedRanges(), failed: this.failedRangesSeconds() });
      }
      if (R.firstGap(this._attempted(), gap, this.totalSamples) === gap) this._recordFailure(gap, Math.min(this.totalSamples, gap + Math.round(SAMPLE_RATE * 0.05)));
      from = 0;
      await new Promise((r) => setTimeout(r, 15));
    }
  }

  _silence(startSample, endSample) {
    this.decodedSamples = R.add(this.decodedSamples, startSample, endSample);
    this._pruneFailed();
    this.buffers.syncMixReady(this.decodedSamples, startSample, endSample);
    this.onProgress({ decoded: this.decodedRanges() });
  }

  async _decodeWindow(run, list, mStart, wStart, wEnd, mEnd, gapSample) {
    const segs = list.slice(mStart, mEnd + 1);
    const file = buildFile(run.initBytes, segs.map((s) => s.bytes), run.init.container);
    if (!this.ctx) this.ctx = new OfflineAudioContext(2, 1, SAMPLE_RATE);
    const ab = file.buffer.slice(file.byteOffset, file.byteOffset + file.byteLength);
    let audio;
    const ctx = this.ctx;
    let timer = null;
    try {
      audio = await Promise.race([
        ctx.decodeAudioData(ab),
        new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('decodeAudioData timed out')), DECODE_TIMEOUT_MS); }),
      ]);
    } catch (e) {
      if (String(e && e.message).includes('timed out') && this.ctx === ctx) this.ctx = null;
      console.debug('[Sing] decodeAudioData rejected a window', segs[0].start.toFixed(2), '-', segs[segs.length - 1].end.toFixed(2), run.init.container, run.init.codec, segs.length, 'segments', String(e && e.message || e));
      return false;
    } finally { if (timer) clearTimeout(timer); }
    const firstStart = segs[0].start;
    const expected = Math.round((segs[segs.length - 1].end - firstStart) * SAMPLE_RATE);
    const actual = audio.length;
    let decodedStart = firstStart;
    const shortfall = expected - actual;
    if (firstStart > 0.01 && shortfall > 0 && shortfall < SAMPLE_RATE * 0.25) decodedStart += shortfall / SAMPLE_RATE;
    const L = audio.getChannelData(0);
    const Rch = audio.numberOfChannels > 1 ? audio.getChannelData(1) : L;
    const decodedStartSample = Math.round(decodedStart * SAMPLE_RATE);
    const keepStart = Math.max(gapSample, decodedStartSample);
    const keepEnd = Math.min(this.totalSamples, Math.round(list[wEnd].end * SAMPLE_RATE), decodedStartSample + actual);
    if (keepStart > gapSample) {
      this._silence(gapSample, Math.min(keepStart, this.totalSamples));
    }
    if (keepEnd <= keepStart) {
      const to = Math.min(this.totalSamples, Math.max(keepStart + 1, Math.round(list[wEnd].end * SAMPLE_RATE)));
      if (to > keepStart) this._silence(keepStart, to);
      return true;
    }
    const n = keepEnd - keepStart;
    this.buffers.writeMixture(keepStart, L.subarray(keepStart - decodedStartSample, keepStart - decodedStartSample + n), Rch.subarray(keepStart - decodedStartSample, keepStart - decodedStartSample + n));
    this.decodedSamples = R.add(this.decodedSamples, keepStart, keepEnd);
    this._pruneFailed();
    this.buffers.syncMixReady(this.decodedSamples, keepStart, keepEnd);
    this.decodedSecondsTotal += n / SAMPLE_RATE;
    this.onProgress({ decoded: this.decodedRanges() });
    return true;
  }

  exhaustedFailedSeconds() {
    let t = 0;
    for (const f of this.failed) if (f.tries >= FAILED_MAX_TRIES) t += (f.b - f.a) / SAMPLE_RATE;
    return t;
  }

  _pruneFailed() {
    if (this.failed.length) this.failed = this.failed.filter((f) => !R.covers(this.decodedSamples, f.a, f.b));
  }

  finish() {
    this.finishing = true;
    if (this.failed.length) { this.failed = []; this.captureComplete = false; }
    this.pump();
  }
}
