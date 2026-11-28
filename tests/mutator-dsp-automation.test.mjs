/**
 * MiniMatik — PR06 Mutator DSP & Continuous Automation Automated Tests
 *
 * Verifies PR06 Acceptance Criteria 1–10:
 * - X = Filter (LPF <-> OPEN <-> HPF) & Y = Drive/Bitcrush bounded DSP curves, neutral safety, gain comp
 * - Strict per-track Web Audio DSP isolation for both live and sequenced voices (no master-bus DSP)
 * - Continuous sub-step automation capture & Web Audio-clock replay across loops, BPM changes, scene queue
 * - Touch-write overdub preserving untouched intervals & all notes, including step 16 -> 1 wraparound
 * - Active track/scene-scoped CLR AUTO, legacy autoX/autoY migration, and Scene Copy deep-cloning
 * - SPRING / HOLD live override and smooth release-to-playback handoff
 * - Strictly passive Left PS1 Radar & fixed PR06 Right Control Surface contract
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createInitialState, hasTrackAutomation, countTrackAutoSteps } from '../js/state.js';
import { storeSampleInSlot, assignSlotToTrack } from '../js/soundbank-state.js';
import { createSampleVoiceEngine } from '../js/sample-voice-engine.js';
import {
  getStepDurationSec,
  addEventToStep,
  isSceneEmpty,
  copyEntireScene,
  migrateStep
} from '../js/sequencer-model.js';
import { createSequencerEngine, SEQ_START_LEAD_SEC } from '../js/sequencer-engine.js';
import {
  SOFT_DRIVE_CURVE,
  BITCRUSH_CURVE,
  SAFETY_CLIP_CURVE,
  LPF_MIN_HZ,
  HPF_MAX_HZ,
  FILTER_NEUTRAL_Q,
  computeMutateDspParams,
  formatDspReadout,
  createTrackDspEngine
} from '../js/track-dsp-engine.js';
import {
  MAX_AUTO_POINTS_PER_TRACK,
  migrateTrackAutomation,
  getTrackAutomationPoints,
  setTrackAutomationPoints,
  clearTrackAutomationCurve,
  evaluateTrackAutomationAt,
  beginTouchWriteSession,
  updateTouchWriteSession
} from '../js/mutate-automation.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

function makeFakeBuffer(duration = 1.0, label = 'sample') {
  return {
    duration,
    sampleRate: 44100,
    numberOfChannels: 1,
    length: Math.round(44100 * duration),
    _label: label
  };
}

function createMockParam(initial = 0) {
  return {
    value: initial,
    events: [],
    setValueAtTime(v, t) {
      this.value = v;
      this.events.push({ type: 'set', v, t });
    },
    linearRampToValueAtTime(v, t) {
      this.value = v;
      this.events.push({ type: 'linearRamp', v, t });
    },
    exponentialRampToValueAtTime(v, t) {
      this.value = v;
      this.events.push({ type: 'expRamp', v, t });
    },
    setTargetAtTime(v, t, tc) {
      this.value = v;
      this.events.push({ type: 'target', v, t, tc });
    },
    cancelScheduledValues(t) {
      this.events.push({ type: 'cancel', t });
    },
    cancelAndHoldAtTime(t) {
      this.events.push({ type: 'cancelAndHold', t });
    }
  };
}

function createFullMockDspAudioEnv(initialTime = 10.0) {
  let currentTime = initialTime;
  const createdSources = [];
  const createdGains = [];
  const createdFilters = [];
  const createdShapers = [];

  const ctx = {
    state: 'running',
    sampleRate: 44100,
    get currentTime() {
      return currentTime;
    },
    destination: { id: 'ctx-destination' },
    resume: async () => {},
    createOscillator() {
      throw new Error('PR06 must never call createOscillator');
    },
    createBufferSource() {
      const src = {
        buffer: null,
        playbackRate: createMockParam(1),
        connectedTo: [],
        disconnected: false,
        startedAt: null,
        stoppedAt: null,
        onended: null,
        connect(dest) { this.connectedTo.push(dest); },
        disconnect() { this.disconnected = true; },
        start(when = currentTime) { this.startedAt = when; },
        stop(when = currentTime) { this.stoppedAt = when; }
      };
      createdSources.push(src);
      return src;
    },
    createGain() {
      const g = {
        id: `gain_${createdGains.length}`,
        gain: createMockParam(1),
        connectedTo: [],
        disconnected: false,
        connect(dest) { this.connectedTo.push(dest); },
        disconnect() { this.disconnected = true; }
      };
      createdGains.push(g);
      return g;
    },
    createBiquadFilter() {
      const f = {
        id: `filter_${createdFilters.length}`,
        type: 'lowpass',
        frequency: createMockParam(350),
        Q: createMockParam(1),
        connectedTo: [],
        disconnected: false,
        connect(dest) { this.connectedTo.push(dest); },
        disconnect() { this.disconnected = true; }
      };
      createdFilters.push(f);
      return f;
    },
    createWaveShaper() {
      const s = {
        id: `shaper_${createdShapers.length}`,
        curve: null,
        oversample: 'none',
        connectedTo: [],
        disconnected: false,
        connect(dest) { this.connectedTo.push(dest); },
        disconnect() { this.disconnected = true; }
      };
      createdShapers.push(s);
      return s;
    }
  };

  const audioCtxManager = {
    isWebAudioSupported: () => true,
    getContext: () => ctx,
    getExistingContext: () => ctx
  };

  function advanceTimeTo(t) {
    currentTime = t;
  }

  return {
    ctx,
    audioCtxManager,
    createdSources,
    createdGains,
    createdFilters,
    createdShapers,
    advanceTimeTo
  };
}

// ---------------------------------------------------------------------------
// Acceptance 1: X Filter & Y Drive/Bitcrush DSP Curves, Neutral Safety & Bounds
// ---------------------------------------------------------------------------
test('PR06 Acceptance 1: X Filter and Y Drive/Bitcrush curves are bounded, neutral at center, click-safe, and DC-free', () => {
  // Neutral center (0, 0) and deadzone must be completely clean/transparent
  const neutral = computeMutateDspParams(0, 0, 44100);
  assert.equal(neutral.filterMode, 'OPEN');
  assert.equal(neutral.yMode, 'CLEAN');
  assert.equal(neutral.dryGain, 1.0);
  assert.equal(neutral.driveWetGain, 0.0);
  assert.equal(neutral.crushWetGain, 0.0);
  assert.equal(neutral.lpQ, FILTER_NEUTRAL_Q);
  assert.equal(neutral.hpQ, FILTER_NEUTRAL_Q);

  const deadzone = computeMutateDspParams(0.015, -0.015, 44100);
  assert.equal(deadzone.filterMode, 'OPEN');
  assert.equal(deadzone.yMode, 'CLEAN');

  // X < 0 sweeps LPF monotonically downward toward LPF_MIN_HZ while keeping HPF neutral
  const lpQuarter = computeMutateDspParams(-0.25, 0, 44100);
  const lpHalf = computeMutateDspParams(-0.5, 0, 44100);
  const lpFull = computeMutateDspParams(-1.0, 0, 44100);
  assert.equal(lpFull.filterMode, 'LPF');
  assert.ok(lpQuarter.lpFreq > lpHalf.lpFreq && lpHalf.lpFreq > lpFull.lpFreq);
  assert.ok(lpFull.lpFreq >= LPF_MIN_HZ - 1 && lpFull.lpFreq <= LPF_MIN_HZ + 1);
  assert.equal(lpFull.hpFreq, 20);

  // X > 0 sweeps HPF monotonically upward toward HPF_MAX_HZ while keeping LPF transparent
  const hpQuarter = computeMutateDspParams(0.25, 0, 44100);
  const hpFull = computeMutateDspParams(1.0, 0, 44100);
  assert.equal(hpFull.filterMode, 'HPF');
  assert.ok(hpFull.hpFreq > hpQuarter.hpFreq);
  assert.ok(hpFull.hpFreq <= HPF_MAX_HZ + 1);
  assert.ok(hpFull.lpFreq >= 19000);

  // Y > 0 ramps Drive -> Drive+Crush with gain compensation; Y < 0 applies Bitcrush
  const drvMid = computeMutateDspParams(0, 0.4, 44100);
  const drvMax = computeMutateDspParams(0, 1.0, 44100);
  assert.equal(drvMid.yMode, 'DRIVE');
  assert.equal(drvMax.yMode, 'DRV+CRUSH');
  assert.ok(drvMax.drivePreGain > drvMid.drivePreGain && drvMid.drivePreGain > 1.0);
  assert.ok(drvMax.driveWetGain > 0 && drvMax.crushWetGain > 0);
  assert.ok(drvMax.outputGain <= 1.0);

  const crushMid = computeMutateDspParams(0, -0.5, 44100);
  const crushMax = computeMutateDspParams(0, -1.0, 44100);
  assert.equal(crushMax.yMode, 'BITCRUSH');
  assert.equal(crushMax.driveWetGain, 0);
  assert.ok(crushMax.crushPreGain < crushMid.crushPreGain);
  assert.ok(crushMax.crushWetGain > 0);

  // Shared static WaveShaper curves: strictly bounded & zero DC at silence
  const midDrive = SOFT_DRIVE_CURVE[Math.floor(SOFT_DRIVE_CURVE.length / 2)];
  const midCrush = BITCRUSH_CURVE[Math.floor(BITCRUSH_CURVE.length / 2)];
  const midSafety = SAFETY_CLIP_CURVE[Math.floor(SAFETY_CLIP_CURVE.length / 2)];
  assert.ok(Math.abs(midDrive) < 0.002, 'Soft drive curve must have ~0 DC offset');
  assert.equal(midCrush, 0, 'Bitcrush curve must be strictly mid-tread 0 at silence');
  assert.ok(Math.abs(midSafety) < 0.002, 'Safety limiter must have ~0 DC offset');
  assert.ok(SAFETY_CLIP_CURVE[SAFETY_CLIP_CURVE.length - 1] <= 0.985, 'Safety limiter must cap peaks < 1.0');

  // Readout formatting matches DSP modes
  assert.equal(formatDspReadout(0, 0).isNeutral, true);
  assert.match(formatDspReadout(-0.8, 0).filterLabel, /^LPF /);
  assert.match(formatDspReadout(0.8, 0).filterLabel, /^HPF /);
  assert.match(formatDspReadout(0, 0.8).driveLabel, /^DRV\+CRUSH /);
  assert.match(formatDspReadout(0, -0.8).driveLabel, /^CRUSH /);
});

// ---------------------------------------------------------------------------
// Acceptance 2: Per-Track DSP Isolation for Both Live and Sequenced Voices
// ---------------------------------------------------------------------------
test('PR06 Acceptance 2: Live and sequenced voices on T1 traverse T1 DSP bus only; mutating T1 never affects T2-T7 or master mix', () => {
  const env = createFullMockDspAudioEnv(10.0);
  const state = createInitialState();
  const trackDsp = createTrackDspEngine(env.audioCtxManager);
  const voiceEngine = createSampleVoiceEngine(env.audioCtxManager, {
    getBpm: () => state.bpm,
    isAudioEnabled: () => state.audioEnabled,
    getTrackDestination: (trackIndex, ctx) => trackDsp.getTrackInputNode(trackIndex, ctx),
    setInterval: () => 1,
    clearInterval: () => {}
  });
  const seqEngine = createSequencerEngine({
    state,
    audioCtxManager: env.audioCtxManager,
    voiceEngine,
    trackDspEngine: trackDsp,
    setInterval: () => 2,
    clearInterval: () => {}
  });

  const buf1 = makeFakeBuffer(0.5, 'trk1');
  const buf2 = makeFakeBuffer(0.5, 'trk2');
  storeSampleInSlot(state.soundbank, state.tracks, 0, 0, { buffer: buf1, name: 'trk1', sourceType: 'import' });
  storeSampleInSlot(state.soundbank, state.tracks, 0, 1, { buffer: buf2, name: 'trk2', sourceType: 'import' });
  assignSlotToTrack(state.soundbank, state.tracks, 1, 1);

  // Trigger a live chord on T1 and a live note on T2
  voiceEngine.triggerPerformance({ trackIndex: 0, buffer: buf1, midiNotes: [60, 64, 67], isChordGroup: true, source: 'live' });
  voiceEngine.triggerPerformance({ trackIndex: 1, buffer: buf2, midiNotes: [60], isChordGroup: false, source: 'live' });

  // Also trigger a sequenced note on T1
  addEventToStep(state.scenes[0], 0, 0, { midiNotes: [60], onsetStep: 0 });
  seqEngine.start();
  env.advanceTimeTo(10.05);
  seqEngine.tick();
  seqEngine.stop();

  const t1Bus = trackDsp.getTrackDebugState(0).bus;
  const t2Bus = trackDsp.getTrackDebugState(1).bus;
  assert.ok(t1Bus && t2Bus, 'T1 and T2 should each have their own initialized DSP bus');
  assert.notEqual(t1Bus.inputGain, t2Bus.inputGain, 'Track DSP buses must be completely separate');
  assert.equal(trackDsp.getTrackDebugState(2).initialized, false, 'Unused tracks stay lazily unallocated');

  // Verify T1 live & sequenced voices connected to T1 bus input, T2 voice connected to T2 bus input
  const t1ConnectedVoices = env.createdGains.filter(g => g.connectedTo.includes(t1Bus.inputGain));
  const t2ConnectedVoices = env.createdGains.filter(g => g.connectedTo.includes(t2Bus.inputGain));
  assert.equal(t1ConnectedVoices.length, 4, '3 live chord voices + 1 sequenced voice on T1 must route into T1 DSP');
  assert.equal(t2ConnectedVoices.length, 1, '1 live voice on T2 must route into T2 DSP');

  // Verify each track bus terminates independently at ctx.destination (no shared master DSP)
  assert.ok(t1Bus.safetyShaper.connectedTo.includes(env.ctx.destination));
  assert.ok(t2Bus.safetyShaper.connectedTo.includes(env.ctx.destination));

  // Mutate T1 heavily -> T2 DSP params MUST remain strictly neutral & untouched
  const t2EventsBefore = t2Bus.lpFilter.frequency.events.length;
  trackDsp.setTrackMutateImmediate(0, -0.85, 0.9);

  assert.ok(trackDsp.getTrackDebugState(0).params.lpFreq < 600, 'T1 LPF must sweep downward');
  assert.ok(trackDsp.getTrackDebugState(0).params.driveWetGain > 0.3, 'T1 Drive must engage');
  assert.equal(trackDsp.getTrackDebugState(1).x, 0, 'T2 X must remain 0');
  assert.equal(trackDsp.getTrackDebugState(1).y, 0, 'T2 Y must remain 0');
  assert.equal(t2Bus.lpFilter.frequency.events.length, t2EventsBefore, 'Mutating T1 must emit zero AudioParam events on T2');
});

// ---------------------------------------------------------------------------
// Acceptance 3: Continuous Sub-Step Automation & Web Audio-Clock Replay
// ---------------------------------------------------------------------------
test('PR06 Acceptance 3: Sub-step continuous gestures replay accurately on the Web Audio clock across loops & live BPM changes', () => {
  const env = createFullMockDspAudioEnv(20.0);
  const state = createInitialState();
  state.bpm = 120;
  const trackDsp = createTrackDspEngine(env.audioCtxManager);
  const voiceEngine = createSampleVoiceEngine(env.audioCtxManager, {
    getBpm: () => state.bpm,
    isAudioEnabled: () => true,
    getTrackDestination: (t, ctx) => trackDsp.getTrackInputNode(t, ctx),
    setInterval: () => 1,
    clearInterval: () => {}
  });
  const seqEngine = createSequencerEngine({
    state,
    audioCtxManager: env.audioCtxManager,
    voiceEngine,
    trackDspEngine: trackDsp,
    setInterval: () => 2,
    clearInterval: () => {}
  });

  // Record 4 sub-step points INSIDE step 2 (not quantized to 1 point per step!)
  const t0Steps = state.scenes[0][0];
  setTrackAutomationPoints(t0Steps, [
    { pos: 2.1, x: -0.2, y: 0.1 },
    { pos: 2.35, x: -0.5, y: 0.4 },
    { pos: 2.6, x: -0.8, y: 0.7 },
    { pos: 2.85, x: -0.3, y: 0.2 }
  ]);
  assert.equal(t0Steps[2].autoPoints.length, 4, 'All 4 sub-step points must be preserved inside step 2');

  // Verify smooth interpolation between sub-step points
  const midVal = evaluateTrackAutomationAt(t0Steps, 2.475);
  assert.ok(Math.abs(midVal.x - (-0.65)) < 1e-3);
  assert.ok(Math.abs(midVal.y - 0.55) < 1e-3);

  const stepDur = getStepDurationSec(120); // 0.125s
  const barDur = 16 * stepDur;
  const tStart = 20.0 + SEQ_START_LEAD_SEC;

  seqEngine.start();
  // Advance across 2 full bars with jittery ticks (no rAF, no DOM)
  let t = 20.0;
  const endT = tStart + barDur * 2 + 0.01;
  while (t < endT) {
    t += 0.02;
    env.advanceTimeTo(t);
    seqEngine.tick();
  }

  const bus = trackDsp.getTrackDebugState(0).bus;
  assert.ok(bus, 'Track 0 DSP bus must be initialized for automation replay');

  // Check exact audio-clock timestamps for step 2.6 on bar 0 AND bar 1
  const expectedBar0 = tStart + 2.6 * stepDur;
  const expectedBar1 = tStart + barDur + 2.6 * stepDur;
  const freqEvents = bus.lpFilter.frequency.events;
  const hasBar0Pt = freqEvents.some(e => Math.abs(e.t - expectedBar0) < 1e-4);
  const hasBar1Pt = freqEvents.some(e => Math.abs(e.t - expectedBar1) < 1e-4);
  assert.equal(hasBar0Pt, true, 'Must schedule sub-step 2.6 on bar 0 at exact Web Audio time');
  assert.equal(hasBar1Pt, true, 'Must replay sub-step 2.6 on bar 1 with zero drift');

  // Live BPM change mid-bar cancels future DSP automation and re-anchors without resetting to step 0
  seqEngine.updateBpm(160);
  const hasCancel = freqEvents.some(e => e.type === 'cancelAndHold' || e.type === 'cancel');
  assert.equal(hasCancel, true, 'Live BPM change must cancel stale future DSP automation before re-anchoring');
  seqEngine.stop();
});

// ---------------------------------------------------------------------------
// Acceptance 4: Touch-Write Overdub & Step 16 -> 1 Wraparound Preservation
// ---------------------------------------------------------------------------
test('PR06 Acceptance 4: Touch-write replaces ONLY actively manipulated interval (including 16 -> 1 wrap), preserving untouched automation and all notes', () => {
  const state = createInitialState();
  const scene = state.scenes[0];
  const t0Steps = scene[0];

  // Add notes across the bar
  addEventToStep(scene, 0, 0, { midiNotes: [60, 64, 67], onsetStep: 0.0, isChordGroup: true });
  addEventToStep(scene, 0, 8, { midiNotes: [65], onsetStep: 8.25 });
  addEventToStep(scene, 0, 15, { midiNotes: [67], onsetStep: 15.5 });

  // Pre-record continuous curve across all 16 steps (x = +0.5, y = +0.5 everywhere)
  const initialPts = [];
  for (let s = 0; s < 16; s++) {
    initialPts.push({ pos: s + 0.25, x: 0.5, y: 0.5 });
  }
  setTrackAutomationPoints(t0Steps, initialPts);

  // Touch-write overdub across bar boundary: 14.5 -> 15.8 -> 0.4 -> 2.1 with new values (-0.7, -0.6)
  const session = beginTouchWriteSession(t0Steps, 14.5, -0.7, -0.6);
  updateTouchWriteSession(session, t0Steps, 15.3, -0.75, -0.65);
  updateTouchWriteSession(session, t0Steps, 15.85, -0.8, -0.7);
  // Wrap across 16 -> 1!
  updateTouchWriteSession(session, t0Steps, 0.4, -0.6, -0.5);
  updateTouchWriteSession(session, t0Steps, 1.3, -0.4, -0.3);
  updateTouchWriteSession(session, t0Steps, 2.1, -0.2, -0.1, { force: true });

  // 1. Inside touched wrap interval [14.5..16) U [0..2.1], old (+0.5, +0.5) points are replaced
  const insideWrap = evaluateTrackAutomationAt(t0Steps, 15.5);
  assert.ok(insideWrap.x < -0.5 && insideWrap.y < -0.5, 'Touched interval near step 16 must have new values');
  const afterWrap = evaluateTrackAutomationAt(t0Steps, 0.4);
  assert.ok(Math.abs(afterWrap.x - (-0.6)) < 0.05, 'Touched interval after wrap at step 0.4 must have new values');

  // 2. Outside touched interval (steps 4..13), untouched automation MUST remain intact!
  for (const untouchedPos of [4.25, 6.25, 8.25, 10.25, 12.25, 13.25]) {
    const v = evaluateTrackAutomationAt(t0Steps, untouchedPos);
    assert.ok(Math.abs(v.x - 0.5) < 1e-4 && Math.abs(v.y - 0.5) < 1e-4, `Untouched automation at ${untouchedPos} must stay +0.5`);
  }

  // 3. Backward clock jitter (e.g., 2.1 -> 2.09) must NOT wipe the bar
  const countBeforeJitter = getTrackAutomationPoints(t0Steps).length;
  updateTouchWriteSession(session, t0Steps, 2.09, -0.2, -0.1);
  assert.ok(getTrackAutomationPoints(t0Steps).length >= countBeforeJitter, 'Tiny backward clock jitter must never wipe automation');

  // 4. All notes remain 100% intact
  assert.deepEqual(t0Steps[0].events[0].midiNotes, [60, 64, 67]);
  assert.equal(t0Steps[8].events[0].onsetStep, 8.25);
  assert.equal(t0Steps[15].events[0].onsetStep, 15.5);

  // 5. Point budget cap is enforced cleanly
  const dense = Array.from({ length: 800 }, (_, i) => ({ pos: (i / 800) * 16, x: Math.sin(i), y: Math.cos(i) }));
  setTrackAutomationPoints(t0Steps, dense);
  assert.ok(getTrackAutomationPoints(t0Steps).length <= MAX_AUTO_POINTS_PER_TRACK, 'Track points must stay capped at MAX_AUTO_POINTS_PER_TRACK');
});

// ---------------------------------------------------------------------------
// Acceptance 5: CLR AUTO Scope, Legacy Migration, and Scene Copy
// ---------------------------------------------------------------------------
test('PR06 Acceptance 5: CLR AUTO clears only active scene/track; legacy autoX/autoY migrates safely; Scene Copy clones continuous curves', () => {
  const state = createInitialState();

  // Populate Scene 0 T1 (notes + continuous auto), Scene 0 T2 (auto), Scene 1 T1 (auto)
  addEventToStep(state.scenes[0], 0, 2, { midiNotes: [60], onsetStep: 2 });
  setTrackAutomationPoints(state.scenes[0][0], [
    { pos: 1.2, x: -0.6, y: 0.4 },
    { pos: 9.7, x: 0.8, y: -0.5 }
  ]);
  setTrackAutomationPoints(state.scenes[0][1], [{ pos: 4.5, x: 0.3, y: 0.3 }]);
  setTrackAutomationPoints(state.scenes[1][0], [{ pos: 6.1, x: -0.4, y: 0.7 }]);

  // Copy Scene 0 -> Scene 5 (empty)
  assert.equal(isSceneEmpty(state.scenes[5]), true);
  const copyRes = copyEntireScene(state.scenes, 0, 5);
  assert.equal(copyRes.copied, true);
  assert.equal(copyRes.overwritten, false);
  assert.equal(isSceneEmpty(state.scenes[5]), false);

  const copiedPts = getTrackAutomationPoints(state.scenes[5][0]);
  assert.equal(copiedPts.length, 2);
  assert.ok(Math.abs(copiedPts[0].pos - 1.2) < 1e-4 && Math.abs(copiedPts[0].x - (-0.6)) < 1e-4);

  // CLR AUTO on Scene 0 T1 ONLY
  clearTrackAutomationCurve(state.scenes[0][0]);
  assert.equal(hasTrackAutomation(0, 0, state), false, 'Scene 0 T1 automation must be cleared');
  assert.equal(countTrackAutoSteps(0, 0, state), 0);
  assert.equal(state.scenes[0][0][2].events.length, 1, 'Notes on Scene 0 T1 must stay intact');
  assert.equal(hasTrackAutomation(0, 1, state), true, 'Scene 0 T2 automation must stay intact');
  assert.equal(hasTrackAutomation(1, 0, state), true, 'Scene 1 T1 automation must stay intact');
  assert.equal(hasTrackAutomation(5, 0, state), true, 'Copied Scene 5 T1 automation must stay intact');

  // Overwrite protection detects scene containing ONLY continuous automation (no notes)
  const autoOnlySceneIdx = 7;
  setTrackAutomationPoints(state.scenes[autoOnlySceneIdx][3], [{ pos: 3.3, x: 0.5, y: 0.5 }]);
  assert.equal(isSceneEmpty(state.scenes[autoOnlySceneIdx]), false);
  const overwriteRes = copyEntireScene(state.scenes, 5, autoOnlySceneIdx);
  assert.equal(overwriteRes.overwritten, true);

  // Legacy PR03/PR04/PR05 step-level { autoX, autoY } migrates without data loss
  const legacyStep = { active: true, midiNotes: [60], autoX: 0.75, autoY: -0.35 };
  const migrated = migrateStep(legacyStep, 4);
  assert.equal(migrated.autoPoints.length, 1);
  assert.equal(migrated.autoPoints[0].pos, 4);
  assert.equal(migrated.autoPoints[0].x, 0.75);
  assert.equal(migrated.autoPoints[0].y, -0.35);
  assert.equal(migrated.autoX, 0.75);
  assert.equal(migrated.autoY, -0.35);

  // Idempotent migration on full track
  migrateTrackAutomation(state.scenes[5][0]);
  assert.equal(getTrackAutomationPoints(state.scenes[5][0]).length, 2);
});

// ---------------------------------------------------------------------------
// Acceptance 6 & 7: Live Override Handoff, SPRING/HOLD & Next-Bar Scene Queue
// ---------------------------------------------------------------------------
test('PR06 Acceptance 6 & 7: Live override yields cleanly back to replay on release; HOLD latches unautomated tracks; queued scene switches automation at next bar', () => {
  const env = createFullMockDspAudioEnv(30.0);
  const state = createInitialState();
  state.bpm = 120;
  let overrideTrack = null;

  const trackDsp = createTrackDspEngine(env.audioCtxManager);
  const voiceEngine = createSampleVoiceEngine(env.audioCtxManager, {
    getBpm: () => state.bpm,
    isAudioEnabled: () => true,
    getTrackDestination: (t, ctx) => trackDsp.getTrackInputNode(t, ctx),
    setInterval: () => 1,
    clearInterval: () => {}
  });
  const seqEngine = createSequencerEngine({
    state,
    audioCtxManager: env.audioCtxManager,
    voiceEngine,
    trackDspEngine: trackDsp,
    isTrackLiveOverridden: (t) => overrideTrack === t,
    setInterval: () => 2,
    clearInterval: () => {}
  });

  // Scene 0 T1 has automation at (-0.6, 0.5); Scene 2 T1 has automation at (+0.7, -0.6)
  setTrackAutomationPoints(state.scenes[0][0], [
    { pos: 0, x: -0.6, y: 0.5 },
    { pos: 8, x: -0.6, y: 0.5 }
  ]);
  setTrackAutomationPoints(state.scenes[2][0], [
    { pos: 0, x: 0.7, y: -0.6 },
    { pos: 8, x: 0.7, y: -0.6 }
  ]);

  const stepDur = getStepDurationSec(120);
  const barDur = 16 * stepDur;
  const t0 = 30.0 + SEQ_START_LEAD_SEC;

  seqEngine.start();
  env.advanceTimeTo(t0 + 2.0 * stepDur);
  seqEngine.tick();

  // Replay is authoritative when not touching stick
  const autoEff = seqEngine.getEffectiveTrackXY(0);
  assert.equal(autoEff.source, 'auto');
  assert.ok(Math.abs(autoEff.x - (-0.6)) < 1e-3);

  // Live override takes priority on T1 without modifying recorded points
  overrideTrack = 0;
  state.joystick.trackLiveXY[0] = { x: 0.9, y: 0.2 };
  trackDsp.setTrackMutateImmediate(0, 0.9, 0.2);
  const liveEff = seqEngine.getEffectiveTrackXY(0);
  assert.equal(liveEff.source, 'live');
  assert.equal(liveEff.x, 0.9);

  // Release -> handoff smoothly back to recorded curve (even in HOLD mode, recorded curve stays authoritative!)
  state.joystick.springReturn = false;
  overrideTrack = null;
  seqEngine.resyncTrackAutomation(0);
  assert.ok(Math.abs(trackDsp.getTrackDebugState(0).x - (-0.6)) < 1e-3, 'Handoff must restore recorded curve value');
  assert.equal(getTrackAutomationPoints(state.scenes[0][0]).length, 2, 'Live override release must never wipe recorded curve');

  // Unautomated T2 in HOLD mode retains its latched live position
  state.joystick.trackLiveXY[1] = { x: 0.45, y: -0.35 };
  const holdEff = seqEngine.getEffectiveTrackXY(1);
  assert.equal(holdEff.source, 'hold');
  assert.equal(holdEff.x, 0.45);
  assert.equal(holdEff.y, -0.35);

  // Queue Scene 2 for next bar -> T1 automation transitions cleanly to (+0.7, -0.6) at bar boundary
  seqEngine.requestSceneChange(2);
  assert.equal(state.currentScene, 0);
  assert.equal(state.queuedScene, 2);

  env.advanceTimeTo(t0 + 15.6 * stepDur);
  seqEngine.tick();
  env.advanceTimeTo(t0 + barDur + 0.25 * stepDur);
  seqEngine.tick();

  assert.equal(state.currentScene, 2);
  const scn2Eff = seqEngine.getEffectiveTrackXY(0);
  assert.equal(scn2Eff.source, 'auto');
  assert.ok(Math.abs(scn2Eff.x - 0.7) < 1e-3);
  assert.ok(Math.abs(scn2Eff.y - (-0.6)) < 1e-3);

  seqEngine.stop();
});

// ---------------------------------------------------------------------------
// Acceptance 8: Passive Left PS1 Radar & Right-Only PR06 Contract Checks
// ---------------------------------------------------------------------------
test('PR06 Acceptance 8: Left PS1 radar is strictly passive, Mode 04 uses fixed X=Filter / Y=Drive-Bitcrush, and DSP/automation modules are DOM-free', () => {
  const indexHtml = fs.readFileSync(path.join(REPO_ROOT, 'index.html'), 'utf8');
  const displayJs = fs.readFileSync(path.join(REPO_ROOT, 'js/display.js'), 'utf8');
  const dspJs = fs.readFileSync(path.join(REPO_ROOT, 'js/track-dsp-engine.js'), 'utf8');
  const autoJs = fs.readFileSync(path.join(REPO_ROOT, 'js/mutate-automation.js'), 'utf8');

  // Mode 04 right panel must reflect fixed PR06 mapping without legacy extra target buttons
  assert.match(indexHtml, /FILTER SWEEP/);
  assert.match(indexHtml, /DRIVE \/ BITCRUSH/);
  assert.match(indexHtml, /id="btnMutateModeSpring"/);
  assert.match(indexHtml, /id="btnMutateModeHold"/);
  assert.doesNotMatch(indexHtml, /PITCH WARP|STUTTER|DELAY \/ SPACE/, 'Legacy unapproved prototype target selectors must be removed');

  // Passive PS1 radar lives in display.js with zero event listeners
  assert.match(displayJs, /id="leftXyRadarCanvas"/);
  assert.match(displayJs, /function drawPS1MutateRadar\(/);
  assert.doesNotMatch(displayJs, /addEventListener\s*\(/);

  // DSP and automation modules are pure, DOM-free, and oscillator-free
  assert.doesNotMatch(dspJs, /\bdocument\.|\bwindow\.|createOscillator|createScriptProcessor/);
  assert.doesNotMatch(autoJs, /\bdocument\.|\bwindow\.|Date\.now/);
});
