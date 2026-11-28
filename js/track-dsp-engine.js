/**
 * MiniMatik — PR06 Per-Track Real-Time Mutator Web Audio DSP Engine
 *
 * Pure, DOM-free leaf module (zero internal imports) providing 7 isolated
 * per-track DSP chains on the shared AudioContext (never processes master bus).
 *
 * Approved PR06 Mapping:
 * - X-Axis = Filter (center-neutral DJ dual filter):
 *     X = 0     : Neutral transparent passband (LPF 20kHz, HPF 20Hz, Q = 0.707)
 *     X < 0     : Smooth exponential Low-Pass sweep down to 140 Hz (warm Q up to 3.2)
 *     X > 0     : Smooth exponential High-Pass sweep up to 4.6 kHz (focused Q up to 2.8)
 * - Y-Axis = Drive / Bitcrush (center-neutral):
 *     Y = 0     : 100% clean dry signal (zero distortion, zero noise floor)
 *     Y > 0     : Progressive soft-clip Drive (1x..15x) escalating into Drive + Crush grit
 *     Y < 0     : Lo-Fi mid-tread staircase Bitcrush quantization (~12-bit down to ~2.5-bit)
 *
 * Engineering guarantees:
 * - Zero AudioWorklet / ScriptProcessorNode complexity; 100% native Web Audio nodes.
 * - Shared read-only precomputed WaveShaperNode curves (zero per-frame allocations).
 * - Per-track soft safety limiter shaper + gain compensation prevent harsh clipping.
 * - Click-free AudioParam smoothing (`setTargetAtTime` live, anchored ramps scheduled).
 * - O(1) AudioParam queue hygiene during live drags via cancel-and-hold / cancelScheduled.
 */

export const DSP_TRACK_COUNT = 7;

export const NEUTRAL_DEADZONE = 0.025;
export const LIVE_SMOOTH_TIME_CONSTANT_SEC = 0.012;
export const SCHEDULE_SMOOTH_TIME_CONSTANT_SEC = 0.008;
export const RESET_RAMP_SEC = 0.025;

// Filter bounds
export const LPF_MAX_HZ = 20000;
export const LPF_SWEEP_START_HZ = 18000;
export const LPF_MIN_HZ = 140;
export const HPF_MIN_HZ = 20;
export const HPF_SWEEP_START_HZ = 30;
export const HPF_MAX_HZ = 4600;
export const FILTER_NEUTRAL_Q = 0.707;
export const LPF_MAX_Q = 3.2;
export const HPF_MAX_Q = 2.8;

// Precomputed shared WaveShaper curves (allocated once, read-only across all 7 tracks)
const DRIVE_CURVE_SIZE = 4096;
const CRUSH_CURVE_SIZE = 4096;
const SAFETY_CURVE_SIZE = 2048;
const BITCRUSH_HALF_LEVELS = 16;

function buildSoftDriveCurve() {
  const curve = new Float32Array(DRIVE_CURVE_SIZE);
  const k = 1.65;
  const norm = Math.tanh(k);
  for (let i = 0; i < DRIVE_CURVE_SIZE; i++) {
    const x = (i * 2) / (DRIVE_CURVE_SIZE - 1) - 1;
    curve[i] = Math.tanh(x * k) / norm;
  }
  return curve;
}

function buildMidTreadBitcrushCurve() {
  const curve = new Float32Array(CRUSH_CURVE_SIZE);
  for (let i = 0; i < CRUSH_CURVE_SIZE; i++) {
    const x = (i * 2) / (CRUSH_CURVE_SIZE - 1) - 1;
    // Strict mid-tread: tiny signals around 0 map cleanly to 0 (zero idle hiss/DC)
    const q = Math.round(x * BITCRUSH_HALF_LEVELS) / BITCRUSH_HALF_LEVELS;
    curve[i] = Math.max(-1, Math.min(1, q));
  }
  return curve;
}

function buildSafetyLimiterCurve() {
  const curve = new Float32Array(SAFETY_CURVE_SIZE);
  const knee = 0.85;
  const ceiling = 0.98;
  const headroom = ceiling - knee;
  for (let i = 0; i < SAFETY_CURVE_SIZE; i++) {
    const x = (i * 2) / (SAFETY_CURVE_SIZE - 1) - 1;
    const ax = Math.abs(x);
    if (ax <= knee) {
      curve[i] = x;
    } else {
      const over = (ax - knee) / headroom;
      const limited = knee + headroom * Math.tanh(over);
      curve[i] = x < 0 ? -limited : limited;
    }
  }
  return curve;
}

export const SOFT_DRIVE_CURVE = buildSoftDriveCurve();
export const BITCRUSH_CURVE = buildMidTreadBitcrushCurve();
export const SAFETY_CLIP_CURVE = buildSafetyLimiterCurve();

function clampVal(v, min, max) {
  const n = Number(v);
  if (!Number.isFinite(n)) return min;
  return Math.max(min, Math.min(max, n));
}

function applyDeadzone(v, dz = NEUTRAL_DEADZONE) {
  const clamped = clampVal(v, -1, 1);
  const abs = Math.abs(clamped);
  if (abs <= dz) return 0;
  const scaled = (abs - dz) / (1 - dz);
  return clamped < 0 ? -scaled : scaled;
}

/**
 * Pure, deterministic mapping from normalized joystick `(x, y)` in `[-1, 1]`
 * to bounded, gain-compensated Web Audio DSP parameters and UI telemetry.
 */
export function computeMutateDspParams(x, y, sampleRate = 44100) {
  const safeSr = Number.isFinite(sampleRate) && sampleRate >= 8000 ? sampleRate : 44100;
  const nyquistSafeMax = Math.min(LPF_MAX_HZ, Math.floor(safeSr * 0.45));

  const nx = applyDeadzone(x);
  const ny = applyDeadzone(y);

  // 1. X-Axis: Dual-Filter (LPF left, OPEN center, HPF right)
  let lpFreq = nyquistSafeMax;
  let lpQ = FILTER_NEUTRAL_Q;
  let hpFreq = HPF_MIN_HZ;
  let hpQ = FILTER_NEUTRAL_Q;
  let filterMode = 'OPEN';
  let filterFreqHz = nyquistSafeMax;
  let filterIntensity = 0;

  if (nx < 0) {
    const mag = -nx;
    const startHz = Math.min(LPF_SWEEP_START_HZ, nyquistSafeMax);
    lpFreq = startHz * Math.pow(LPF_MIN_HZ / startHz, Math.pow(mag, 0.85));
    lpFreq = clampVal(lpFreq, LPF_MIN_HZ, nyquistSafeMax);
    lpQ = FILTER_NEUTRAL_Q + mag * (LPF_MAX_Q - FILTER_NEUTRAL_Q);
    filterMode = 'LPF';
    filterFreqHz = lpFreq;
    filterIntensity = mag;
  } else if (nx > 0) {
    const mag = nx;
    const maxHp = Math.min(HPF_MAX_HZ, nyquistSafeMax * 0.6);
    hpFreq = HPF_SWEEP_START_HZ * Math.pow(maxHp / HPF_SWEEP_START_HZ, Math.pow(mag, 0.9));
    hpFreq = clampVal(hpFreq, HPF_MIN_HZ, maxHp);
    hpQ = FILTER_NEUTRAL_Q + mag * (HPF_MAX_Q - FILTER_NEUTRAL_Q);
    filterMode = 'HPF';
    filterFreqHz = hpFreq;
    filterIntensity = mag;
  }

  // 2. Y-Axis: Clean center, Drive -> Drive+Crush UP (ny > 0), Lo-Fi Bitcrush DOWN (ny < 0)
  let dryGain = 1.0;
  let drivePreGain = 1.0;
  let driveWetGain = 0.0;
  let crushPreGain = 1.0;
  let crushWetGain = 0.0;
  let outputGain = 1.0;
  let yMode = 'CLEAN';
  let yIntensity = 0;
  let effectiveBits = 16;

  if (ny > 0) {
    const mag = ny;
    const driveMix = Math.pow(mag, 0.75);
    drivePreGain = 1.0 + Math.pow(mag, 1.4) * 14.0; // 1x..15x
    const driveComp = 1 / (1 + Math.pow(mag, 1.1) * 0.48);

    const crunchAmt = mag > 0.45 ? (mag - 0.45) / 0.55 : 0;
    crushPreGain = 1.0 - crunchAmt * 0.68; // 1.0 -> 0.32
    const crushComp = Math.min(2.6, 0.72 / Math.max(0.25, crushPreGain));

    dryGain = Math.max(0.05, 1.0 - driveMix * 0.92);
    driveWetGain = driveMix * driveComp * (1.0 - crunchAmt * 0.32);
    crushWetGain = crunchAmt * 0.46 * crushComp;
    outputGain = 0.95;

    yMode = mag > 0.55 ? 'DRV+CRUSH' : 'DRIVE';
    yIntensity = mag;
    effectiveBits = Math.max(4.0, Math.round((16 - mag * 11) * 10) / 10);
  } else if (ny < 0) {
    const mag = -ny;
    const crushMix = Math.pow(mag, 0.72);
    crushPreGain = 1.0 - mag * 0.84; // 1.0 -> 0.16 (~2.5-bit stepped crush)
    const crushComp = Math.min(4.6, 0.86 / Math.max(0.16, crushPreGain));

    dryGain = Math.max(0.04, 1.0 - crushMix * 0.95);
    drivePreGain = 1.0;
    driveWetGain = 0.0;
    crushWetGain = crushMix * crushComp;
    outputGain = 0.94;

    yMode = 'BITCRUSH';
    yIntensity = mag;
    effectiveBits = Math.max(2.5, Math.round((12 - mag * 9.5) * 10) / 10);
  }

  return {
    x: clampVal(x, -1, 1),
    y: clampVal(y, -1, 1),
    lpFreq,
    lpQ,
    hpFreq,
    hpQ,
    dryGain,
    drivePreGain,
    driveWetGain,
    crushPreGain,
    crushWetGain,
    outputGain,
    filterMode,
    filterFreqHz,
    filterIntensity,
    yMode,
    yIntensity,
    effectiveBits
  };
}

/**
 * Formats human-readable Filter & Drive/Bitcrush telemetry strings for the Left Display.
 */
export function formatDspReadout(x, y, sampleRate = 44100) {
  const p = computeMutateDspParams(x, y, sampleRate);

  let filterLabel = 'OPEN (CLEAN)';
  if (p.filterMode === 'LPF') {
    const hz = p.filterFreqHz >= 1000
      ? `${(p.filterFreqHz / 1000).toFixed(1)}kHz`
      : `${Math.round(p.filterFreqHz)}Hz`;
    filterLabel = `LPF ${hz}`;
  } else if (p.filterMode === 'HPF') {
    const hz = p.filterFreqHz >= 1000
      ? `${(p.filterFreqHz / 1000).toFixed(1)}kHz`
      : `${Math.round(p.filterFreqHz)}Hz`;
    filterLabel = `HPF ${hz}`;
  }

  let driveLabel = 'CLEAN';
  const pct = Math.round(p.yIntensity * 100);
  if (p.yMode === 'DRIVE') {
    driveLabel = `DRIVE ${pct}%`;
  } else if (p.yMode === 'DRV+CRUSH') {
    driveLabel = `DRV+CRUSH ${pct}%`;
  } else if (p.yMode === 'BITCRUSH') {
    driveLabel = `CRUSH ${pct}% (${p.effectiveBits.toFixed(1)}b)`;
  }

  return {
    filterMode: p.filterMode,
    filterLabel,
    filterPct: Math.round(p.filterIntensity * 100),
    yMode: p.yMode,
    driveLabel,
    yPct: pct,
    isNeutral: p.filterIntensity === 0 && p.yIntensity === 0
  };
}

function cancelParamFrom(param, time) {
  if (!param) return;
  try {
    if (typeof param.cancelAndHoldAtTime === 'function') {
      param.cancelAndHoldAtTime(time);
      return;
    }
  } catch (_) {
    // Fallback below if browser throws on cancelAndHoldAtTime
  }
  try {
    if (typeof param.cancelScheduledValues === 'function') {
      param.cancelScheduledValues(time);
    }
    if (typeof param.setValueAtTime === 'function' && Number.isFinite(param.value)) {
      param.setValueAtTime(param.value, time);
    }
  } catch (_) {}
}

function setParamSmooth(param, targetValue, now, timeConstant) {
  if (!param) return;
  cancelParamFrom(param, now);
  try {
    if (typeof param.setTargetAtTime === 'function') {
      param.setTargetAtTime(targetValue, now, timeConstant);
    } else if (typeof param.linearRampToValueAtTime === 'function') {
      param.linearRampToValueAtTime(targetValue, now + timeConstant * 2);
    } else if (typeof param.setValueAtTime === 'function') {
      param.setValueAtTime(targetValue, now);
    } else {
      param.value = targetValue;
    }
  } catch (_) {
    try { param.value = targetValue; } catch (__) {}
  }
}

function scheduleParamAt(param, targetValue, atTime, { exponential = false, ramp = true } = {}) {
  if (!param) return;
  const safeVal = exponential ? Math.max(10, targetValue) : targetValue;
  try {
    if (ramp) {
      if (exponential && typeof param.exponentialRampToValueAtTime === 'function') {
        param.exponentialRampToValueAtTime(safeVal, atTime);
        return;
      }
      if (typeof param.linearRampToValueAtTime === 'function') {
        param.linearRampToValueAtTime(safeVal, atTime);
        return;
      }
    }
    if (typeof param.setValueAtTime === 'function') {
      param.setValueAtTime(safeVal, atTime);
    } else {
      param.value = safeVal;
    }
  } catch (_) {
    try {
      if (typeof param.setValueAtTime === 'function') {
        param.setValueAtTime(safeVal, atTime);
      } else {
        param.value = safeVal;
      }
    } catch (__) {}
  }
}

/**
 * Creates the per-track Web Audio DSP engine managing 7 independent track buses.
 */
export function createTrackDspEngine(audioContextManager) {
  const tracks = Array.from({ length: DSP_TRACK_COUNT }, (_, idx) => ({
    trackIndex: idx,
    ctx: null,
    bus: null,
    x: 0,
    y: 0,
    lastScheduledTime: -1,
    scheduledCount: 0
  }));

  function isValidTrack(trackIndex) {
    return Number.isInteger(trackIndex) && trackIndex >= 0 && trackIndex < DSP_TRACK_COUNT;
  }

  function getExistingContext() {
    if (!audioContextManager) return null;
    if (typeof audioContextManager.getExistingContext === 'function') {
      return audioContextManager.getExistingContext();
    }
    try {
      return audioContextManager.getContext();
    } catch (_) {
      return null;
    }
  }

  function supportsNativeDsp(ctx) {
    return Boolean(
      ctx &&
      typeof ctx.createGain === 'function' &&
      typeof ctx.createBiquadFilter === 'function' &&
      typeof ctx.createWaveShaper === 'function'
    );
  }

  function disposeTrackBus(entry) {
    if (!entry.bus) return;
    const nodes = Object.values(entry.bus);
    for (const node of nodes) {
      if (node && typeof node.disconnect === 'function') {
        try { node.disconnect(); } catch (_) {}
      }
    }
    entry.bus = null;
    entry.ctx = null;
    entry.lastScheduledTime = -1;
  }

  /**
   * Lazily allocates and wires one track's persistent native Web Audio DSP chain:
   *   inputGain -> lpFilter -> hpFilter -> [dryGain | drivePre->driveShaper->driveWet | crushPre->crushShaper->crushWet]
   *   -> outputGain -> safetyShaper -> ctx.destination
   */
  function ensureTrackBus(trackIndex, ctxOverride = null) {
    if (!isValidTrack(trackIndex)) return null;
    const ctx = ctxOverride || getExistingContext();
    if (!supportsNativeDsp(ctx)) return null;

    const entry = tracks[trackIndex];
    if (entry.bus && entry.ctx === ctx) {
      return entry.bus;
    }
    if (entry.bus && entry.ctx !== ctx) {
      disposeTrackBus(entry);
    }

    const inputGain = ctx.createGain();
    const lpFilter = ctx.createBiquadFilter();
    lpFilter.type = 'lowpass';

    const hpFilter = ctx.createBiquadFilter();
    hpFilter.type = 'highpass';

    const dryGain = ctx.createGain();

    const drivePreGain = ctx.createGain();
    const driveShaper = ctx.createWaveShaper();
    driveShaper.curve = SOFT_DRIVE_CURVE;
    driveShaper.oversample = '2x';
    const driveWetGain = ctx.createGain();

    const crushPreGain = ctx.createGain();
    const crushShaper = ctx.createWaveShaper();
    crushShaper.curve = BITCRUSH_CURVE;
    crushShaper.oversample = 'none';
    const crushWetGain = ctx.createGain();

    const outputGain = ctx.createGain();
    const safetyShaper = ctx.createWaveShaper();
    safetyShaper.curve = SAFETY_CLIP_CURVE;
    safetyShaper.oversample = 'none';

    // Wire isolated per-track graph directly to ctx.destination (no master-bus DSP)
    inputGain.connect(lpFilter);
    lpFilter.connect(hpFilter);

    hpFilter.connect(dryGain);
    dryGain.connect(outputGain);

    hpFilter.connect(drivePreGain);
    drivePreGain.connect(driveShaper);
    driveShaper.connect(driveWetGain);
    driveWetGain.connect(outputGain);

    hpFilter.connect(crushPreGain);
    crushPreGain.connect(crushShaper);
    crushShaper.connect(crushWetGain);
    crushWetGain.connect(outputGain);

    outputGain.connect(safetyShaper);
    safetyShaper.connect(ctx.destination);

    entry.ctx = ctx;
    entry.bus = {
      inputGain,
      lpFilter,
      hpFilter,
      dryGain,
      drivePreGain,
      driveShaper,
      driveWetGain,
      crushPreGain,
      crushShaper,
      crushWetGain,
      outputGain,
      safetyShaper
    };

    // Initialize parameters immediately to track's current (x, y)
    const now = ctx.currentTime || 0;
    const params = computeMutateDspParams(entry.x, entry.y, ctx.sampleRate);
    applyParamsAtExactTime(entry.bus, params, now, false);
    entry.lastScheduledTime = now;

    return entry.bus;
  }

  function applyParamsAtExactTime(bus, p, atTime, ramp) {
    scheduleParamAt(bus.lpFilter.frequency, p.lpFreq, atTime, { exponential: true, ramp });
    scheduleParamAt(bus.lpFilter.Q, p.lpQ, atTime, { exponential: false, ramp });
    scheduleParamAt(bus.hpFilter.frequency, p.hpFreq, atTime, { exponential: true, ramp });
    scheduleParamAt(bus.hpFilter.Q, p.hpQ, atTime, { exponential: false, ramp });
    scheduleParamAt(bus.dryGain.gain, p.dryGain, atTime, { exponential: false, ramp });
    scheduleParamAt(bus.drivePreGain.gain, p.drivePreGain, atTime, { exponential: false, ramp });
    scheduleParamAt(bus.driveWetGain.gain, p.driveWetGain, atTime, { exponential: false, ramp });
    scheduleParamAt(bus.crushPreGain.gain, p.crushPreGain, atTime, { exponential: false, ramp });
    scheduleParamAt(bus.crushWetGain.gain, p.crushWetGain, atTime, { exponential: false, ramp });
    scheduleParamAt(bus.outputGain.gain, p.outputGain, atTime, { exponential: false, ramp });
  }

  function applyParamsSmoothImmediate(bus, p, now, timeConstant) {
    setParamSmooth(bus.lpFilter.frequency, p.lpFreq, now, timeConstant);
    setParamSmooth(bus.lpFilter.Q, p.lpQ, now, timeConstant);
    setParamSmooth(bus.hpFilter.frequency, p.hpFreq, now, timeConstant);
    setParamSmooth(bus.hpFilter.Q, p.hpQ, now, timeConstant);
    setParamSmooth(bus.dryGain.gain, p.dryGain, now, timeConstant);
    setParamSmooth(bus.drivePreGain.gain, p.drivePreGain, now, timeConstant);
    setParamSmooth(bus.driveWetGain.gain, p.driveWetGain, now, timeConstant);
    setParamSmooth(bus.crushPreGain.gain, p.crushPreGain, now, timeConstant);
    setParamSmooth(bus.crushWetGain.gain, p.crushWetGain, now, timeConstant);
    setParamSmooth(bus.outputGain.gain, p.outputGain, now, timeConstant);
  }

  /**
   * Returns the Web Audio input AudioNode for `trackIndex` so `sampleVoiceEngine`
   * connects both live and sequenced voices through this track's isolated DSP chain.
   */
  function getTrackInputNode(trackIndex, ctxOverride = null) {
    const ctx = ctxOverride || getExistingContext();
    const bus = ensureTrackBus(trackIndex, ctx);
    if (bus) return bus.inputGain;
    return ctx ? ctx.destination : null;
  }

  /**
   * Applies live X/Y modulation immediately to a single track with click-free
   * exponential smoothing and O(1) AudioParam queue hygiene.
   */
  function setTrackMutateImmediate(trackIndex, x, y, timeConstant = LIVE_SMOOTH_TIME_CONSTANT_SEC) {
    if (!isValidTrack(trackIndex)) return null;
    const entry = tracks[trackIndex];
    const cx = clampVal(x, -1, 1);
    const cy = clampVal(y, -1, 1);
    entry.x = cx;
    entry.y = cy;

    const ctx = getExistingContext();
    if (!ctx) return computeMutateDspParams(cx, cy);

    // Keep unused tracks lazily unallocated when simply setting neutral (0, 0)
    if (!entry.bus && Math.abs(cx) <= NEUTRAL_DEADZONE && Math.abs(cy) <= NEUTRAL_DEADZONE) {
      return computeMutateDspParams(0, 0, ctx.sampleRate);
    }

    const bus = ensureTrackBus(trackIndex, ctx);
    const params = computeMutateDspParams(cx, cy, ctx.sampleRate);
    if (bus) {
      const now = ctx.currentTime || 0;
      applyParamsSmoothImmediate(bus, params, now, timeConstant);
      entry.lastScheduledTime = now;
    }
    return params;
  }

  /**
   * Schedules a continuous automation point on the Web Audio clock for a single track.
   * Used by `sequencer-engine.js` during lookahead scheduling (zero rAF/DOM dependency).
   */
  function scheduleTrackMutateAt(trackIndex, x, y, audioTime, { anchor = false } = {}) {
    if (!isValidTrack(trackIndex)) return false;
    const ctx = getExistingContext();
    if (!ctx) return false;

    const bus = ensureTrackBus(trackIndex, ctx);
    if (!bus) return false;

    const entry = tracks[trackIndex];
    const now = ctx.currentTime || 0;
    const safeTime = Math.max(now, Number.isFinite(audioTime) ? audioTime : now);
    const cx = clampVal(x, -1, 1);
    const cy = clampVal(y, -1, 1);
    const params = computeMutateDspParams(cx, cy, ctx.sampleRate);

    const canRamp = !anchor && entry.lastScheduledTime >= 0 && safeTime > entry.lastScheduledTime + 0.001;
    applyParamsAtExactTime(bus, params, safeTime, canRamp);
    entry.x = cx;
    entry.y = cy;
    entry.lastScheduledTime = safeTime;
    entry.scheduledCount++;
    return true;
  }

  /**
   * Cancels future scheduled DSP automation from `fromTime` onward on one track or all 7 tracks.
   */
  function cancelFutureAutomation(fromTime, trackIndex = null) {
    const ctx = getExistingContext();
    const now = ctx ? (ctx.currentTime || 0) : 0;
    const cutoff = Number.isFinite(fromTime) ? Math.max(now, fromTime) : now;

    const start = isValidTrack(trackIndex) ? trackIndex : 0;
    const end = isValidTrack(trackIndex) ? trackIndex : DSP_TRACK_COUNT - 1;

    for (let t = start; t <= end; t++) {
      const entry = tracks[t];
      if (!entry.bus) continue;
      const b = entry.bus;
      cancelParamFrom(b.lpFilter.frequency, cutoff);
      cancelParamFrom(b.lpFilter.Q, cutoff);
      cancelParamFrom(b.hpFilter.frequency, cutoff);
      cancelParamFrom(b.hpFilter.Q, cutoff);
      cancelParamFrom(b.dryGain.gain, cutoff);
      cancelParamFrom(b.drivePreGain.gain, cutoff);
      cancelParamFrom(b.driveWetGain.gain, cutoff);
      cancelParamFrom(b.crushPreGain.gain, cutoff);
      cancelParamFrom(b.crushWetGain.gain, cutoff);
      cancelParamFrom(b.outputGain.gain, cutoff);
      entry.lastScheduledTime = Math.min(entry.lastScheduledTime, cutoff);
    }
  }

  /**
   * Smoothly resets a single track's DSP back to neutral `(0, 0)`.
   */
  function resetTrack(trackIndex, timeConstant = RESET_RAMP_SEC) {
    return setTrackMutateImmediate(trackIndex, 0, 0, timeConstant);
  }

  /**
   * Returns current cached X/Y and initialization status for diagnostics/tests.
   */
  function getTrackDebugState(trackIndex) {
    if (!isValidTrack(trackIndex)) return null;
    const entry = tracks[trackIndex];
    const sr = entry.ctx?.sampleRate || 44100;
    return {
      trackIndex,
      initialized: Boolean(entry.bus),
      x: entry.x,
      y: entry.y,
      lastScheduledTime: entry.lastScheduledTime,
      scheduledCount: entry.scheduledCount,
      params: computeMutateDspParams(entry.x, entry.y, sr),
      bus: entry.bus
    };
  }

  function dispose() {
    for (let t = 0; t < DSP_TRACK_COUNT; t++) {
      disposeTrackBus(tracks[t]);
      tracks[t].x = 0;
      tracks[t].y = 0;
      tracks[t].scheduledCount = 0;
    }
  }

  return {
    getTrackInputNode,
    setTrackMutateImmediate,
    scheduleTrackMutateAt,
    cancelFutureAutomation,
    resetTrack,
    getTrackDebugState,
    dispose
  };
}
