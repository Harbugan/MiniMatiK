/**
 * MiniMatik — Mode 04 Mutate & Persistent Analog X/Y Joystick (Right Control Surface)
 *
 * PR06 Per-Track Real-Time Mutator DSP & Continuous Touch-Write Automation:
 * - Approved fixed mapping: X = Filter (LPF <-> OPEN <-> HPF), Y = Drive / Bitcrush.
 * - Drives only the active track's isolated Web Audio DSP chain during live touch;
 *   unrelated tracks and the master mix are never mutated.
 * - Captures continuous loop-relative time-stamped X/Y gestures during PLAY + REC
 *   with touch-write overdub (replacing only actively manipulated intervals, including
 *   step 16 -> 1 wraparound, while preserving untouched automation and all note events).
 * - SPRING returns live stick to center (and records the return gesture when REC is active);
 *   HOLD latches live position without fabricating extra motion after release.
 * - During playback, recorded curves remain authoritative whenever the user is not
 *   actively manipulating the joystick; live touch overrides smoothly and hands back cleanly.
 */
import { state, markProjectDirty } from './state.js';
import { playClick, ensureAudioCtx, trackDspEngine } from './audio.js';
import { updateAllHUD, syncLiveJoystickReadout, syncLiveAutoStep } from './display.js';
import {
  clampUnitCircle,
  trackHasAutomation,
  clearTrackAutomationCurve,
  beginTouchWriteSession,
  updateTouchWriteSession
} from './mutate-automation.js';

export const SPRING_RETURN_DURATION_MS = 85;
const SPRING_RETURN_TICK_MS = 16;
const TOUCH_WRITE_HEARTBEAT_MS = 20;

let joystickWell = null;
let joystickCap = null;
let activeJoystickPointerId = null;
let dragWellRect = null;

// Active touch-write overdub session & timers
let touchWriteSession = null; // { sceneIndex, trackIndex, session }
let touchWriteHeartbeatId = null;
let springReturnTimerId = null;

// Callbacks injected by app.js (keeps dependency graph strictly acyclic)
let onAutoStepRecordedCb = null;
let onAutomationClearedCb = null;
let getClockPositionCb = null;
let getEffectiveTrackXYCb = null;
let onTrackDspHandoffCb = null;

/**
 * Updates only the visual joystick cap position and passive left-display readout
 * (used for both live dragging and smooth replay visualization).
 */
export function setJoystickVisual(nx, ny, { syncReadout = true } = {}) {
  const clamped = clampUnitCircle(nx, ny);
  state.joystick.x = clamped.x;
  state.joystick.y = clamped.y;

  const cap = joystickCap || document.getElementById('joystickCap');
  if (cap) {
    const maxTravelPx = 18;
    const transform = `translate(${(clamped.x * maxTravelPx).toFixed(1)}px, ${(-clamped.y * maxTravelPx).toFixed(1)}px)`;
    if (cap.style.transform !== transform) {
      cap.style.transform = transform;
    }
  }

  if (syncReadout) {
    syncLiveJoystickReadout(clamped.x, clamped.y);
  }
  return clamped;
}

/**
 * Sets joystick position for the active track, updating per-track live baseline,
 * per-track Web Audio DSP, cap transform, and lightweight readout.
 */
export function setJoystickPosition(nx, ny, { applyDsp = true, trackIndex = state.activeTrack } = {}) {
  const clamped = setJoystickVisual(nx, ny, { syncReadout: true });
  if (state.joystick.trackLiveXY && state.joystick.trackLiveXY[trackIndex]) {
    state.joystick.trackLiveXY[trackIndex].x = clamped.x;
    state.joystick.trackLiveXY[trackIndex].y = clamped.y;
  }
  if (applyDsp && state.audioEnabled) {
    trackDspEngine.setTrackMutateImmediate(trackIndex, clamped.x, clamped.y);
  }
  return clamped;
}

/**
 * Returns true when `trackIndex` is currently overridden by live touch or SPRING return.
 */
export function isTrackLiveOverridden(trackIndex) {
  return (state.joystick.isDragging || state.joystick.springReturning)
    && state.joystick.liveOverrideTrack === trackIndex;
}

function stopTouchWriteHeartbeat() {
  if (touchWriteHeartbeatId !== null) {
    clearInterval(touchWriteHeartbeatId);
    touchWriteHeartbeatId = null;
  }
}

function cancelSpringReturn() {
  if (springReturnTimerId !== null) {
    clearInterval(springReturnTimerId);
    springReturnTimerId = null;
  }
  state.joystick.springReturning = false;
}

function getClockPos() {
  if (typeof getClockPositionCb === 'function') {
    return getClockPositionCb();
  }
  return {
    isPlaying: state.isPlaying,
    stepPos: state.currentStep || 0,
    sceneIndex: state.currentScene
  };
}

function notifyChangedSteps(changedSteps) {
  if (!changedSteps || changedSteps.size === 0) return;
  for (const stepIdx of changedSteps) {
    syncLiveAutoStep(stepIdx, true);
    if (typeof onAutoStepRecordedCb === 'function') {
      onAutoStepRecordedCb(stepIdx);
    }
  }
}

function startTouchWriteAt(nx, ny, trackIndex = state.activeTrack, { explicitStepPos = null } = {}) {
  const pos = getClockPos();
  if (!pos.isPlaying || !state.isRecording || pos.isCountIn) return null;
  const trackSteps = state.scenes[pos.sceneIndex]?.[trackIndex];
  if (!trackSteps) return null;

  const startPos = Number.isFinite(explicitStepPos) ? explicitStepPos : pos.stepPos;
  const session = beginTouchWriteSession(trackSteps, startPos, nx, ny);
  touchWriteSession = {
    sceneIndex: pos.sceneIndex,
    trackIndex,
    session
  };

  markProjectDirty();
  notifyChangedSteps(session.changedSteps);

  stopTouchWriteHeartbeat();
  touchWriteHeartbeatId = setInterval(() => {
    if (!state.joystick.isDragging || !state.isPlaying || !state.isRecording) {
      stopTouchWriteHeartbeat();
      return;
    }
    recordTouchWritePoint(state.joystick.x, state.joystick.y, false);
  }, TOUCH_WRITE_HEARTBEAT_MS);

  return touchWriteSession;
}

function recordTouchWritePoint(nx, ny, force = false) {
  if (!state.isPlaying || !state.isRecording) {
    stopTouchWriteHeartbeat();
    touchWriteSession = null;
    return null;
  }

  const pos = getClockPos();
  if (!pos.isPlaying || pos.isCountIn) return null;

  const targetTrack = state.joystick.liveOverrideTrack ?? state.activeTrack;

  // Handle mid-drag scene transition (CHAIN / queued next-bar) cleanly with exact boundary continuity
  if (!touchWriteSession || touchWriteSession.trackIndex !== targetTrack || touchWriteSession.sceneIndex !== pos.sceneIndex) {
    const crossedScene = Boolean(touchWriteSession && touchWriteSession.trackIndex === targetTrack && touchWriteSession.sceneIndex !== pos.sceneIndex);
    if (touchWriteSession) {
      const oldSteps = state.scenes[touchWriteSession.sceneIndex]?.[touchWriteSession.trackIndex];
      if (oldSteps) {
        const res = updateTouchWriteSession(touchWriteSession.session, oldSteps, 15.999, nx, ny, { force: true });
        notifyChangedSteps(res.changedSteps);
      }
      touchWriteSession = null;
    }
    // Anchor the incoming scene cleanly at step 0.0 when sweeping continuously across a bar boundary
    const created = startTouchWriteAt(nx, ny, targetTrack, { explicitStepPos: crossedScene ? 0 : null });
    if (created && crossedScene && pos.stepPos > 0.02) {
      const nextSteps = state.scenes[created.sceneIndex]?.[created.trackIndex];
      if (nextSteps) {
        const res2 = updateTouchWriteSession(created.session, nextSteps, pos.stepPos, nx, ny, { force });
        notifyChangedSteps(res2.changedSteps);
      }
    }
    return created;
  }

  const trackSteps = state.scenes[touchWriteSession.sceneIndex]?.[touchWriteSession.trackIndex];
  if (!trackSteps) return null;

  const res = updateTouchWriteSession(touchWriteSession.session, trackSteps, pos.stepPos, nx, ny, { force });
  if (res.wrotePoint || res.changedSteps.size > 0) {
    markProjectDirty();
  }
  notifyChangedSteps(res.changedSteps);
  return res;
}

function endTouchWriteAtCurrent(nx, ny) {
  stopTouchWriteHeartbeat();
  if (!touchWriteSession) return;

  const pos = getClockPos();
  const trackSteps = state.scenes[touchWriteSession.sceneIndex]?.[touchWriteSession.trackIndex];
  if (trackSteps && pos.isPlaying && !pos.isCountIn && pos.sceneIndex === touchWriteSession.sceneIndex) {
    const res = updateTouchWriteSession(touchWriteSession.session, trackSteps, pos.stepPos, nx, ny, { force: true });
    notifyChangedSteps(res.changedSteps);
  }
  touchWriteSession = null;
}

function handoffTrackAfterLive(trackIndex) {
  state.joystick.liveOverrideTrack = null;
  if (typeof onTrackDspHandoffCb === 'function') {
    onTrackDspHandoffCb(trackIndex);
  }
  syncMutatorForActiveTrack();
}

function beginSpringReturnGlide(trackIndex, { recordReturn }) {
  cancelSpringReturn();
  const startX = state.joystick.trackLiveXY[trackIndex]?.x ?? state.joystick.x;
  const startY = state.joystick.trackLiveXY[trackIndex]?.y ?? state.joystick.y;

  // Already at center: finish cleanly right away
  if (Math.hypot(startX, startY) < 0.01) {
    if (recordReturn) {
      endTouchWriteAtCurrent(0, 0);
    }
    setJoystickPosition(0, 0, { applyDsp: true, trackIndex });
    handoffTrackAfterLive(trackIndex);
    return;
  }

  state.joystick.springReturning = true;
  state.joystick.liveOverrideTrack = trackIndex;
  const startMs = performance.now();

  springReturnTimerId = setInterval(() => {
    const elapsed = performance.now() - startMs;
    const t = Math.min(1, elapsed / SPRING_RETURN_DURATION_MS);
    // Smooth ease-out glide back to center
    const ease = 1 - Math.pow(1 - t, 2);
    const curX = startX * (1 - ease);
    const curY = startY * (1 - ease);

    setJoystickPosition(curX, curY, { applyDsp: true, trackIndex });
    if (recordReturn && state.isPlaying && state.isRecording) {
      recordTouchWritePoint(curX, curY, t >= 1);
    }

    if (t >= 1) {
      cancelSpringReturn();
      if (recordReturn) {
        endTouchWriteAtCurrent(0, 0);
      }
      setJoystickPosition(0, 0, { applyDsp: true, trackIndex });
      handoffTrackAfterLive(trackIndex);
    }
  }, SPRING_RETURN_TICK_MS);
}

/**
 * Cleanly finishes any active drag, touch-write session, or spring return glide
 * (called on STOP, REC off, active-track switch, audio mute, or page unload).
 */
export function finalizeActiveMutateGesture({ handoff = true } = {}) {
  const prevTrack = state.joystick.liveOverrideTrack;
  const wasActive = state.joystick.isDragging || state.joystick.springReturning || touchWriteSession !== null;

  stopTouchWriteHeartbeat();
  cancelSpringReturn();

  if (touchWriteSession) {
    endTouchWriteAtCurrent(state.joystick.x, state.joystick.y);
  }

  activeJoystickPointerId = null;
  dragWellRect = null;
  state.joystick.isDragging = false;
  state.joystick.liveOverrideTrack = null;

  if (wasActive && handoff && prevTrack !== null && typeof onTrackDspHandoffCb === 'function') {
    onTrackDspHandoffCb(prevTrack);
  }
}

/**
 * Synchronizes the visual joystick cap and readout to the currently active track's
 * effective state (recorded automation if playing, or track's live/HOLD baseline)
 * without altering any other track's DSP.
 */
export function syncMutatorForActiveTrack() {
  if (state.joystick.isDragging || state.joystick.springReturning) return;
  const trk = state.activeTrack;
  if (typeof getEffectiveTrackXYCb === 'function') {
    const eff = getEffectiveTrackXYCb(trk);
    setJoystickVisual(eff.x, eff.y, { syncReadout: true });
    return;
  }
  const base = state.joystick.springReturn
    ? { x: 0, y: 0 }
    : (state.joystick.trackLiveXY?.[trk] || { x: 0, y: 0 });
  setJoystickVisual(base.x, base.y, { syncReadout: true });
}

export function renderMutateConfigUI() {
  const joyHoldBtn = document.getElementById('btnJoyHoldToggle');
  if (joyHoldBtn) {
    const label = state.joystick.springReturn ? 'SPRING' : 'HOLD';
    if (joyHoldBtn.textContent !== label) joyHoldBtn.textContent = label;
    joyHoldBtn.classList.toggle('text-amber-300', !state.joystick.springReturn);
    joyHoldBtn.classList.toggle('border-amber-400/70', !state.joystick.springReturn);
  }

  const deckSpringBtn = document.getElementById('btnMutateModeSpring');
  const deckHoldBtn = document.getElementById('btnMutateModeHold');
  if (deckSpringBtn && deckHoldBtn) {
    const isSpring = Boolean(state.joystick.springReturn);
    const activeCls = 'hw-btn px-2.5 py-1.5 rounded-lg font-mono-tech text-[10px] font-extrabold cursor-pointer bg-cyan-500 text-black';
    const holdActiveCls = 'hw-btn px-2.5 py-1.5 rounded-lg font-mono-tech text-[10px] font-extrabold cursor-pointer bg-amber-400 text-black';
    const idleCls = 'hw-btn px-2.5 py-1.5 rounded-lg font-mono-tech text-[10px] font-bold cursor-pointer bg-zinc-800 text-zinc-300 hover:bg-zinc-700 border border-zinc-700';
    const nextSpringCls = isSpring ? activeCls : idleCls;
    const nextHoldCls = !isSpring ? holdActiveCls : idleCls;
    if (deckSpringBtn.className !== nextSpringCls) deckSpringBtn.className = nextSpringCls;
    if (deckHoldBtn.className !== nextHoldCls) deckHoldBtn.className = nextHoldCls;
  }

  updateAllHUD();
}

function handleJoystickPointer(clientX, clientY) {
  if (!joystickWell) return;
  const rect = dragWellRect || joystickWell.getBoundingClientRect();
  const cx = rect.left + rect.width / 2;
  const cy = rect.top + rect.height / 2;
  const radius = Math.max(1, rect.width / 2);
  const nx = (clientX - cx) / radius;
  const ny = -(clientY - cy) / radius;

  const targetTrack = state.joystick.liveOverrideTrack ?? state.activeTrack;
  const clamped = setJoystickPosition(nx, ny, { applyDsp: true, trackIndex: targetTrack });

  // Continuous time-stamped Touch-Write Overdub during PLAY + REC
  if (state.isPlaying && state.isRecording) {
    const res = recordTouchWritePoint(clamped.x, clamped.y, false);
    if (!res) {
      const stepIdx = state.currentStep;
      syncLiveAutoStep(stepIdx, false);
    }
  }
}

export function setSpringReturnMode(springEnabled) {
  const next = Boolean(springEnabled);
  if (state.joystick.springReturn === next) return;
  state.joystick.springReturn = next;

  if (next && !state.joystick.isDragging && !state.joystick.springReturning) {
    // Switching HOLD -> SPRING returns unautomated tracks cleanly to neutral (0, 0)
    for (let t = 0; t < state.joystick.trackLiveXY.length; t++) {
      state.joystick.trackLiveXY[t].x = 0;
      state.joystick.trackLiveXY[t].y = 0;
      if (typeof onTrackDspHandoffCb === 'function') {
        onTrackDspHandoffCb(t);
      } else {
        trackDspEngine.resetTrack(t);
      }
    }
    syncMutatorForActiveTrack();
  }

  playClick(820);
  renderMutateConfigUI();
}

export function clearTrackAutomation(onAfterClear = onAutomationClearedCb) {
  const sceneIdx = state.currentScene;
  const trackIdx = state.activeTrack;

  if (touchWriteSession && touchWriteSession.sceneIndex === sceneIdx && touchWriteSession.trackIndex === trackIdx) {
    stopTouchWriteHeartbeat();
    touchWriteSession = null;
  }

  const cleared = clearTrackAutomationCurve(state.scenes[sceneIdx][trackIdx]);
  if (cleared) {
    markProjectDirty();
  }

  if (!isTrackLiveOverridden(trackIdx)) {
    state.joystick.trackLiveXY[trackIdx].x = 0;
    state.joystick.trackLiveXY[trackIdx].y = 0;
    if (typeof onTrackDspHandoffCb === 'function') {
      onTrackDspHandoffCb(trackIdx);
    } else {
      trackDspEngine.resetTrack(trackIdx);
    }
    setJoystickVisual(0, 0, { syncReadout: true });
  }

  playClick(380);
  if (typeof onAfterClear === 'function') {
    onAfterClear(trackIdx);
  }
  updateAllHUD();
}

export function initMutate({
  onAutomationCleared,
  onAutoStepRecorded,
  getClockPosition,
  getEffectiveTrackXY,
  onTrackDspHandoff
} = {}) {
  joystickWell = document.getElementById('joystickWell');
  joystickCap = document.getElementById('joystickCap');
  onAutoStepRecordedCb = typeof onAutoStepRecorded === 'function' ? onAutoStepRecorded : null;
  onAutomationClearedCb = typeof onAutomationCleared === 'function' ? onAutomationCleared : null;
  getClockPositionCb = typeof getClockPosition === 'function' ? getClockPosition : null;
  getEffectiveTrackXYCb = typeof getEffectiveTrackXY === 'function' ? getEffectiveTrackXY : null;
  onTrackDspHandoffCb = typeof onTrackDspHandoff === 'function' ? onTrackDspHandoff : null;

  if (joystickWell) {
    joystickWell.addEventListener('pointerdown', (e) => {
      if (activeJoystickPointerId !== null) return;
      e.preventDefault();
      ensureAudioCtx();
      cancelSpringReturn();

      activeJoystickPointerId = e.pointerId;
      state.joystick.isDragging = true;
      state.joystick.liveOverrideTrack = state.activeTrack;
      dragWellRect = joystickWell.getBoundingClientRect();

      if (typeof joystickWell.setPointerCapture === 'function') {
        try { joystickWell.setPointerCapture(e.pointerId); } catch (_) {}
      }

      // Immediately take over DSP for the active track (cancel any scheduled future ramps on it)
      trackDspEngine.cancelFutureAutomation(0, state.activeTrack);

      const rect = dragWellRect;
      const cx = rect.left + rect.width / 2;
      const cy = rect.top + rect.height / 2;
      const radius = Math.max(1, rect.width / 2);
      const nx = (e.clientX - cx) / radius;
      const ny = -(e.clientY - cy) / radius;

      const clamped = setJoystickPosition(nx, ny, { applyDsp: true, trackIndex: state.activeTrack });
      if (state.isPlaying && state.isRecording) {
        startTouchWriteAt(clamped.x, clamped.y, state.activeTrack);
      }
    });

    joystickWell.addEventListener('pointermove', (e) => {
      if (!state.joystick.isDragging || e.pointerId !== activeJoystickPointerId) return;
      handleJoystickPointer(e.clientX, e.clientY);
    });

    const releaseJoystick = (e) => {
      if (e.pointerId !== activeJoystickPointerId) return;
      const releasedTrack = state.joystick.liveOverrideTrack ?? state.activeTrack;
      activeJoystickPointerId = null;
      dragWellRect = null;
      state.joystick.isDragging = false;
      stopTouchWriteHeartbeat();

      if (state.joystick.springReturn) {
        const shouldRecordReturn = Boolean(state.isPlaying && state.isRecording && touchWriteSession);
        const hasRecordedCurve = state.isPlaying && trackHasAutomation(state.scenes[state.currentScene]?.[releasedTrack]);

        if (shouldRecordReturn) {
          // Record SPRING's smooth return gesture to center before handing back to replay
          beginSpringReturnGlide(releasedTrack, { recordReturn: true });
        } else if (hasRecordedCurve) {
          // Playback with existing automation: hand off immediately & smoothly without wiping curve
          handoffTrackAfterLive(releasedTrack);
        } else {
          // Stopped or unautomated track: smooth spring return to clean center
          beginSpringReturnGlide(releasedTrack, { recordReturn: false });
        }
      } else {
        // HOLD mode: stop touch-write at exact release position (never fabricate extra movement)
        if (touchWriteSession) {
          endTouchWriteAtCurrent(state.joystick.x, state.joystick.y);
        }
        handoffTrackAfterLive(releasedTrack);
      }
    };

    joystickWell.addEventListener('pointerup', releaseJoystick);
    joystickWell.addEventListener('pointercancel', releaseJoystick);
    joystickWell.addEventListener('lostpointercapture', releaseJoystick);
  }

  const handleClearAuto = () => clearTrackAutomation(onAutomationClearedCb);
  const mutateClearBtn = document.getElementById('btnMutateClearAuto');
  const footerClearBtn = document.getElementById('btnFooterClrAuto');
  if (mutateClearBtn) mutateClearBtn.addEventListener('click', handleClearAuto);
  if (footerClearBtn) footerClearBtn.addEventListener('click', handleClearAuto);

  const centerBtn = document.getElementById('btnMutateCenter');
  if (centerBtn) {
    centerBtn.addEventListener('click', () => {
      cancelSpringReturn();
      const trk = state.activeTrack;
      state.joystick.trackLiveXY[trk].x = 0;
      state.joystick.trackLiveXY[trk].y = 0;
      if (state.isPlaying && state.isRecording) {
        // Recording: write explicit center point on active track without wiping untouched spans
        startTouchWriteAt(0, 0, trk);
        endTouchWriteAtCurrent(0, 0);
      }
      if (!state.isPlaying || !trackHasAutomation(state.scenes[state.currentScene]?.[trk])) {
        setJoystickPosition(0, 0, { applyDsp: true, trackIndex: trk });
      } else if (typeof onTrackDspHandoffCb === 'function') {
        onTrackDspHandoffCb(trk);
      }
      playClick(720);
      updateAllHUD();
    });
  }

  // Joystick Spring/Hold Toggle (Persistent Footer + Mode 04 Deck)
  const joyHoldBtn = document.getElementById('btnJoyHoldToggle');
  if (joyHoldBtn) {
    joyHoldBtn.addEventListener('click', () => setSpringReturnMode(!state.joystick.springReturn));
  }
  const deckSpringBtn = document.getElementById('btnMutateModeSpring');
  if (deckSpringBtn) {
    deckSpringBtn.addEventListener('click', () => setSpringReturnMode(true));
  }
  const deckHoldBtn = document.getElementById('btnMutateModeHold');
  if (deckHoldBtn) {
    deckHoldBtn.addEventListener('click', () => setSpringReturnMode(false));
  }
}
