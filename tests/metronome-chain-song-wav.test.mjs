/**
 * MiniMatik — Automated Tests for Metronome, 1-Bar Count-In,
 * Multi-Scene CHAIN Recording & Cross-Scene Notes/Automation,
 * SONG Playback (LOOP SONG / STOP AT END), and Deterministic WAV Export
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { createInitialState } from '../js/state.js';
import { storeSampleInSlot, assignSlotToTrack } from '../js/soundbank-state.js';
import { getStepDurationSec, addEventToStep } from '../js/sequencer-model.js';
import { setTrackAutomationPoints } from '../js/mutate-automation.js';
import { createSampleVoiceEngine } from '../js/sample-voice-engine.js';
import { createTrackDspEngine } from '../js/track-dsp-engine.js';
import { createSequencerEngine, SEQ_START_LEAD_SEC } from '../js/sequencer-engine.js';
import { setChainScenes, songAddBlockOp } from '../js/scene-song-model.js';
import { buildSongRenderPlan, renderSongToWav, SongExportError } from '../js/song-exporter.js';
import { parseWavHeader } from '../js/wav-codec.js';

function makeAudioBuffer(duration = 1.0, sampleRate = 44100, channels = 2) {
  const length = Math.round(duration * sampleRate);
  const data = Array.from({ length: channels }, () => {
    const f = new Float32Array(length);
    for (let i = 0; i < length; i++) f[i] = Math.sin(2 * Math.PI * 220 * (i / sampleRate)) * 0.4;
    return f;
  });
  return {
    duration,
    sampleRate,
    numberOfChannels: channels,
    length,
    getChannelData: (c) => data[c]
  };
}

function createMockParam(initial = 0) {
  return {
    value: initial,
    events: [],
    setValueAtTime(v, t) { this.value = v; this.events.push({ type: 'set', v, t }); },
    linearRampToValueAtTime(v, t) { this.value = v; this.events.push({ type: 'linearRamp', v, t }); },
    exponentialRampToValueAtTime(v, t) { this.value = v; this.events.push({ type: 'expRamp', v, t }); },
    setTargetAtTime(v, t, tc) { this.value = v; this.events.push({ type: 'target', v, t, tc }); },
    cancelScheduledValues(t) { this.events.push({ type: 'cancel', t }); },
    cancelAndHoldAtTime(t) { this.events.push({ type: 'cancelAndHold', t }); }
  };
}

function createMockAudioEnv(initialTime = 10.0) {
  let currentTime = initialTime;
  const createdSources = [];
  const createdFilters = [];
  const createdShapers = [];

  const ctx = {
    state: 'running',
    sampleRate: 44100,
    get currentTime() { return currentTime; },
    destination: { id: 'ctx-destination' },
    resume: async () => {},
    createOscillator() {
      throw new Error('Sequencer/Voice/DSP must never synthesize musical oscillators');
    },
    createBufferSource() {
      const src = {
        buffer: null,
        playbackRate: createMockParam(1),
        connectedTo: [],
        startedAt: null,
        stoppedAt: null,
        onended: null,
        connect(dest) { this.connectedTo.push(dest); },
        disconnect() {},
        start(when = currentTime) { this.startedAt = when; },
        stop(when = currentTime) { this.stoppedAt = when; }
      };
      createdSources.push(src);
      return src;
    },
    createGain() {
      return {
        gain: createMockParam(1),
        connectedTo: [],
        connect(dest) { this.connectedTo.push(dest); },
        disconnect() {}
      };
    },
    createBiquadFilter() {
      const flt = {
        type: 'lowpass',
        frequency: createMockParam(20000),
        Q: createMockParam(0.707),
        connectedTo: [],
        connect(dest) { this.connectedTo.push(dest); },
        disconnect() {}
      };
      createdFilters.push(flt);
      return flt;
    },
    createWaveShaper() {
      const ws = {
        curve: null,
        oversample: 'none',
        connectedTo: [],
        connect(dest) { this.connectedTo.push(dest); },
        disconnect() {}
      };
      createdShapers.push(ws);
      return ws;
    }
  };

  return {
    ctx,
    createdSources,
    createdFilters,
    createdShapers,
    audioCtxManager: {
      isWebAudioSupported: () => true,
      getContext: () => ctx,
      getExistingContext: () => ctx,
      ensureRunning: async () => ctx
    },
    advanceTimeTo(t) {
      currentTime = t;
    }
  };
}

function advanceAndTick(env, engine, fromTime, toTime, stepSize = 0.02) {
  let t = fromTime;
  while (t < toTime - 1e-6) {
    t = Math.min(toTime, t + stepSize);
    env.advanceTimeTo(t);
    engine.tick();
  }
}

test('Metronome OFF/REC/ON and 1-bar Count-In schedule exact Web Audio beats with accented beat 1', () => {
  const env = createMockAudioEnv(20.0);
  const state = createInitialState();
  state.bpm = 120;
  const buf = makeAudioBuffer(0.3);
  storeSampleInSlot(state.soundbank, state.tracks, 0, 0, { buffer: buf, name: 'Kick' });
  addEventToStep(state.scenes[0], 0, 0, { midiNotes: [60], onsetStep: 0 });

  const clicks = [];
  const voiceEngine = createSampleVoiceEngine(env.audioCtxManager, {
    getBpm: () => state.bpm,
    isAudioEnabled: () => true,
    setInterval: () => 1,
    clearInterval: () => {}
  });
  const engine = createSequencerEngine({
    state,
    audioCtxManager: env.audioCtxManager,
    voiceEngine,
    onScheduleMetronomeClick: (time, isAccent, beat, isCountIn) => {
      clicks.push({ time, isAccent, beat, isCountIn });
    },
    setInterval: () => 2,
    clearInterval: () => {}
  });

  const stepDur = getStepDurationSec(120); // 0.125s
  const beatDur = stepDur * 4;             // 0.5s
  const barDur = stepDur * 16;             // 2.0s

  // 1. OFF mode: zero clicks during PLAY
  engine.setMetronomeMode('OFF');
  engine.start();
  advanceAndTick(env, engine, 20.0, 20.0 + barDur - 0.1);
  assert.equal(clicks.length, 0);
  engine.stop();

  // 2. ON mode: 4 exact clicks per bar with beat 0 accented
  clicks.length = 0;
  env.advanceTimeTo(30.0);
  engine.setMetronomeMode('ON');
  engine.start();
  const t0 = 30.0 + SEQ_START_LEAD_SEC;
  advanceAndTick(env, engine, 30.0, t0 + barDur - 0.15);
  assert.equal(clicks.length, 4);
  assert.equal(clicks[0].isAccent, true);
  assert.equal(clicks[1].isAccent, false);
  assert.equal(clicks[2].isAccent, false);
  assert.equal(clicks[3].isAccent, false);
  for (let b = 0; b < 4; b++) {
    assert.ok(Math.abs(clicks[b].time - (t0 + b * beatDur)) < 1e-6);
  }
  engine.stop();

  // 3. REC mode + 1-bar Count-In: 4 count-in clicks BEFORE bar 0 (zero notes during count-in), then bar 0 starts!
  clicks.length = 0;
  const sourcesBefore = env.createdSources.length;
  env.advanceTimeTo(40.0);
  engine.setMetronomeMode('REC');
  engine.setCountIn(true);
  engine.setRecording(true);
  const tCountStart = 40.0 + SEQ_START_LEAD_SEC;

  // Mid count-in: countInActive === true, zero sequencer notes triggered yet
  advanceAndTick(env, engine, 40.0, tCountStart + 1.5);
  assert.equal(state.metronome.countInActive, true);
  assert.equal(env.createdSources.length, sourcesBefore, 'No sequencer notes may fire during count-in');
  assert.ok(clicks.every((c) => c.isCountIn === true));

  // Cross into bar 0: count-in ends, bar 0 step 0 note fires at exact tCountStart + barDur!
  advanceAndTick(env, engine, tCountStart + 1.5, tCountStart + barDur + 0.15);
  assert.equal(state.metronome.countInActive, false);
  assert.equal(env.createdSources.length, sourcesBefore + 1);
  assert.ok(Math.abs(env.createdSources[sourcesBefore].startedAt - (tCountStart + barDur)) < 1e-5);
  assert.equal(clicks.filter((c) => c.isCountIn).length, 4);
  assert.ok(clicks.some((c) => !c.isCountIn && Math.abs(c.time - (tCountStart + barDur)) < 1e-5));

  engine.stop();
});

test('Four-scene CHAIN recording preserves cross-scene sustained Gate notes, cross-scene X/Y automation, auto-stops REC at chain end & loops PLAY, and safely overdubs T2', () => {
  const env = createMockAudioEnv(10.0);
  const state = createInitialState();
  state.bpm = 120;
  state.transportMode = 'CHAIN';
  setChainScenes(state, [0, 1, 2, 3]);

  const buf1 = makeAudioBuffer(4.0);
  const buf2 = makeAudioBuffer(0.5);
  storeSampleInSlot(state.soundbank, state.tracks, 0, 0, { buffer: buf1, name: 'Pad' });
  storeSampleInSlot(state.soundbank, state.tracks, 1, 1, { buffer: buf2, name: 'Lead' });
  assignSlotToTrack(state.soundbank, state.tracks, 1, 1);
  state.tracks[0].playbackMode = 'GATE';

  const trackDsp = createTrackDspEngine(env.audioCtxManager);
  const voiceEngine = createSampleVoiceEngine(env.audioCtxManager, {
    getBpm: () => state.bpm,
    isAudioEnabled: () => true,
    getTrackDestination: (t, ctx) => trackDsp.getTrackInputNode(t, ctx),
    setInterval: () => 1,
    clearInterval: () => {}
  });

  let chainRecFinishedCount = 0;
  const engine = createSequencerEngine({
    state,
    audioCtxManager: env.audioCtxManager,
    voiceEngine,
    trackDspEngine: trackDsp,
    onChainRecFinished: () => { chainRecFinishedCount++; },
    setInterval: () => 2,
    clearInterval: () => {}
  });

  const stepDur = getStepDurationSec(120); // 0.125s
  const barDur = 16 * stepDur;             // 2.0s
  const t0 = 10.0 + SEQ_START_LEAD_SEC;

  // Start CHAIN REC on T1 across SCN 01..04
  engine.setRecording(true);
  assert.equal(state.isPlaying, true);
  assert.equal(state.isRecording, true);
  assert.equal(state.currentScene, 0);

  // Hold a Gate chord from Bar 0 (SCN 01) step 8 -> Bar 2 (SCN 03) step 4 = 28 steps!
  advanceAndTick(env, engine, 10.0, t0 + 8.0 * stepDur);
  const recOn = engine.recordNoteOn('pad-hold', {
    trackIndex: 0,
    midiNotes: [60, 64, 67],
    isChordGroup: true
  });
  assert.equal(recOn.recorded, true);
  assert.equal(recOn.sceneIndex, 0);

  // Advance across SCN 02 -> SCN 03 step 4
  advanceAndTick(env, engine, t0 + 8.0 * stepDur, t0 + (32 + 4) * stepDur);
  assert.equal(state.currentScene, 2);
  const recOff = engine.recordNoteOff('pad-hold');
  assert.equal(recOff.updated, true);
  assert.ok(Math.abs(recOff.durationSteps - 28.0) < 0.05, `Expected ~28 steps multi-scene sustain, got ${recOff.durationSteps}`);

  // Also write cross-scene continuous X/Y automation across SCN 01 -> SCN 02
  setTrackAutomationPoints(state.scenes[0][0], [
    { pos: 0, x: -0.8, y: 0.2 },
    { pos: 15.9, x: 0.4, y: 0.6 }
  ]);
  setTrackAutomationPoints(state.scenes[1][0], [
    { pos: 0.0, x: 0.4, y: 0.6 },
    { pos: 15.9, x: 0.8, y: -0.4 }
  ]);

  // Advance through Bar 3 (SCN 04) and past chain end (4 * barDur)
  advanceAndTick(env, engine, t0 + 36 * stepDur, t0 + 4 * barDur + 0.1);
  assert.equal(chainRecFinishedCount, 1, 'CHAIN REC must auto-stop at final bar end');
  assert.equal(state.isRecording, false, 'REC must be OFF after chain end');
  assert.equal(state.isPlaying, true, 'PLAY must keep looping the chain');
  assert.equal(state.currentScene, 0, 'PLAY must loop seamlessly back to SCN 01');

  // Verify sustained Gate chord replays across SCN 01 -> SCN 02 -> SCN 03 without cutting at bar boundary!
  const sourcesBeforeReplay = env.createdSources.length;
  advanceAndTick(env, engine, t0 + 4 * barDur + 0.1, t0 + 4 * barDur + 9 * stepDur);
  const replayedVoices = env.createdSources.slice(sourcesBeforeReplay);
  assert.equal(replayedVoices.length, 3, 'All 3 chord tones must trigger on chain replay');
  const expectedStart = t0 + 4 * barDur + 8 * stepDur;
  const expectedReleaseEnd = expectedStart + 28 * stepDur + 0.018;
  assert.ok(
    Math.abs(replayedVoices[0].stoppedAt - expectedReleaseEnd) < 0.02,
    `Gate chord must sustain ~28 steps across 2 scene boundaries (stoppedAt=${replayedVoices[0].stoppedAt}, expected=${expectedReleaseEnd})`
  );

  // Verify cross-scene automation continuity near end of SCN 01 (pos 15.95) does NOT snap back to -0.8!
  const nearEndScn0 = engine.getEffectiveTrackXY(0, t0 + 4 * barDur + 15.95 * stepDur);
  assert.equal(nearEndScn0.source, 'auto');
  assert.ok(nearEndScn0.x > 0.35, `Expected continuous cross-scene value near +0.4, got ${nearEndScn0.x}`);

  // Overdub T2 on the same chain -> T1 notes & automation MUST stay 100% intact!
  engine.stop();
  env.advanceTimeTo(50.0);
  engine.setRecording(true);
  const t2Start = 50.0 + SEQ_START_LEAD_SEC;
  advanceAndTick(env, engine, 50.0, t2Start + 4 * stepDur);
  engine.recordNoteOn('lead-hit', { trackIndex: 1, midiNotes: [72] });
  advanceAndTick(env, engine, t2Start + 4 * stepDur, t2Start + 6 * stepDur);
  engine.recordNoteOff('lead-hit');

  assert.equal(state.scenes[0][0][8].events.length, 1, 'T1 chord event must remain intact after T2 overdub');
  assert.equal(state.scenes[0][1][4].events.length, 1, 'T2 note must be recorded in SCN 01');
  assert.equal(state.scenes[0][0][0].autoPoints.length, 1, 'T1 automation must remain intact after T2 overdub');

  engine.stop();
});

test('SONG playback plays repeated scene references in order and honors LOOP SONG vs STOP AT END', () => {
  const env = createMockAudioEnv(10.0);
  const state = createInitialState();
  state.bpm = 120;
  state.transportMode = 'SONG';

  const voiceEngine = createSampleVoiceEngine(env.audioCtxManager, {
    getBpm: () => state.bpm,
    isAudioEnabled: () => true,
    setInterval: () => 1,
    clearInterval: () => {}
  });
  const engine = createSequencerEngine({
    state,
    audioCtxManager: env.audioCtxManager,
    voiceEngine,
    setInterval: () => 2,
    clearInterval: () => {}
  });

  // Empty song refuses to start
  assert.equal(engine.start(), false);

  // Build Song: [SCN 01, SCN 01, SCN 03]
  songAddBlockOp(state, state.sceneUndo, 0);
  songAddBlockOp(state, state.sceneUndo, 0);
  songAddBlockOp(state, state.sceneUndo, 2);

  const barDur = 16 * getStepDurationSec(120); // 2.0s

  // 1. STOP AT END
  state.song.loopSong = false;
  const t0 = 10.0 + SEQ_START_LEAD_SEC;
  assert.equal(engine.start(), true);
  assert.equal(state.currentScene, 0);

  advanceAndTick(env, engine, 10.0, t0 + barDur + 0.1);
  assert.equal(state.song.playingBlockIndex, 1);
  assert.equal(state.currentScene, 0);

  advanceAndTick(env, engine, t0 + barDur + 0.1, t0 + 2 * barDur + 0.1);
  assert.equal(state.song.playingBlockIndex, 2);
  assert.equal(state.currentScene, 2);

  advanceAndTick(env, engine, t0 + 2 * barDur + 0.1, t0 + 3 * barDur + 0.05);
  assert.equal(state.isPlaying, false, 'SONG with STOP AT END must stop cleanly after final block');

  // 2. LOOP SONG wraps back to block 0
  state.song.loopSong = true;
  env.advanceTimeTo(30.0);
  const t1 = 30.0 + SEQ_START_LEAD_SEC;
  assert.equal(engine.start(), true);
  advanceAndTick(env, engine, 30.0, t1 + 3 * barDur + 0.1);
  assert.equal(state.isPlaying, true, 'SONG with LOOP SONG must keep playing');
  assert.equal(state.song.playingBlockIndex, 0);
  assert.equal(state.currentScene, 0);

  engine.stop();
});

test('Deterministic Full-Song Stereo WAV Export rejects empty song, includes all tracks/DSP/automation/tails, and excludes metronome', async () => {
  const state = createInitialState();
  state.bpm = 120;
  state.metronome.mode = 'ON'; // Even with metronome ON, WAV export MUST exclude it!

  // 1. Empty song -> clear actionable error, never invents export semantics
  const emptyPlan = buildSongRenderPlan(state);
  assert.equal(emptyPlan.ok, false);
  assert.equal(emptyPlan.reason, 'EMPTY_SONG');
  await assert.rejects(
    () => renderSongToWav(state),
    (err) => err instanceof SongExportError && err.code === 'EMPTY_SONG'
  );

  // 2. Populate 2 tracks + repeated song blocks [SCN 01, SCN 02] + long One-shot tail + X/Y automation
  const bufKick = makeAudioBuffer(0.4);
  const bufCrash = makeAudioBuffer(2.5); // Long ringing tail past song end!
  storeSampleInSlot(state.soundbank, state.tracks, 0, 0, { buffer: bufKick, name: 'Kick' });
  storeSampleInSlot(state.soundbank, state.tracks, 1, 1, { buffer: bufCrash, name: 'Crash' });
  assignSlotToTrack(state.soundbank, state.tracks, 1, 1);

  addEventToStep(state.scenes[0], 0, 0, { midiNotes: [60], onsetStep: 0 });
  addEventToStep(state.scenes[1], 1, 12, { midiNotes: [60], onsetStep: 12 }); // Fires 0.5s before end -> 2.0s tail!
  setTrackAutomationPoints(state.scenes[0][0], [
    { pos: 0, x: -0.7, y: 0.5 },
    { pos: 12, x: 0.6, y: -0.3 }
  ]);
  songAddBlockOp(state, state.sceneUndo, 0);
  songAddBlockOp(state, state.sceneUndo, 1);

  const plan = buildSongRenderPlan(state);
  assert.equal(plan.ok, true);
  assert.equal(plan.includesMetronome, false);
  assert.equal(plan.blockCount, 2);
  assert.ok(plan.tailSec >= 1.9, `Expected final tail >= 1.9s to preserve crash ringout, got ${plan.tailSec}`);

  // Run renderSongToWav with a mock OfflineAudioContext that forbids createOscillator
  let scheduledSourceCount = 0;
  let scheduledFilterRamps = 0;
  class MockOfflineAudioContext {
    constructor(channels, length, sampleRate) {
      this.numberOfChannels = channels;
      this.length = length;
      this.sampleRate = sampleRate;
      this.destination = { id: 'offline-dest' };
    }
    createOscillator() {
      throw new Error('Metronome or synthetic oscillators MUST NEVER appear in WAV export!');
    }
    createBufferSource() {
      scheduledSourceCount++;
      return {
        buffer: null,
        playbackRate: createMockParam(1),
        connect() {},
        start() {},
        stop() {}
      };
    }
    createGain() {
      return { gain: createMockParam(1), connect() {} };
    }
    createBiquadFilter() {
      const freq = createMockParam(20000);
      const origExp = freq.exponentialRampToValueAtTime.bind(freq);
      freq.exponentialRampToValueAtTime = (v, t) => { scheduledFilterRamps++; origExp(v, t); };
      return { type: 'lowpass', frequency: freq, Q: createMockParam(0.707), connect() {} };
    }
    createWaveShaper() {
      return { curve: null, oversample: 'none', connect() {} };
    }
    async startRendering() {
      const left = new Float32Array(this.length);
      const right = new Float32Array(this.length);
      for (let i = 0; i < Math.min(1000, this.length); i++) {
        left[i] = Math.sin(i * 0.05) * 0.3;
        right[i] = Math.cos(i * 0.05) * 0.3;
      }
      return {
        sampleRate: this.sampleRate,
        numberOfChannels: 2,
        length: this.length,
        duration: this.length / this.sampleRate,
        getChannelData: (c) => (c === 0 ? left : right)
      };
    }
  }

  const exported = await renderSongToWav(state, { OfflineAudioContextCtor: MockOfflineAudioContext });
  assert.equal(scheduledSourceCount, 2);
  assert.ok(scheduledFilterRamps > 0, 'Per-track DSP automation filter ramps must be scheduled offline');

  const header = parseWavHeader(exported.wavBytes);
  assert.equal(header.sampleRate, 44100);
  assert.equal(header.numChannels, 2);
  assert.equal(header.bitsPerSample, 16);
  assert.ok(header.durationSec >= plan.songCoreDurationSec + 1.9);
});
