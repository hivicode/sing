(function (root) {
  function playerSettled(state, minBuffer) {
    if (!state || state.adShowing) return false;
    if (!(state.readyState >= 3)) return false;
    const ahead = Number.isFinite(state.bufferedAhead) ? state.bufferedAhead : 0;
    if (state.paused) {
      if (!state.hasPlayed) return false;
      return ahead >= minBuffer / 2;
    }
    return ahead >= minBuffer;
  }
  const SILENT_PEAK = 1e-4;

  function outputIsSilent(info, takeover) {
    if (!info || !takeover) return false;
    if (!info.playing || !info.hasBuffers) return false;
    return info.outPeak < SILENT_PEAK;
  }

  function silenceCause(info) {
    return info && info.srcPeak >= SILENT_PEAK ? 'after-mix' : 'source';
  }

  function storeSilence(peaks) {
    if (!peaks) return 'mix-silent';
    if (Number.isFinite(peaks.green) && Number.isFinite(peaks.zeroSuspect)) {
      if (peaks.green > 0 && peaks.zeroSuspect * 2 >= peaks.green) return 'inst-zero';
      return peaks.mixPeak >= SILENT_PEAK ? 'inst-quiet' : 'mix-silent';
    }
    if (!(peaks.mixPeak >= SILENT_PEAK)) return 'mix-silent';
    if (peaks.instPeak === 0) return 'inst-zero';
    return 'inst-quiet';
  }

  root.VRX = root.VRX || {};
  root.VRX.gate = { playerSettled, outputIsSilent, silenceCause, storeSilence, SILENT_PEAK };
})(typeof globalThis !== 'undefined' ? globalThis : self);
