/**
 * MiniMatik — Mode 04 Mutate & Persistent Analog X/Y Joystick (Right Control Surface)
 *
 * Handles X/Y axis target configuration, joystick pointer interaction (relocated
 * to the Right Control Surface), spring/hold toggle, live motion automation
 * capture, and CLR AUTO. Live readouts and 2D radar display on the Left Display.
 */
import { state } from './state.js';
import { playClick } from './audio.js';
import { updateAllHUD, syncLiveJoystickReadout, syncLiveAutoStep } from './display.js';

let joystickWell = null;
let joystickCap = null;
let activeJoystickPointerId = null;
let dragWellRect = null;
let onAutoStepRecordedCb = null;

export function setJoystickPosition(nx, ny) {
  // Clamp within unit circle
  const len = Math.hypot(nx, ny);
  if (len > 1) {
    nx /= len;
    ny /= len;
  }
  state.joystick.x = nx;
  state.joystick.y = ny;

  const cap = joystickCap || document.getElementById('joystickCap');
  if (cap) {
    const maxTravelPx = 18;
    const transform = `translate(${(nx * maxTravelPx).toFixed(1)}px, ${(-ny * maxTravelPx).toFixed(1)}px)`;
    if (cap.style.transform !== transform) {
      cap.style.transform = transform;
    }
  }

  syncLiveJoystickReadout(nx, ny);
}

export function renderMutateConfigUI() {
  document.querySelectorAll('.x-target-btn').forEach(btn => {
    const active = btn.dataset.xTarget === state.joystick.xTarget;
    const cls = active
      ? 'x-target-btn hw-btn text-left px-2.5 py-2 rounded-lg font-mono-tech text-xs font-bold cursor-pointer bg-cyan-500 text-black'
      : 'x-target-btn hw-btn text-left px-2.5 py-2 rounded-lg font-mono-tech text-xs font-bold cursor-pointer bg-zinc-800 text-zinc-300 hover:bg-zinc-700';
    if (btn.className !== cls) btn.className = cls;
  });

  document.querySelectorAll('.y-target-btn').forEach(btn => {
    const active = btn.dataset.yTarget === state.joystick.yTarget;
    const cls = active
      ? 'y-target-btn hw-btn text-left px-2.5 py-2 rounded-lg font-mono-tech text-xs font-bold cursor-pointer bg-amber-400 text-black'
      : 'y-target-btn hw-btn text-left px-2.5 py-2 rounded-lg font-mono-tech text-xs font-bold cursor-pointer bg-zinc-800 text-zinc-300 hover:bg-zinc-700';
    if (btn.className !== cls) btn.className = cls;
  });

  updateAllHUD();
}

function handleJoystickPointer(clientX, clientY) {
  if (!joystickWell) return;
  const rect = dragWellRect || joystickWell.getBoundingClientRect();
  const cx = rect.left + rect.width / 2;
  const cy = rect.top + rect.height / 2;
  const radius = rect.width / 2;
  const nx = (clientX - cx) / radius;
  const ny = -(clientY - cy) / radius;
  setJoystickPosition(nx, ny);

  // If Playing + Recording, record live X/Y motion onto current step immediately
  if (state.isPlaying && state.isRecording) {
    const stepIdx = state.currentStep;
    const stepObj = state.scenes[state.currentScene][state.activeTrack][stepIdx];
    const hadAuto = stepObj.autoX !== null || stepObj.autoY !== null;
    stepObj.autoX = state.joystick.x;
    stepObj.autoY = state.joystick.y;
    syncLiveAutoStep(stepIdx, !hadAuto);
    if (!hadAuto && typeof onAutoStepRecordedCb === 'function') {
      onAutoStepRecordedCb(stepIdx);
    }
  }
}

export function clearTrackAutomation(onAfterClear) {
  state.scenes[state.currentScene][state.activeTrack].forEach(st => {
    st.autoX = null;
    st.autoY = null;
  });
  if (!state.joystick.isDragging) {
    setJoystickPosition(0, 0);
  }
  playClick(380);
  if (typeof onAfterClear === 'function') {
    onAfterClear();
  }
  updateAllHUD();
}

export function initMutate({ onAutomationCleared, onAutoStepRecorded } = {}) {
  joystickWell = document.getElementById('joystickWell');
  joystickCap = document.getElementById('joystickCap');
  onAutoStepRecordedCb = typeof onAutoStepRecorded === 'function' ? onAutoStepRecorded : null;

  if (joystickWell) {
    joystickWell.addEventListener('pointerdown', (e) => {
      if (activeJoystickPointerId !== null) return;
      e.preventDefault();
      activeJoystickPointerId = e.pointerId;
      state.joystick.isDragging = true;
      dragWellRect = joystickWell.getBoundingClientRect();
      if (typeof joystickWell.setPointerCapture === 'function') {
        try { joystickWell.setPointerCapture(e.pointerId); } catch (_) {}
      }
      handleJoystickPointer(e.clientX, e.clientY);
    });

    joystickWell.addEventListener('pointermove', (e) => {
      if (!state.joystick.isDragging || e.pointerId !== activeJoystickPointerId) return;
      handleJoystickPointer(e.clientX, e.clientY);
    });

    const releaseJoystick = (e) => {
      if (e.pointerId !== activeJoystickPointerId) return;
      activeJoystickPointerId = null;
      dragWellRect = null;
      state.joystick.isDragging = false;
      if (state.joystick.springReturn) {
        setJoystickPosition(0, 0);
      }
    };

    joystickWell.addEventListener('pointerup', releaseJoystick);
    joystickWell.addEventListener('pointercancel', releaseJoystick);
    joystickWell.addEventListener('lostpointercapture', releaseJoystick);
  }

  document.querySelectorAll('.x-target-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      state.joystick.xTarget = btn.dataset.xTarget;
      playClick(950);
      renderMutateConfigUI();
    });
  });

  document.querySelectorAll('.y-target-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      state.joystick.yTarget = btn.dataset.yTarget;
      playClick(950);
      renderMutateConfigUI();
    });
  });

  const handleClearAuto = () => clearTrackAutomation(onAutomationCleared);
  const mutateClearBtn = document.getElementById('btnMutateClearAuto');
  const footerClearBtn = document.getElementById('btnFooterClrAuto');
  if (mutateClearBtn) mutateClearBtn.addEventListener('click', handleClearAuto);
  if (footerClearBtn) footerClearBtn.addEventListener('click', handleClearAuto);

  const centerBtn = document.getElementById('btnMutateCenter');
  if (centerBtn) {
    centerBtn.addEventListener('click', () => {
      setJoystickPosition(0, 0);
      playClick(720);
      updateAllHUD();
    });
  }

  // Joystick Spring/Hold Toggle
  const joyHoldBtn = document.getElementById('btnJoyHoldToggle');
  if (joyHoldBtn) {
    joyHoldBtn.addEventListener('click', () => {
      state.joystick.springReturn = !state.joystick.springReturn;
      joyHoldBtn.textContent = state.joystick.springReturn ? 'SPRING' : 'HOLD';
      joyHoldBtn.classList.toggle('text-amber-300', !state.joystick.springReturn);
      joyHoldBtn.classList.toggle('border-amber-400/70', !state.joystick.springReturn);
      if (state.joystick.springReturn && !state.joystick.isDragging) {
        setJoystickPosition(0, 0);
      }
      playClick(820);
      updateAllHUD();
    });
  }
}
