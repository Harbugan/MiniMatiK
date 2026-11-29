/**
 * MiniMatik ミニマティック — CREATED BY H∆RBUGΛП
 * Application Bootstrap & Global Chrome Orchestrator
 *
 * Wires the 4-position rotary mode selector, 7-track selector bar, header
 * scene/BPM/audio controls, keyboard shortcuts, lifecycle cleanup, and
 * boots all feature modules.
 */
import { state, DECK_MODES, markProjectDirty } from './state.js';
import { formatSlotNumber } from './soundbank-state.js';
import { playClick, sampleVoiceEngine, trackDspEngine, stopAllPerformanceAudio } from './audio.js';
import { updateAllHUD, startPS1Display } from './display.js';
import {
  initMutate,
  renderMutateConfigUI,
  setJoystickPosition,
  setJoystickVisual,
  finalizeActiveMutateGesture,
  syncMutatorForActiveTrack
} from './mutate.js';
import {
  initSequencer,
  renderSequencerGrid,
  renderNoteDetailOverlay,
  updateSequencerStepVisual,
  cancelAllStepLongPresses,
  startTransport,
  stopTransport,
  stepSceneSelection,
  updateSequencerBpm,
  closeSequencerOverlays,
  hasOpenSequencerOverlay,
  getSequencerClockPosition,
  getEffectiveTrackMutateXY,
  resyncTrackDspAutomation
} from './sequencer.js';
import {
  initChordMatiK,
  renderChordMatiKUI,
  triggerChordMatiKPad,
  releaseChordMatiKKey,
  releaseAllChordMatiKInputs
} from './chordmatik.js';
import {
  initSampler,
  renderSoundbankGrid,
  updateAcquireRoutingHint,
  closeSamplerOverlay,
  isSamplerBusy,
  stopSamplePreview,
  cleanupSamplerResources
} from './sampler.js';
import { initSongScene, renderSongSceneUI } from './song-scene.js';
import { initProject, renderProjectUI, refreshLocalProjectsList } from './project.js';

export function switchDeckMode(idx) {
  state.modeIndex = (idx + DECK_MODES.length) % DECK_MODES.length;
  const modeName = DECK_MODES[state.modeIndex];

  // Close non-recording overlays cleanly when navigating away from SAMPLER or SEQ
  if (modeName !== 'SAMPLER' && state.samplerUI.overlayMode && !isSamplerBusy()) {
    closeSamplerOverlay();
  }
  if (modeName !== 'SEQ') {
    cancelAllStepLongPresses();
    if (hasOpenSequencerOverlay()) {
      closeSequencerOverlays();
    }
  }

  // 6-position rotary pointer angles (exact order: SAMPLER, CHORDMATIK, SEQ, SONG, MUTATE, PROJECT)
  const angles = [-65, -39, -13, 13, 39, 65];
  const dialEl = document.getElementById('modeRotaryDial');
  if (dialEl) {
    dialEl.style.transform = `rotate(${angles[state.modeIndex] ?? 0}deg)`;
  }

  document.querySelectorAll('.mode-tab').forEach(btn => {
    const active = btn.dataset.mode === modeName;
    btn.setAttribute('aria-selected', active ? 'true' : 'false');
    btn.className = active
      ? 'mode-tab px-1 py-1 rounded-lg text-[9.5px] font-mono-tech font-bold cursor-pointer transition leading-tight text-center bg-[#d93829] text-white shadow'
      : 'mode-tab px-1 py-1 rounded-lg text-[9.5px] font-mono-tech font-bold cursor-pointer transition leading-tight text-center bg-zinc-800 text-zinc-400 hover:text-white';
  });

  document.querySelectorAll('.deck-panel').forEach(panel => {
    panel.classList.add('hidden');
    panel.classList.remove('flex');
  });
  const activePanel = document.getElementById(`deck-${modeName}`);
  if (activePanel) {
    activePanel.classList.remove('hidden');
    activePanel.classList.add('flex');
  }

  if (modeName === 'SEQ') {
    renderSequencerGrid();
  } else if (modeName === 'SONG') {
    renderSongSceneUI();
  } else if (modeName === 'PROJECT') {
    renderProjectUI();
    refreshLocalProjectsList();
  }

  updateAllHUD();
}

export function renderTrackBar() {
  const bar = document.getElementById('trackSelectorBar');
  bar.innerHTML = '';

  state.tracks.forEach((trk, idx) => {
    const isSel = idx === state.activeTrack;
    const slotObj = trk.assignedSlot !== null ? state.soundbank[trk.assignedSlot] : null;
    const slotCode = slotObj && slotObj.loaded ? `S${formatSlotNumber(trk.assignedSlot)}` : '--';

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.dataset.trackIndex = String(idx);
    btn.setAttribute('aria-label', `Track ${trk.id}${trk.muted ? ' (muted)' : ''}${slotObj && slotObj.loaded ? `, ${slotObj.name}` : ', unassigned'}`);
    btn.setAttribute('aria-pressed', isSel ? 'true' : 'false');
    btn.className = `hw-btn py-1 px-0.5 rounded-lg font-mono-tech flex flex-col items-center justify-center cursor-pointer border ${
      isSel
        ? 'bg-[#222428] text-white border-black ring-2 ring-[#d93829]'
        : 'bg-[#ebe5d5] text-[#222428] border-[#b5ad96] hover:bg-white'
    }`;

    const led = trk.muted
      ? 'bg-red-500'
      : (slotObj && slotObj.loaded ? 'bg-emerald-400 shadow-[0_0_5px_#34d399]' : 'bg-zinc-400');

    btn.innerHTML = `
      <div class="flex items-center gap-1">
        <span class="w-1.5 h-1.5 rounded-full ${led}"></span>
        <span class="text-[10px] font-extrabold">T${trk.id}</span>
      </div>
      <span class="text-[8px] font-bold ${isSel ? 'text-amber-300' : 'text-zinc-600'}">${trk.muted ? 'MUTE' : slotCode}</span>
    `;

    btn.addEventListener('click', () => {
      if (state.activeTrack === idx) {
        trk.muted = !trk.muted;
        markProjectDirty();
        if (trk.muted) {
          sampleVoiceEngine.stopTrack(idx);
        }
        playClick(trk.muted ? 430 : 780);
      } else {
        finalizeActiveMutateGesture({ handoff: true });
        state.activeTrack = idx;
        state.sequencerUI.selectedEventId = null;
        syncMutatorForActiveTrack();
        playClick(880);
      }
      renderTrackBar();
      renderChordMatiKUI();
      renderSequencerGrid();
      if (DECK_MODES[state.modeIndex] === 'SONG') {
        renderSongSceneUI();
      }
      if (state.sequencerUI.detailOpen) {
        renderNoteDetailOverlay();
      }
      if (state.samplerUI.overlayMode === 'acquire') {
        updateAcquireRoutingHint();
      }
      updateAllHUD();
    });

    bar.appendChild(btn);
  });
}

function bindGlobalControls() {
  const rotaryDial = document.getElementById('modeRotaryDial');
  rotaryDial.addEventListener('click', () => {
    playClick(1050, 0.03);
    switchDeckMode(state.modeIndex + 1);
  });
  rotaryDial.addEventListener('wheel', (e) => {
    e.preventDefault();
    playClick(1050, 0.02);
    switchDeckMode(state.modeIndex + (e.deltaY > 0 ? 1 : -1));
  }, { passive: false });

  document.querySelectorAll('.mode-tab').forEach(btn => {
    btn.addEventListener('click', () => {
      playClick(1000);
      switchDeckMode(DECK_MODES.indexOf(btn.dataset.mode));
    });
  });

  // Audio Toggle
  const audioBtn = document.getElementById('audioToggleBtn');
  audioBtn.addEventListener('click', () => {
    state.audioEnabled = !state.audioEnabled;
    audioBtn.setAttribute('aria-pressed', state.audioEnabled ? 'true' : 'false');
    document.getElementById('audioLed').className = state.audioEnabled
      ? 'w-2 h-2 rounded-full bg-emerald-400'
      : 'w-2 h-2 rounded-full bg-zinc-600';
    if (!state.audioEnabled) {
      finalizeActiveMutateGesture({ handoff: false });
      stopSamplePreview();
      stopAllPerformanceAudio();
      releaseAllChordMatiKInputs();
    } else {
      playClick(1150);
    }
    renderChordMatiKUI();
    updateAllHUD();
  });

  // Scene & BPM Controls (Scene switches queue at next bar while playing; immediate while stopped)
  const handleSceneStep = (delta, clickFreq) => {
    stepSceneSelection(delta);
    state.sequencerUI.selectedEventId = null;
    playClick(clickFreq);
    renderSequencerGrid();
    if (DECK_MODES[state.modeIndex] === 'SONG') renderSongSceneUI();
    if (state.sequencerUI.detailOpen) renderNoteDetailOverlay();
    updateAllHUD();
  };
  document.getElementById('scenePrevBtn').addEventListener('click', () => handleSceneStep(-1, 740));
  document.getElementById('sceneNextBtn').addEventListener('click', () => handleSceneStep(1, 840));
  document.getElementById('sceneJumpBtn').addEventListener('click', () => handleSceneStep(8, 940));
  document.getElementById('bpmDownBtn').addEventListener('click', () => {
    updateSequencerBpm(state.bpm - 5);
  });
  document.getElementById('bpmUpBtn').addEventListener('click', () => {
    updateSequencerBpm(state.bpm + 5);
  });

  // Keyboard shortcuts (guarded while typing in project name input or when overlays/recording active)
  window.addEventListener('keydown', (e) => {
    if (e.repeat) return;
    const activeTag = document.activeElement?.tagName;
    if (activeTag === 'INPUT' || activeTag === 'TEXTAREA' || activeTag === 'SELECT') {
      if (e.key === 'Escape') {
        document.activeElement.blur();
      }
      return;
    }
    if (e.key === 'Escape') {
      if (state.samplerUI.overlayMode && !isSamplerBusy()) {
        closeSamplerOverlay();
        return;
      }
      if (hasOpenSequencerOverlay()) {
        closeSequencerOverlays();
        return;
      }
    }
    if (state.samplerUI.overlayMode || hasOpenSequencerOverlay() || isSamplerBusy()) {
      return;
    }
    if (e.key >= '1' && e.key <= '7') {
      const deg = Number(e.key) - 1;
      const el = document.querySelector(`[data-degree="${deg}"]`);
      triggerChordMatiKPad(deg, el, { isKeyboard: true });
    } else if (e.code === 'Space') {
      e.preventDefault();
      state.isPlaying ? stopTransport() : startTransport();
    }
  });

  window.addEventListener('keyup', (e) => {
    const activeTag = document.activeElement?.tagName;
    if (activeTag === 'INPUT' || activeTag === 'TEXTAREA' || activeTag === 'SELECT') return;
    if (e.key >= '1' && e.key <= '7') {
      const deg = Number(e.key) - 1;
      releaseChordMatiKKey(deg);
    }
  });

  // Ensure microphone tracks, sample preview, sequencer clock, DSP, and voices are always released on page leave
  const handlePageUnload = () => {
    finalizeActiveMutateGesture({ handoff: false });
    stopTransport(false);
    cleanupSamplerResources();
    releaseAllChordMatiKInputs();
    stopAllPerformanceAudio();
    trackDspEngine.dispose();
  };
  window.addEventListener('pagehide', handlePageUnload);
  window.addEventListener('beforeunload', handlePageUnload);
}

function bootApp() {
  bindGlobalControls();
  initSampler({
    onTracksChanged: () => {
      renderTrackBar();
      renderChordMatiKUI();
    }
  });
  initChordMatiK();
  initSequencer({
    onExternalSync: () => {
      if (DECK_MODES[state.modeIndex] === 'SONG') {
        renderSongSceneUI();
      } else if (DECK_MODES[state.modeIndex] === 'PROJECT') {
        renderProjectUI();
      }
    }
  });
  initSongScene();
  initMutate({
    onAutomationCleared: () => renderSequencerGrid(),
    onAutoStepRecorded: updateSequencerStepVisual,
    getClockPosition: getSequencerClockPosition,
    getEffectiveTrackXY: getEffectiveTrackMutateXY,
    onTrackDspHandoff: resyncTrackDspAutomation
  });
  initProject({
    onFullStateReplaced: () => {
      renderTrackBar();
    }
  });

  renderTrackBar();
  renderSoundbankGrid();
  renderChordMatiKUI();
  renderSequencerGrid();
  renderSongSceneUI();
  renderMutateConfigUI();
  renderProjectUI();
  switchDeckMode(0);
  setJoystickPosition(0, 0, { applyDsp: false });
  startPS1Display({
    getActiveTrackEffectiveXY: getEffectiveTrackMutateXY,
    onReplayVisualXY: (x, y) => setJoystickVisual(x, y, { syncReadout: false })
  });
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', bootApp, { once: true });
} else {
  bootApp();
}
