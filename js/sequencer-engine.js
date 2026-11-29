/**
 * MiniMatik — Web Audio-Clock Lookahead Sequencer, Metronome, CHAIN & SONG Engine
 *
 * Pure, DOM-free scheduler driven strictly by AudioContext.currentTime.
 * Shares PR04's sampleVoiceEngine (no parallel voice manager, no oscillator fallback).
 *
 * Capabilities:
 * - Deterministic lookahead scheduling independent of DOM / Canvas frame rate
 * - Metronome OFF / REC / ON + optional 1-bar count-in on the Web Audio clock
 *   (delegates utility click synthesis to injected callback; never in soundbank/WAV)
 * - Three transport playback scopes:
 *     * LOOP  : single-scene 16-step loop + next-bar queued scene switching
 *     * CHAIN : fixed sequence of scenes; continuous multi-scene recording that
 *               stops REC at final bar and loops PLAY seamlessly; safe overdub
 *     * SONG  : reference-based Song Arrangement with LOOP SONG / STOP AT END
 * - Multi-scene sustained Gate note durations (up to 256 steps) & Q ON/OFF overdub
 * - Cross-scene continuous per-track X/Y Mutator automation replay
 * - Glitch-free live BPM changes without restarting from step 1
 */
import {
  STEP_COUNT,
  TRACK_COUNT,
  SCENE_COUNT,
  DEFAULT_EVENT_DURATION_STEPS,
  getStepDurationSec,
  normalizeOnsetStep,
  getOwningStepIndex,
  quantizeOnsetStep,
  clampDurationSteps,
  migrateStep,
  addEventToStep,
  updateEventInStep
} from './sequencer-model.js';

import {
  getAutomationScheduleWindow,
  evaluateTrackAutomationAt,
  trackHasAutomation
} from './mutate-automation.js';

export const SEQ_LOOKAHEAD_SEC = 0.08;
export const SEQ_SCHEDULER_INTERVAL_MS = 20;
export const SEQ_START_LEAD_SEC = 0.005;

const METRONOME_BEAT_STEPS = [0, 4, 8, 12];

export function createSequencerEngine({
  state,
  audioCtxManager,
  voiceEngine,
  trackDspEngine = null,
  isTrackLiveOverridden = () => false,
  onScheduleMetronomeClick = () => {},
  setInterval: setIntervalFn = (fn, ms) => setInterval(fn, ms),
  clearInterval: clearIntervalFn = (id) => clearInterval(id),
  onVisualStep = () => {},
  onSceneChanged = () => {},
  onRecordingUpdated = () => {},
  onChainRecFinished = () => {},
  onTransportChanged = () => {}
}) {
  let timerId = null;
  let currentBar = null; // { barIndex, startTime, endTime, stepDur, sceneIndex, isCountIn, mode, chainIndex, songBlockIndex, prevSceneIndex, nextSceneIndex, isFinalChainRecBar, stopAfterBar }
  let prevBar = null;
  let cursorStep = 0;    // Next unscheduled step position [0, 16] in currentBar
  let lastVisualStep = -1;
  let lastVisualBar = -1;
  let lastAudibleCountIn = false;
  let chainRecAutoStopScheduled = false;
  let chainRecAutoStopTime = null;
  let songEndScheduled = false;
  let songEndTime = null;
  const trackAutoReplayActive = new Array(TRACK_COUNT).fill(false);

  // Active live-recorded note handles keyed by pointerId / key id
  const activeRecordings = new Map();

  function getAudioTime() {
    if (!audioCtxManager) return null;
    try {
      const ctx = typeof audioCtxManager.getExistingContext === 'function'
        ? (audioCtxManager.getExistingContext() || audioCtxManager.getContext())
        : audioCtxManager.getContext();
      return ctx ? (ctx.currentTime || 0) : null;
    } catch (_) {
      return null;
    }
  }

  function ensureRunningContext() {
    if (!audioCtxManager) return null;
    try {
      const ctx = audioCtxManager.getContext();
      if (ctx && ctx.state === 'suspended' && typeof ctx.resume === 'function') {
        ctx.resume().catch(() => {});
      }
      return ctx;
    } catch (_) {
      return null;
    }
  }

  function getTransportMode() {
    const m = state.transportMode;
    return (m === 'CHAIN' || m === 'SONG') ? m : 'LOOP';
  }

  function getChainList() {
    const list = state.chain?.scenes;
    if (Array.isArray(list) && list.length > 0) {
      return list;
    }
    return [state.currentScene || 0];
  }

  function getSongBlocks() {
    const blocks = state.song?.blocks;
    return Array.isArray(blocks) ? blocks : [];
  }

  function getAudibleBarAt(now) {
    if (!currentBar) return null;
    if (prevBar && now < currentBar.startTime) {
      return prevBar;
    }
    return currentBar;
  }

  function getMusicalPositionAt(now) {
    const bar = getAudibleBarAt(now);
    if (!bar) {
      return {
        barIndex: 0,
        stepPos: state.currentStep || 0,
        totalSteps: state.currentStep || 0,
        sceneIndex: state.currentScene,
        stepDur: getStepDurationSec(state.bpm),
        isCountIn: false,
        mode: getTransportMode(),
        chainIndex: state.chain?.playingChainIndex || 0,
        songBlockIndex: state.song?.playingBlockIndex || 0
      };
    }
    const rawPos = (now - bar.startTime) / bar.stepDur;
    const stepPos = Math.max(0, Math.min(STEP_COUNT - 1e-6, rawPos));
    const totalSteps = bar.isCountIn ? -STEP_COUNT + stepPos : (bar.barIndex * STEP_COUNT + stepPos);
    return {
      barIndex: bar.barIndex,
      stepPos,
      totalSteps,
      sceneIndex: bar.sceneIndex,
      stepDur: bar.stepDur,
      isCountIn: Boolean(bar.isCountIn),
      mode: bar.mode,
      chainIndex: bar.chainIndex,
      songBlockIndex: bar.songBlockIndex
    };
  }

  function getTrackBaselineXY(trackIndex) {
    if (state.joystick?.springReturn !== false) {
      return { x: 0, y: 0 };
    }
    const entry = state.joystick?.trackLiveXY?.[trackIndex];
    return entry ? { x: entry.x || 0, y: entry.y || 0 } : { x: 0, y: 0 };
  }

  function getBarNeighborScenes(mode, sceneIndex, chainIndex, songBlockIndex) {
    if (mode === 'CHAIN') {
      const chain = getChainList();
      const len = chain.length;
      const prevIdx = (chainIndex - 1 + len) % len;
      const nextIdx = (chainIndex + 1) % len;
      return {
        prevSceneIndex: chain[prevIdx],
        nextSceneIndex: chain[nextIdx],
        crossScene: len > 1
      };
    }
    if (mode === 'SONG') {
      const blocks = getSongBlocks();
      const len = blocks.length;
      if (len <= 1) {
        return { prevSceneIndex: sceneIndex, nextSceneIndex: sceneIndex, crossScene: false };
      }
      const loopSong = Boolean(state.song?.loopSong ?? true);
      const prevSceneIndex = songBlockIndex > 0
        ? blocks[songBlockIndex - 1].sceneIndex
        : (loopSong ? blocks[len - 1].sceneIndex : null);
      const nextSceneIndex = songBlockIndex + 1 < len
        ? blocks[songBlockIndex + 1].sceneIndex
        : (loopSong ? blocks[0].sceneIndex : null);
      return {
        prevSceneIndex,
        nextSceneIndex,
        crossScene: true
      };
    }
    return {
      prevSceneIndex: sceneIndex,
      nextSceneIndex: sceneIndex,
      crossScene: false
    };
  }

  function getBarAutomationContext(bar, trackIndex) {
    if (!bar || !bar.crossScene) {
      return { prevTrackSteps: null, nextTrackSteps: null, crossScene: false };
    }
    const prevTrackSteps = (bar.prevSceneIndex !== null && bar.prevSceneIndex !== undefined)
      ? state.scenes[bar.prevSceneIndex]?.[trackIndex] || null
      : null;
    const nextTrackSteps = (bar.nextSceneIndex !== null && bar.nextSceneIndex !== undefined)
      ? state.scenes[bar.nextSceneIndex]?.[trackIndex] || null
      : null;
    return { prevTrackSteps, nextTrackSteps, crossScene: true };
  }

  function shouldPlayMetronomeForBar(bar) {
    if (!bar) return false;
    if (bar.isCountIn) return true;
    const mode = state.metronome?.mode || 'OFF';
    if (mode === 'ON') return true;
    if (mode === 'REC') {
      const recActiveForBar = state.isRecording && !(chainRecAutoStopScheduled && bar.startTime >= (chainRecAutoStopTime - 1e-6));
      return Boolean(recActiveForBar);
    }
    return false;
  }

  function scheduleMetronomeWindow(bar, windowStart, windowEnd) {
    if (!shouldPlayMetronomeForBar(bar)) return;
    for (let beat = 0; beat < METRONOME_BEAT_STEPS.length; beat++) {
      const beatStep = METRONOME_BEAT_STEPS[beat];
      if (beatStep >= windowStart && beatStep < windowEnd) {
        const audioTime = bar.startTime + beatStep * bar.stepDur;
        onScheduleMetronomeClick(audioTime, beat === 0, beat, Boolean(bar.isCountIn));
      }
    }
  }

  function scheduleTrackAutomationWindow(bar, trackIndex, windowStart, windowEnd) {
    if (!trackDspEngine || !bar || bar.isCountIn) return;
    if (isTrackLiveOverridden(trackIndex)) {
      trackAutoReplayActive[trackIndex] = false;
      return;
    }

    const scene = state.scenes[bar.sceneIndex];
    const trackSteps = scene?.[trackIndex];
    if (!trackSteps) return;

    const autoCtx = getBarAutomationContext(bar, trackIndex);
    const win = getAutomationScheduleWindow(trackSteps, windowStart, windowEnd, autoCtx);
    const startAudioTime = bar.startTime + windowStart * bar.stepDur;

    if (!win) {
      if (trackAutoReplayActive[trackIndex]) {
        const base = getTrackBaselineXY(trackIndex);
        trackDspEngine.scheduleTrackMutateAt(trackIndex, base.x, base.y, startAudioTime, { anchor: false });
        trackAutoReplayActive[trackIndex] = false;
      }
      return;
    }

    // Anchor or transition smoothly at the start of replay or bar boundary
    if (!trackAutoReplayActive[trackIndex] || windowStart <= 1e-6) {
      trackDspEngine.scheduleTrackMutateAt(
        trackIndex,
        win.startValue.x,
        win.startValue.y,
        startAudioTime,
        { anchor: !trackAutoReplayActive[trackIndex] && windowStart <= 1e-6 }
      );
    }

    for (let i = 0; i < win.points.length; i++) {
      const pt = win.points[i];
      const ptTime = bar.startTime + pt.pos * bar.stepDur;
      trackDspEngine.scheduleTrackMutateAt(trackIndex, pt.x, pt.y, ptTime, { anchor: false });
    }

    trackAutoReplayActive[trackIndex] = true;
  }

  function scheduleWindowInBar(bar, windowStart, windowEnd) {
    // 1. Utility Metronome click (OFF / REC / ON / 1-bar Count-In)
    scheduleMetronomeWindow(bar, windowStart, windowEnd);

    // During 1-bar count-in, do not trigger sequencer notes or DSP curves yet
    if (bar.isCountIn) return;

    const scene = state.scenes[bar.sceneIndex];
    if (!scene) return;

    const scheduledEvents = [];

    for (let t = 0; t < TRACK_COUNT; t++) {
      const trk = state.tracks[t];
      if (!trk || trk.muted) continue;

      const slot = trk.assignedSlot !== null ? state.soundbank[trk.assignedSlot] : null;
      const buffer = (slot && slot.loaded && slot.buffer) ? slot.buffer : null;
      if (!buffer) continue; // Real user samples only; empty/unassigned tracks stay silent

      const trackSteps = scene[t];
      if (!trackSteps) continue;

      const firstStep = Math.max(0, Math.floor(windowStart));
      const lastStep = Math.min(STEP_COUNT - 1, Math.floor(Math.max(windowStart, windowEnd - 1e-9)));

      for (let s = firstStep; s <= lastStep; s++) {
        const stepObj = migrateStep(trackSteps[s], s);
        if (!stepObj.events || stepObj.events.length === 0) continue;

        for (const ev of stepObj.events) {
          if (ev.onsetStep >= windowStart && ev.onsetStep < windowEnd) {
            if (ev._skipOnBar === bar.barIndex) {
              ev._skipOnBar = null;
              continue;
            }
            scheduledEvents.push({
              trackIndex: t,
              trk,
              buffer,
              ev,
              audioTime: bar.startTime + ev.onsetStep * bar.stepDur,
              durationSec: ev.durationSteps * bar.stepDur
            });
          }
        }
      }
    }

    // Sort chronologically so voice-cap stealing & Smart Chord Priority happen in exact musical order
    scheduledEvents.sort((a, b) => a.audioTime - b.audioTime);

    for (const item of scheduledEvents) {
      voiceEngine.triggerPerformance({
        trackIndex: item.trackIndex,
        buffer: item.buffer,
        midiNotes: item.ev.midiNotes,
        isChordGroup: item.ev.isChordGroup,
        playbackMode: item.trk.playbackMode,
        voiceMode: item.trk.voiceMode,
        strumEnabled: Boolean(item.ev.strumEnabled),
        strumMs: item.ev.strumMs,
        trackMuted: Boolean(item.trk.muted),
        startTime: item.audioTime,
        durationSec: item.durationSec,
        source: 'sequencer'
      });
    }

    // Schedule continuous X/Y automation on the Web Audio clock for all 7 tracks
    if (trackDspEngine) {
      for (let t = 0; t < TRACK_COUNT; t++) {
        scheduleTrackAutomationWindow(bar, t, windowStart, windowEnd);
      }
    }
  }

  function createBarDescriptor({
    barIndex,
    startTime,
    stepDur,
    sceneIndex,
    isCountIn = false,
    mode = 'LOOP',
    chainIndex = 0,
    songBlockIndex = 0
  }) {
    const neighbors = isCountIn
      ? { prevSceneIndex: null, nextSceneIndex: sceneIndex, crossScene: false }
      : getBarNeighborScenes(mode, sceneIndex, chainIndex, songBlockIndex);

    return {
      barIndex,
      startTime,
      endTime: startTime + STEP_COUNT * stepDur,
      stepDur,
      sceneIndex,
      isCountIn,
      mode,
      chainIndex,
      songBlockIndex,
      prevSceneIndex: neighbors.prevSceneIndex,
      nextSceneIndex: neighbors.nextSceneIndex,
      crossScene: neighbors.crossScene
    };
  }

  function buildNextBar(bar) {
    const nextStepDur = getStepDurationSec(state.bpm);
    const nextStart = bar.endTime;

    // Transition out of 1-bar Count-In directly into Bar 0!
    if (bar.isCountIn) {
      return createBarDescriptor({
        barIndex: 0,
        startTime: nextStart,
        stepDur: nextStepDur,
        sceneIndex: bar.sceneIndex,
        isCountIn: false,
        mode: bar.mode,
        chainIndex: bar.chainIndex,
        songBlockIndex: bar.songBlockIndex
      });
    }

    if (bar.mode === 'CHAIN') {
      const chain = getChainList();
      const atFinalChainBar = bar.chainIndex >= chain.length - 1;
      if (atFinalChainBar && state.isRecording && !chainRecAutoStopScheduled) {
        // Schedule REC auto-stop at exact end of final chain bar; PLAY continues looping!
        chainRecAutoStopScheduled = true;
        chainRecAutoStopTime = nextStart;
      }
      const nextChainIndex = (bar.chainIndex + 1) % chain.length;
      const nextScene = chain[nextChainIndex];
      return createBarDescriptor({
        barIndex: bar.barIndex + 1,
        startTime: nextStart,
        stepDur: nextStepDur,
        sceneIndex: nextScene,
        isCountIn: false,
        mode: 'CHAIN',
        chainIndex: nextChainIndex,
        songBlockIndex: 0
      });
    }

    if (bar.mode === 'SONG') {
      const blocks = getSongBlocks();
      if (blocks.length === 0) {
        songEndScheduled = true;
        songEndTime = nextStart;
        return null;
      }
      const nextBlockIdx = bar.songBlockIndex + 1;
      if (nextBlockIdx >= blocks.length) {
        if (state.song?.loopSong) {
          return createBarDescriptor({
            barIndex: bar.barIndex + 1,
            startTime: nextStart,
            stepDur: nextStepDur,
            sceneIndex: blocks[0].sceneIndex,
            isCountIn: false,
            mode: 'SONG',
            chainIndex: 0,
            songBlockIndex: 0
          });
        }
        // STOP AT END: do not schedule another bar
        songEndScheduled = true;
        songEndTime = nextStart;
        return null;
      }
      return createBarDescriptor({
        barIndex: bar.barIndex + 1,
        startTime: nextStart,
        stepDur: nextStepDur,
        sceneIndex: blocks[nextBlockIdx].sceneIndex,
        isCountIn: false,
        mode: 'SONG',
        chainIndex: 0,
        songBlockIndex: nextBlockIdx
      });
    }

    // LOOP mode: existing PR05/PR06 single-scene behavior with next-bar queuedScene
    let nextScene = bar.sceneIndex;
    if (state.queuedScene !== null && Number.isInteger(state.queuedScene)) {
      nextScene = ((state.queuedScene % SCENE_COUNT) + SCENE_COUNT) % SCENE_COUNT;
      state.queuedScene = null;
      if (typeof voiceEngine.cancelFutureVoices === 'function') {
        voiceEngine.cancelFutureVoices(bar.endTime, { source: 'sequencer' });
      }
      if (trackDspEngine && typeof trackDspEngine.cancelFutureAutomation === 'function') {
        trackDspEngine.cancelFutureAutomation(bar.endTime);
      }
    }

    return createBarDescriptor({
      barIndex: bar.barIndex + 1,
      startTime: nextStart,
      stepDur: nextStepDur,
      sceneIndex: nextScene,
      isCountIn: false,
      mode: 'LOOP',
      chainIndex: 0,
      songBlockIndex: 0
    });
  }

  function tick() {
    if (!state.isPlaying || !currentBar) return;

    const now = getAudioTime();
    if (now === null) return;

    // Handle STOP AT END in SONG mode once audible clock reaches song end
    if (songEndScheduled && songEndTime !== null && now >= songEndTime - 1e-4) {
      stop(true);
      return;
    }

    // Handle CHAIN REC auto-stop at the exact audible end of final chain bar (PLAY continues looping!)
    if (chainRecAutoStopScheduled && chainRecAutoStopTime !== null && now >= chainRecAutoStopTime - 1e-4) {
      chainRecAutoStopScheduled = false;
      chainRecAutoStopTime = null;
      finalizeAllActiveRecordings(now);
      if (state.isRecording) {
        state.isRecording = false;
        onChainRecFinished();
        onTransportChanged({ isPlaying: state.isPlaying, isRecording: false });
      }
    }

    const horizon = now + SEQ_LOOKAHEAD_SEC;

    // 1. Schedule all events in [cursorStep, horizon] across bar boundaries
    let guard = 0;
    while (guard++ < 8) {
      if (songEndScheduled) break;
      const nextCursorTime = currentBar.startTime + cursorStep * currentBar.stepDur;
      if (nextCursorTime > horizon + 1e-9) {
        break;
      }

      const rawEnd = (horizon - currentBar.startTime) / currentBar.stepDur;
      const windowEnd = Math.min(STEP_COUNT, rawEnd);

      if (windowEnd > cursorStep + 1e-9) {
        scheduleWindowInBar(currentBar, cursorStep, windowEnd);
        cursorStep = windowEnd;
      } else if (cursorStep === 0 && currentBar.startTime <= horizon + 1e-9) {
        // Ensure exact step 0 onset is scheduled when horizon lands right on barStartTime
        const tinyEnd = 1e-6;
        scheduleWindowInBar(currentBar, 0, tinyEnd);
        cursorStep = tinyEnd;
      }

      // Check if lookahead has reached/crossed the end of this 16-step bar
      if (horizon >= currentBar.endTime - 1e-9 && cursorStep >= STEP_COUNT - 1e-9) {
        const nextBar = buildNextBar(currentBar);
        if (!nextBar) {
          break;
        }
        prevBar = currentBar;
        currentBar = nextBar;
        cursorStep = 0;
      } else {
        break;
      }
    }

    // 2. Sync audible visual playhead, count-in state, chain/song position & scene indicator to `now`
    const audibleBar = getAudibleBarAt(now);
    if (audibleBar) {
      const isCountInNow = Boolean(audibleBar.isCountIn);
      const rawStep = Math.floor((now - audibleBar.startTime) / audibleBar.stepDur);
      const audibleStep = Math.max(0, Math.min(STEP_COUNT - 1, rawStep));

      if (state.metronome) {
        state.metronome.countInActive = isCountInNow;
        state.metronome.countInBeat = isCountInNow ? Math.floor(audibleStep / 4) : 0;
      }

      if (audibleBar.mode === 'CHAIN' && state.chain) {
        state.chain.playingChainIndex = audibleBar.chainIndex;
      } else if (audibleBar.mode === 'SONG' && state.song) {
        state.song.playingBlockIndex = audibleBar.songBlockIndex;
      }

      const sceneChanged = state.currentScene !== audibleBar.sceneIndex;
      const exitedCountIn = lastAudibleCountIn && !isCountInNow;
      lastAudibleCountIn = isCountInNow;

      if (sceneChanged) {
        state.currentScene = audibleBar.sceneIndex;
        onSceneChanged(audibleBar.sceneIndex);
      } else if (exitedCountIn) {
        onTransportChanged({ isPlaying: state.isPlaying, isRecording: state.isRecording });
      }

      if (audibleStep !== lastVisualStep || audibleBar.barIndex !== lastVisualBar) {
        lastVisualStep = audibleStep;
        lastVisualBar = audibleBar.barIndex;
        state.currentStep = audibleStep;
        onVisualStep({
          stepIndex: audibleStep,
          sceneIndex: audibleBar.sceneIndex,
          barIndex: audibleBar.barIndex,
          isCountIn: isCountInNow,
          countInBeat: isCountInNow ? Math.floor(audibleStep / 4) : 0
        });
      }
    }
  }

  function start({ record = false, modeOverride = null } = {}) {
    stop(false);
    const mode = modeOverride || getTransportMode();
    if (mode === 'SONG') {
      const blocks = getSongBlocks();
      if (blocks.length === 0) {
        return false;
      }
    }

    const ctx = ensureRunningContext();
    const now = ctx ? (ctx.currentTime || 0) : 0;
    const stepDur = getStepDurationSec(state.bpm);
    const startTime = now + SEQ_START_LEAD_SEC;

    let initialScene = state.currentScene;
    let initialChainIndex = 0;
    let initialSongBlockIndex = 0;

    if (mode === 'CHAIN') {
      const chain = getChainList();
      initialScene = chain[0];
      initialChainIndex = 0;
      state.currentScene = initialScene;
      if (state.chain) state.chain.playingChainIndex = 0;
    } else if (mode === 'SONG') {
      const blocks = getSongBlocks();
      initialScene = blocks[0].sceneIndex;
      initialSongBlockIndex = 0;
      state.currentScene = initialScene;
      if (state.song) state.song.playingBlockIndex = 0;
    }

    const useCountIn = Boolean(record && state.metronome?.countIn);

    state.isPlaying = true;
    state.isRecording = Boolean(record);
    state.currentStep = 0;
    lastVisualStep = -1;
    lastVisualBar = -999;
    lastAudibleCountIn = useCountIn;
    chainRecAutoStopScheduled = false;
    chainRecAutoStopTime = null;
    songEndScheduled = false;
    songEndTime = null;
    trackAutoReplayActive.fill(false);

    if (state.metronome) {
      state.metronome.countInActive = useCountIn;
      state.metronome.countInBeat = 0;
    }
    if (trackDspEngine && typeof trackDspEngine.cancelFutureAutomation === 'function') {
      trackDspEngine.cancelFutureAutomation(now);
    }

    prevBar = null;
    currentBar = createBarDescriptor({
      barIndex: useCountIn ? -1 : 0,
      startTime,
      stepDur,
      sceneIndex: initialScene,
      isCountIn: useCountIn,
      mode,
      chainIndex: initialChainIndex,
      songBlockIndex: initialSongBlockIndex
    });
    cursorStep = 0;

    tick();
    timerId = setIntervalFn(tick, SEQ_SCHEDULER_INTERVAL_MS);
    onTransportChanged({ isPlaying: true, isRecording: state.isRecording });
    return true;
  }

  function stop(resetStep = true) {
    finalizeAllActiveRecordings();

    if (timerId !== null) {
      clearIntervalFn(timerId);
      timerId = null;
    }

    const now = getAudioTime();
    const wasPlaying = state.isPlaying;
    state.isPlaying = false;
    state.isRecording = false;
    state.queuedScene = null;
    currentBar = null;
    prevBar = null;
    cursorStep = 0;
    lastVisualStep = -1;
    lastVisualBar = -1;
    lastAudibleCountIn = false;
    chainRecAutoStopScheduled = false;
    chainRecAutoStopTime = null;
    songEndScheduled = false;
    songEndTime = null;
    trackAutoReplayActive.fill(false);

    if (state.metronome) {
      state.metronome.countInActive = false;
      state.metronome.countInBeat = 0;
    }

    if (trackDspEngine) {
      if (typeof trackDspEngine.cancelFutureAutomation === 'function') {
        trackDspEngine.cancelFutureAutomation(now ?? 0);
      }
      if (wasPlaying) {
        for (let t = 0; t < TRACK_COUNT; t++) {
          if (isTrackLiveOverridden(t)) continue;
          const base = getTrackBaselineXY(t);
          trackDspEngine.setTrackMutateImmediate(t, base.x, base.y);
        }
      }
    }

    if (resetStep) {
      state.currentStep = 0;
      if (state.chain) state.chain.playingChainIndex = 0;
      if (state.song) state.song.playingBlockIndex = 0;
    }

    if (wasPlaying) {
      onTransportChanged({ isPlaying: false, isRecording: false });
    }
  }

  function setRecording(enabled) {
    const next = Boolean(enabled);
    if (!next) {
      finalizeAllActiveRecordings();
      chainRecAutoStopScheduled = false;
      chainRecAutoStopTime = null;
    }
    if (next && !state.isPlaying) {
      // Starting REC from stopped: honors optional 1-bar count-in and CHAIN/LOOP mode
      const started = start({ record: true });
      if (!started) {
        state.isRecording = false;
        return false;
      }
      return state.isRecording;
    }
    state.isRecording = next;
    onTransportChanged({ isPlaying: state.isPlaying, isRecording: state.isRecording });
    return state.isRecording;
  }

  function setQuantize(enabled) {
    state.quantizeEnabled = Boolean(enabled);
    return state.quantizeEnabled;
  }

  function setMetronomeMode(mode) {
    if (mode === 'OFF' || mode === 'REC' || mode === 'ON') {
      if (state.metronome) state.metronome.mode = mode;
    }
    return state.metronome?.mode || 'OFF';
  }

  function setCountIn(enabled) {
    if (state.metronome) {
      state.metronome.countIn = Boolean(enabled);
    }
    return Boolean(state.metronome?.countIn);
  }

  function setTransportMode(mode) {
    if (mode !== 'LOOP' && mode !== 'CHAIN' && mode !== 'SONG') return state.transportMode;
    if (state.transportMode === mode) return mode;
    const wasPlaying = state.isPlaying;
    if (wasPlaying) {
      stop(true);
    }
    state.transportMode = mode;
    state.queuedScene = null;
    onTransportChanged({ isPlaying: state.isPlaying, isRecording: state.isRecording });
    return mode;
  }

  /**
   * Requests a scene switch:
   * - While stopped: immediate switch, clears queuedScene.
   * - While playing in LOOP mode: queues the scene for the next bar boundary (step 16 -> 1).
   *   Selecting the currently playing scene clears any queued scene.
   */
  function requestSceneChange(targetSceneIndex) {
    const normalized = ((Math.floor(targetSceneIndex) % SCENE_COUNT) + SCENE_COUNT) % SCENE_COUNT;
    if (!state.isPlaying) {
      state.currentScene = normalized;
      state.queuedScene = null;
      onSceneChanged(normalized);
      return { immediate: true, currentScene: normalized, queuedScene: null };
    }

    if (getTransportMode() !== 'LOOP') {
      // In CHAIN / SONG mode, transport drives scene progression; do not scramble active playback
      return { immediate: false, currentScene: state.currentScene, queuedScene: null };
    }

    if (normalized === state.currentScene) {
      state.queuedScene = null;
    } else {
      state.queuedScene = normalized;
    }
    onSceneChanged(state.currentScene);
    return { immediate: false, currentScene: state.currentScene, queuedScene: state.queuedScene };
  }

  /**
   * Adjusts BPM smoothly while playing without restarting from step 1.
   */
  function updateBpm(newBpm) {
    const clamped = Math.max(60, Math.min(200, Math.round(Number(newBpm) || 120)));
    state.bpm = clamped;

    if (!state.isPlaying || !currentBar) {
      return clamped;
    }

    const now = getAudioTime();
    if (now === null) return clamped;

    const audibleBar = getAudibleBarAt(now);
    const pos = getMusicalPositionAt(now);
    const newStepDur = getStepDurationSec(clamped);

    // Cancel future scheduled sequencer events and DSP automation, then re-anchor at `now`
    const cutoff = now + 0.002;
    if (typeof voiceEngine.cancelFutureVoices === 'function') {
      voiceEngine.cancelFutureVoices(cutoff, { source: 'sequencer' });
    }
    if (trackDspEngine && typeof trackDspEngine.cancelFutureAutomation === 'function') {
      trackDspEngine.cancelFutureAutomation(cutoff);
    }
    trackAutoReplayActive.fill(false);

    const reanchoredStart = now - pos.stepPos * newStepDur;
    currentBar = createBarDescriptor({
      barIndex: audibleBar.barIndex,
      startTime: reanchoredStart,
      stepDur: newStepDur,
      sceneIndex: audibleBar.sceneIndex,
      isCountIn: audibleBar.isCountIn,
      mode: audibleBar.mode,
      chainIndex: audibleBar.chainIndex,
      songBlockIndex: audibleBar.songBlockIndex
    });
    prevBar = null;
    if (chainRecAutoStopScheduled) {
      // Recompute chain rec auto-stop if we were already on the final bar
      const chain = getChainList();
      if (audibleBar.mode === 'CHAIN' && audibleBar.chainIndex >= chain.length - 1) {
        chainRecAutoStopTime = currentBar.endTime;
      } else {
        chainRecAutoStopScheduled = false;
        chainRecAutoStopTime = null;
      }
    }
    if (songEndScheduled) {
      songEndTime = currentBar.endTime;
    }
    cursorStep = Math.min(STEP_COUNT, pos.stepPos + (0.002 / newStepDur));

    tick();
    return clamped;
  }

  /**
   * Captures a live note/chord onset during REC (continuous overdub, Q ON/OFF).
   * Never overwrites or deduplicates existing events.
   * Honors 1-bar count-in (ignores hits before beat 4.5, snaps late beat 4.5+ into bar 0 step 0).
   */
  function recordNoteOn(recordKey, {
    trackIndex,
    midiNotes,
    isChordGroup = false,
    strumEnabled = false,
    strumMs
  } = {}) {
    if (!state.isRecording) {
      return { recorded: false, reason: 'NOT_RECORDING' };
    }
    if (!Array.isArray(midiNotes) || midiNotes.length === 0) {
      return { recorded: false, reason: 'NO_NOTES' };
    }

    const now = getAudioTime();
    const isClockActive = state.isPlaying && currentBar !== null && now !== null;
    const pos = isClockActive
      ? getMusicalPositionAt(now)
      : {
          barIndex: 0,
          stepPos: state.currentStep || 0,
          totalSteps: state.currentStep || 0,
          sceneIndex: state.currentScene,
          stepDur: getStepDurationSec(state.bpm),
          isCountIn: false,
          mode: getTransportMode(),
          chainIndex: 0,
          songBlockIndex: 0
        };

    // During 1-bar count-in: ignore hits until the tiny pickup window right before bar 0 downbeat
    let targetSceneIndex = pos.sceneIndex;
    let onsetStep;
    let owningStep;
    let skipOnBar = -1;
    let startTotalSteps = pos.totalSteps;

    if (pos.isCountIn) {
      if (state.quantizeEnabled && pos.stepPos >= STEP_COUNT - 0.5) {
        // Early downbeat pickup during last half-16th of count-in snaps cleanly to bar 0 step 0!
        onsetStep = 0;
        owningStep = 0;
        skipOnBar = 0;
        startTotalSteps = 0;
      } else {
        return { recorded: false, reason: 'COUNT_IN' };
      }
    } else if (state.quantizeEnabled) {
      const q = quantizeOnsetStep(pos.stepPos);
      onsetStep = q.onsetStep;
      owningStep = q.owningStep;
      if (isClockActive) {
        if (q.wrapped) {
          skipOnBar = pos.barIndex + 1;
          // In CHAIN mode, wrapping step 15.5+ -> step 0 targets the NEXT scene in the chain!
          if (pos.mode === 'CHAIN') {
            const chain = getChainList();
            const nextChainIdx = (pos.chainIndex + 1) % chain.length;
            targetSceneIndex = chain[nextChainIdx];
          }
        } else if (onsetStep >= pos.stepPos) {
          skipOnBar = pos.barIndex;
        }
      }
    } else {
      onsetStep = normalizeOnsetStep(pos.stepPos);
      owningStep = getOwningStepIndex(onsetStep);
      if (isClockActive) {
        skipOnBar = pos.barIndex;
      }
    }

    const ev = addEventToStep(state.scenes[targetSceneIndex], trackIndex, owningStep, {
      midiNotes: [...midiNotes],
      onsetStep,
      durationSteps: DEFAULT_EVENT_DURATION_STEPS,
      isChordGroup: Boolean(isChordGroup),
      strumEnabled: Boolean(strumEnabled),
      strumMs
    });

    if (skipOnBar >= 0) {
      ev._skipOnBar = skipOnBar;
    }

    if (recordKey != null && isClockActive) {
      activeRecordings.set(recordKey, {
        sceneIndex: targetSceneIndex,
        trackIndex,
        stepIdx: owningStep,
        eventId: ev.id,
        startTime: now,
        startTotalSteps,
        stepDur: pos.stepDur
      });
    }

    onRecordingUpdated({ sceneIndex: targetSceneIndex, trackIndex, stepIdx: owningStep, event: ev });
    return {
      recorded: true,
      event: ev,
      sceneIndex: targetSceneIndex,
      stepIdx: owningStep
    };
  }

  /**
   * Captures live note-off and stores exact musical duration (in steps) on the recorded event.
   * Works cleanly across multi-scene CHAIN boundaries, loop boundaries, and live BPM changes!
   */
  function recordNoteOff(recordKey, atAudioTime = null) {
    if (recordKey == null) return { updated: false };
    const rec = activeRecordings.get(recordKey);
    if (!rec) return { updated: false };
    activeRecordings.delete(recordKey);

    const now = Number.isFinite(atAudioTime) ? atAudioTime : getAudioTime();
    if (now === null) return { updated: false };

    let heldSteps;
    if (state.isPlaying && currentBar) {
      const endPos = getMusicalPositionAt(now);
      heldSteps = Math.max(0, endPos.totalSteps - rec.startTotalSteps);
    } else {
      const heldSec = Math.max(0, now - rec.startTime);
      heldSteps = heldSec / rec.stepDur;
    }
    const durationSteps = clampDurationSteps(heldSteps);

    const updated = updateEventInStep(
      state.scenes[rec.sceneIndex],
      rec.trackIndex,
      rec.stepIdx,
      rec.eventId,
      { durationSteps }
    );

    if (updated) {
      onRecordingUpdated({
        sceneIndex: rec.sceneIndex,
        trackIndex: rec.trackIndex,
        stepIdx: rec.stepIdx,
        event: updated
      });
    }

    return {
      updated: Boolean(updated),
      durationSteps,
      eventId: rec.eventId
    };
  }

  function finalizeAllActiveRecordings(atAudioTime = null) {
    for (const key of Array.from(activeRecordings.keys())) {
      recordNoteOff(key, atAudioTime);
    }
  }

  function getCurrentAudioPosition() {
    const now = getAudioTime();
    if (!state.isPlaying || !currentBar || now === null) {
      return {
        isPlaying: false,
        audioTime: now,
        barIndex: 0,
        stepPos: state.currentStep || 0,
        totalSteps: state.currentStep || 0,
        sceneIndex: state.currentScene,
        stepDur: getStepDurationSec(state.bpm),
        isCountIn: false,
        mode: getTransportMode(),
        chainIndex: state.chain?.playingChainIndex || 0,
        songBlockIndex: state.song?.playingBlockIndex || 0
      };
    }
    const pos = getMusicalPositionAt(now);
    return {
      isPlaying: true,
      audioTime: now,
      ...pos
    };
  }

  /**
   * Evaluates the effective X/Y coordinates for `trackIndex` at current audio time:
   * - If actively overridden by live touch/spring return: live coordinates.
   * - If playing and track has recorded continuous automation: interpolated curve value
   *   (with cross-scene continuity in CHAIN / SONG modes).
   * - Otherwise: track's latched HOLD baseline or neutral (0, 0) in SPRING mode.
   */
  function getEffectiveTrackXY(trackIndex, atAudioTime = null) {
    if (!Number.isInteger(trackIndex) || trackIndex < 0 || trackIndex >= TRACK_COUNT) {
      return { x: 0, y: 0, source: 'neutral' };
    }
    if (isTrackLiveOverridden(trackIndex)) {
      const live = state.joystick?.trackLiveXY?.[trackIndex] || { x: state.joystick?.x || 0, y: state.joystick?.y || 0 };
      return { x: live.x, y: live.y, source: 'live' };
    }
    if (state.isPlaying && currentBar) {
      const now = Number.isFinite(atAudioTime) ? atAudioTime : getAudioTime();
      if (now !== null) {
        const audibleBar = getAudibleBarAt(now);
        if (audibleBar && !audibleBar.isCountIn) {
          const pos = getMusicalPositionAt(now);
          const trackSteps = state.scenes[pos.sceneIndex]?.[trackIndex];
          const autoCtx = getBarAutomationContext(audibleBar, trackIndex);
          const evaluated = evaluateTrackAutomationAt(trackSteps, pos.stepPos, autoCtx);
          if (evaluated) {
            return { x: evaluated.x, y: evaluated.y, source: 'auto' };
          }
        }
      }
    }
    const base = getTrackBaselineXY(trackIndex);
    const isNonZero = Math.abs(base.x) > 0.001 || Math.abs(base.y) > 0.001;
    return { x: base.x, y: base.y, source: isNonZero ? 'hold' : 'neutral' };
  }

  /**
   * Smoothly hands DSP control back to recorded automation (or track baseline)
   * after live touch-write ends or CLR AUTO executes during playback.
   */
  function resyncTrackAutomation(trackIndex) {
    if (!trackDspEngine || !Number.isInteger(trackIndex) || trackIndex < 0 || trackIndex >= TRACK_COUNT) {
      return;
    }
    const now = getAudioTime();
    if (typeof trackDspEngine.cancelFutureAutomation === 'function') {
      trackDspEngine.cancelFutureAutomation(now ?? 0, trackIndex);
    }
    trackAutoReplayActive[trackIndex] = false;

    if (!state.isPlaying || !currentBar || now === null) {
      const base = getTrackBaselineXY(trackIndex);
      trackDspEngine.setTrackMutateImmediate(trackIndex, base.x, base.y);
      return;
    }

    const audibleBar = getAudibleBarAt(now);
    if (!audibleBar || audibleBar.isCountIn) {
      const base = getTrackBaselineXY(trackIndex);
      trackDspEngine.setTrackMutateImmediate(trackIndex, base.x, base.y, 0.015);
      return;
    }

    const pos = getMusicalPositionAt(now);
    const trackSteps = state.scenes[pos.sceneIndex]?.[trackIndex];
    const hasAuto = trackHasAutomation(trackSteps);

    if (hasAuto) {
      const autoCtx = getBarAutomationContext(audibleBar, trackIndex);
      const val = evaluateTrackAutomationAt(trackSteps, pos.stepPos, autoCtx);
      if (val) {
        trackDspEngine.setTrackMutateImmediate(trackIndex, val.x, val.y, 0.015);
      }
      // Schedule remaining automation inside the already-elapsed lookahead span
      const aheadEnd = (audibleBar === currentBar) ? cursorStep : STEP_COUNT;
      if (aheadEnd > pos.stepPos + 1e-4) {
        scheduleTrackAutomationWindow(audibleBar, trackIndex, pos.stepPos, aheadEnd);
      }
      if (audibleBar !== currentBar && cursorStep > 1e-4) {
        scheduleTrackAutomationWindow(currentBar, trackIndex, 0, cursorStep);
      }
      trackAutoReplayActive[trackIndex] = true;
    } else {
      const base = getTrackBaselineXY(trackIndex);
      trackDspEngine.setTrackMutateImmediate(trackIndex, base.x, base.y, 0.015);
    }
  }

  function getDebugState() {
    return {
      isPlaying: state.isPlaying,
      isRecording: state.isRecording,
      transportMode: getTransportMode(),
      quantizeEnabled: state.quantizeEnabled,
      metronome: state.metronome ? { ...state.metronome } : null,
      currentScene: state.currentScene,
      queuedScene: state.queuedScene,
      currentStep: state.currentStep,
      currentBar: currentBar ? { ...currentBar } : null,
      cursorStep,
      activeRecordingCount: activeRecordings.size,
      trackAutoReplayActive: [...trackAutoReplayActive]
    };
  }

  function dispose() {
    stop(true);
  }

  return {
    start,
    stop,
    tick,
    setRecording,
    setQuantize,
    setMetronomeMode,
    setCountIn,
    setTransportMode,
    requestSceneChange,
    updateBpm,
    recordNoteOn,
    recordNoteOff,
    finalizeAllActiveRecordings,
    getMusicalPositionAt,
    getCurrentAudioPosition,
    getEffectiveTrackXY,
    resyncTrackAutomation,
    getDebugState,
    dispose
  };
}
