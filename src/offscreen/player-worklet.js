import { StretchModuleFactory } from '../../vendor/signalsmith/SignalsmithStretch.mjs';

const SNAP_THRESHOLD = 0.03;
const FADE_SAMPLES = 220;
const XFADE_SAMPLES = 1024;

class VrxPlayerProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.buffers = null;
    this.timeline = { media: 0, ctx: 0, rate: 1, playing: false };
    this.params = { vocalLevel: 0, semitones: 0, gain: 1 };
    this.gainSmooth = 1;
    this.envelope = 0;
    this.stretchMix = 0;
    this.snapFrom = null;
    this.snapProgress = 0;
    this.wasm = null;
    this.wasmReady = false;
    this.srcPeak = 0; this.outPeak = 0; this.levelFrames = 0;
    this.local = null;
    this.tmpL = new Float32Array(128); this.tmpR = new Float32Array(128);
    this.tmp2L = new Float32Array(128); this.tmp2R = new Float32Array(128);
    this.port.onmessage = (e) => this.onMessage(e.data);
    StretchModuleFactory().then((wasm) => {
      this.wasm = wasm;
      wasm._main();
      wasm._presetDefault(2, sampleRate);
      this.inLat = wasm._inputLatency();
      this.outLat = wasm._outputLatency();
      this.histLen = this.inLat + this.outLat;
      const ptr = wasm._setBuffers(2, this.histLen);
      const bytes = this.histLen * 4;
      this.bufIn = [ptr, ptr + bytes];
      this.bufOut = [ptr + bytes * 2, ptr + bytes * 3];
      this.histL = new Float32Array(this.histLen); this.histR = new Float32Array(this.histLen);
      this.wasmReady = true;
      this.port.postMessage({ type: 'ready', inputLatency: this.inLat / sampleRate, outputLatency: this.outLat / sampleRate });
    }).catch((e) => this.port.postMessage({ type: 'error', message: 'stretch engine failed: ' + e }));
  }

  onMessage(m) {
    switch (m.type) {
      case 'blocks': {
        const loc = this.ensureLocal();
        if (!loc) break;
        const at = m.start * this.buffers.blockSize;
        const L = new Int16Array(m.a), R = new Int16Array(m.b);
        if (m.kind === 'inst') { loc.instL.set(L, at); loc.instR.set(R, at); loc.instReady.fill(1, m.start, m.start + m.count); }
        else { loc.mixL.set(L, at); loc.mixR.set(R, at); loc.mixReady.fill(1, m.start, m.start + m.count); }
        break;
      }
      case 'drop': {
        if (this.local) (m.kind === 'inst' ? this.local.instReady : this.local.mixReady).fill(0, m.start, m.start + m.count);
        break;
      }
      case 'buffers': {
        this.resetAudioState();
        if (!m.mixL) { this.buffers = null; break; }
        this.buffers = {
          total: m.totalSamples, blockSize: m.blockSize, numBlocks: Math.ceil(m.totalSamples / m.blockSize), inv: 1 / m.scale,
          mixL: new Int16Array(m.mixL), mixR: new Int16Array(m.mixR), instL: new Int16Array(m.instL), instR: new Int16Array(m.instR),
          mixReady: new Uint8Array(m.mixReady), instReady: new Uint8Array(m.instReady),
        };
        break;
      }
      case 'sync': this.applySync(m); break;
      case 'params': Object.assign(this.params, m.params); break;
      case 'clear': this.buffers = null; this.resetAudioState(); break;
      default: break;
    }
  }

  resetAudioState() {
    this.local = null;
    this.timeline.playing = false;
    this.snapFrom = null;
    this.snapProgress = 0;
    this.envelope = 0;
    this.stretchMix = 0;
    this.tmpL.fill(0);
    this.tmpR.fill(0);
    this.tmp2L.fill(0);
    this.tmp2R.fill(0);
    if (this.histL) this.histL.fill(0);
    if (this.histR) this.histR.fill(0);
  }

  ensureLocal() {
    if (this.local || !this.buffers) return this.local;
    const total = this.buffers.total, nb = this.buffers.numBlocks;
    this.local = {
      mixL: new Int16Array(total), mixR: new Int16Array(total),
      instL: new Int16Array(total), instR: new Int16Array(total),
      mixReady: new Uint8Array(nb), instReady: new Uint8Array(nb),
    };
    return this.local;
  }

  mediaAt(tl, ctxTime) { return tl.media + (ctxTime - tl.ctx) * tl.rate; }

  applySync(m) {
    const next = { media: m.mediaTime, ctx: m.ctxTime, rate: m.rate || 1, playing: !!m.playing };
    const cur = this.timeline;
    if (cur.playing && next.playing && Math.abs(next.rate - cur.rate) < 1e-9) {
      const predicted = this.mediaAt(cur, next.ctx);
      const diff = next.media - predicted;
      if (Math.abs(diff) < SNAP_THRESHOLD) return;
      this.snapFrom = { ...cur }; this.snapProgress = 0;
    } else if (cur.playing && !next.playing) {
    }
    this.timeline = next;
  }

  readMixed(start, n, outL, outR) {
    const b = this.buffers;
    if (!b) { outL.fill(0); outR.fill(0); return; }
    const vocal = this.params.vocalLevel;
    const inv = b.inv, bs = b.blockSize, nb = b.numBlocks, total = b.total;
    const mixReady = b.mixReady, instReady = b.instReady;
    const loc = this.local;
    for (let i = 0; i < n; i++) {
      const x = start + i;
      if (x < 0 || x >= total) { outL[i] = 0; outR[i] = 0; continue; }
      const blk = (x / bs) | 0;
      const locInst = loc && loc.instReady[blk] === 1;
      const locMix = loc && loc.mixReady[blk] === 1;
      const hasInst = locInst || instReady[blk] === 1;
      const hasMix = locMix || mixReady[blk] === 1;
      if (!hasInst) {
        if (!hasMix) { outL[i] = 0; outR[i] = 0; continue; }
        outL[i] = (locMix ? loc.mixL[x] : b.mixL[x]) * inv; outR[i] = (locMix ? loc.mixR[x] : b.mixR[x]) * inv;
        continue;
      }
      const il = (locInst ? loc.instL[x] : b.instL[x]) * inv, ir = (locInst ? loc.instR[x] : b.instR[x]) * inv;
      if (!hasMix) { outL[i] = il; outR[i] = ir; continue; }
      const ml = (locMix ? loc.mixL[x] : b.mixL[x]) * inv, mr = (locMix ? loc.mixR[x] : b.mixR[x]) * inv;
      let w = 1;
      const off = x - blk * bs;
      if (blk > 0 && !(instReady[blk - 1] === 1 || (loc && loc.instReady[blk - 1] === 1))) w = Math.min(w, (off + 1) / bs);
      if (blk + 1 < nb && !(instReady[blk + 1] === 1 || (loc && loc.instReady[blk + 1] === 1))) w = Math.min(w, (bs - off) / bs);
      const k = (1 - vocal) * w;
      outL[i] = ml - k * (ml - il);
      outR[i] = mr - k * (mr - ir);
    }
  }

  renderBypass(tl, blockStartCtx, outL, outR) {
    const start = Math.round(this.mediaAt(tl, blockStartCtx) * sampleRate);
    this.readMixed(start, outL.length, outL, outR);
  }

  renderStretch(tl, blockStartCtx, outL, outR) {
    const wasm = this.wasm;
    const outputTime = blockStartCtx + this.outLat / sampleRate;
    const inputTime = this.mediaAt(tl, outputTime) + this.inLat / sampleRate;
    const end = Math.round(inputTime * sampleRate);
    this.readMixed(end - this.histLen, this.histLen, this.histL, this.histR);
    const heap = () => (wasm.exports ? wasm.exports.memory.buffer : wasm.HEAP8.buffer);
    const mem = heap();
    new Float32Array(mem, this.bufIn[0], this.histLen).set(this.histL);
    new Float32Array(mem, this.bufIn[1], this.histLen).set(this.histR);
    wasm._setTransposeSemitones(this.params.semitones, 8000 / sampleRate);
    wasm._setFormantSemitones(0, false);
    wasm._setFormantBase(0);
    wasm._seek(this.histLen, tl.rate);
    wasm._process(0, outL.length);
    const mem2 = heap();
    outL.set(new Float32Array(mem2, this.bufOut[0], outL.length));
    outR.set(new Float32Array(mem2, this.bufOut[1], outR.length));
  }

  process(inputs, outputs) {
    try {
      return this.render(outputs);
    } catch (e) {
      if (!this.reportedError) {
        this.reportedError = true;
        this.port.postMessage({ type: 'runtime-error', message: String((e && e.message) || e) });
      }
      const out = outputs[0];
      if (out) for (const ch of out) ch.fill(0);
      this.envelope = 0;
      return true;
    }
  }

  render(outputs) {
    const out = outputs[0];
    if (!out || out.length < 1) return true;
    const L = out[0], R = out.length > 1 ? out[1] : out[0];
    const n = L.length;
    const tl = this.timeline;
    const active = !!this.buffers && tl.playing;
    const envTarget = active ? 1 : 0;
    if (!active && this.envelope <= 0) { L.fill(0); R.fill(0); return true; }
    if (!this.buffers) {
      for (let i = 0; i < n; i++) {
        if (this.envelope > 0) { this.envelope -= 1 / FADE_SAMPLES; if (this.envelope < 0) this.envelope = 0; }
        L[i] = 0; R[i] = 0;
      }
      return true;
    }
    const blockStartCtx = currentTime;
    const wantStretch = this.wasmReady && (this.params.semitones !== 0 || Math.abs(tl.rate - 1) > 1e-6);
    const mixTarget = wantStretch ? 1 : 0;
    const needBypass = this.stretchMix < 1 || mixTarget === 0;
    const needStretch = this.wasmReady && (this.stretchMix > 0 || mixTarget === 1);
    const bL = this.tmpL, bR = this.tmpR, sL = this.tmp2L, sR = this.tmp2R;
    if (needBypass) {
      this.renderBypass(tl, blockStartCtx, bL, bR);
      if (this.snapFrom) {
        const oL = new Float32Array(n), oR = new Float32Array(n);
        this.renderBypass(this.snapFrom, blockStartCtx, oL, oR);
        for (let i = 0; i < n; i++) { const t = (i + 1) / n; bL[i] = oL[i] * (1 - t) + bL[i] * t; bR[i] = oR[i] * (1 - t) + bR[i] * t; }
        this.snapFrom = null;
      }
    } else this.snapFrom = null;
    if (needStretch) this.renderStretch(tl, blockStartCtx, sL, sR);
    const gainTarget = this.params.gain;
    for (let i = 0; i < n; i++) {
      if (this.stretchMix !== mixTarget) {
        this.stretchMix += (mixTarget ? 1 : -1) / XFADE_SAMPLES;
        if (this.stretchMix < 0) this.stretchMix = 0; else if (this.stretchMix > 1) this.stretchMix = 1;
      }
      const m = this.stretchMix;
      let l = needStretch && needBypass ? bL[i] * (1 - m) + sL[i] * m : (needStretch ? sL[i] : bL[i]);
      let r = needStretch && needBypass ? bR[i] * (1 - m) + sR[i] * m : (needStretch ? sR[i] : bR[i]);
      if (this.envelope !== envTarget) {
        this.envelope += (envTarget ? 1 : -1) / FADE_SAMPLES;
        if (this.envelope < 0) this.envelope = 0; else if (this.envelope > 1) this.envelope = 1;
      }
      this.gainSmooth += (gainTarget - this.gainSmooth) * 0.002;
      const g = this.envelope * this.gainSmooth;
      L[i] = l * g; R[i] = r * g;
      const sa = l < 0 ? -l : l; if (sa > this.srcPeak) this.srcPeak = sa;
      const oa = L[i] < 0 ? -L[i] : L[i]; if (oa > this.outPeak) this.outPeak = oa;
    }
    this.levelFrames += n;
    if (this.levelFrames >= sampleRate * 0.25) {
      let mixSeen = 0, instSeen = 0;
      if (this.buffers) {
        const mr = this.buffers.mixReady, ir = this.buffers.instReady, loc = this.local;
        for (let k = 0; k < mr.length; k++) {
          if (mr[k] || (loc && loc.mixReady[k])) mixSeen++;
          if (ir[k] || (loc && loc.instReady[k])) instSeen++;
        }
      }
      this.port.postMessage({
        type: 'level', srcPeak: this.srcPeak, outPeak: this.outPeak,
        hasBuffers: !!this.buffers, playing: tl.playing, gain: this.params.gain,
        envelope: this.envelope, mediaTime: this.mediaAt(tl, blockStartCtx),
        mixSeen, instSeen, pushed: !!this.local, vocalLevel: this.params.vocalLevel,
      });
      this.srcPeak = 0; this.outPeak = 0; this.levelFrames = 0;
    }
    return true;
  }
}

registerProcessor('vrx-player', VrxPlayerProcessor);
