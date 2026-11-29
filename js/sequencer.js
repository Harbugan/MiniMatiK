/**
 * MiniMatik — Mode 03 SEQ-16 Grid, Real Sample Sequencer UI & Transport Controls (PR05)
 *
 * Right Control Surface owns the always-visible 16-step grid, toolbar, compact
 * non-blocking Note Detail & Copy Scene contextual dock, and Transport controls.
 * Left Display (via display.js) shows the 7x16 Scene Overview (live or queued),
 * Note Detail event list, Copy Scene source/destination preview & overwrite warnings.
 */
import { state, DECK_MODES, ROOT_NOTES, markProjectDirty } from './state.js';
import {
  audioCtxManager,
  playClick,
  scheduleMetronomeClick,
  sampleVoiceEngine,
  trackDspEngine,
  stopAllPerformanceAudio
} from './audio.js';
import { updateAllHUD, updateVisualStepHUD } from './display.js';
import {
  isTrackLiveOverridden,
  finalizeActiveMutateGesture,
  syncMutatorForActiveTrack
} from './mutate.js';
import { stepHasAutomation } from './mutate-automation.js';
import {
  SCENE_COUNT,
  STEP_COUNT,
  DEFAULT_EVENT_DURATION_STEPS,
  MAX_DURATION_STEPS,
  getStepDurationSec,
  getSubStepOffset,
  formatMidiNote,
  clampMidi,
  migrateStep,
  addEventToStep,
  updateEventInStep,
  deleteEventFromStep,
  toggleDefaultStep,
  isSceneEmpty,
  copyEntireScene
} from './sequencer-model.js';
import { createSequencerEngine } from './sequencer-engine.js';
import { evaluateChainRecordingSafety, formatSceneCode } from './scene-song-model.js';

const LONG_PRESS_MS = 380;

// Persistent 16-step DOM button pool (created once, updated incrementally)
let mountedGridEl = null;
let stepButtonPool = null;
let lastRenderedPlayheadStep = -1;
let sequencerGridDirty = true;
let onExternalSyncCb = () => {};

function formatSceneNum(idx) {
  return String(idx + 1).padStart(2, '0');
}

function getDefaultStepMidi() {
  const rootSemi = ROOT_NOTES[state.chordmatik.rootIndex]?.semi ?? 0;
  return clampMidi(60 + rootSemi);
}

function showDockView(viewId) {
  ['seqDockDefault', 'seqDockDetail', 'seqDockCopy'].forEach((id) => {
    const el = document.getElementById(id);
    if (!el) return;
    if (id === viewId) {
      el.classList.remove('hidden');
      el.classList.add('flex');
    } else {
      el.classList.add('hidden');
      el.classList.remove('flex');
    }
  });
}

function getSelectedStepAndEvent() {
  const stepIdx = state.sequencerUI.selectedStep;
  const trackIdx = state.activeTrack;
  const sceneIdx = state.currentScene;
  const stepObj = migrateStep(state.scenes[sceneIdx][trackIdx][stepIdx], stepIdx);
  let activeEvent = stepObj.events.find(e => e.id === state.sequencerUI.selectedEventId) || null;
  if (!activeEvent && stepObj.events.length > 0) {
    activeEvent = stepObj.events[0];
    state.sequencerUI.selectedEventId = activeEvent.id;
  } else if (stepObj.events.length === 0) {
    state.sequencerUI.selectedEventId = null;
  }
  return { sceneIdx, trackIdx, stepIdx, stepObj, activeEvent };
}

function auditionTrackEvent(trackIndex, {
  midiNotes,
  isChordGroup = false,
  durationSteps = DEFAULT_EVENT_DURATION_STEPS,
  strumEnabled = false,
  strumMs
}) {
  const trk = state.tracks[trackIndex];
  if (!trk || trk.muted) return { triggered: false, reason: 'TRACK_MUTED' };
  const slot = trk.assignedSlot !== null ? state.soundbank[trk.assignedSlot] : null;
  const buffer = (slot && slot.loaded && slot.buffer) ? slot.buffer : null;
  if (!buffer) return { triggered: false, reason: 'NO_SAMPLE' };

  const durationSec = durationSteps * getStepDurationSec(state.bpm);
  return sampleVoiceEngine.triggerPerformance({
    trackIndex,
    buffer,
    midiNotes,
    isChordGroup,
    playbackMode: trk.playbackMode,
    voiceMode: trk.voiceMode,
    strumEnabled,
    strumMs,
    trackMuted: Boolean(trk.muted),
    durationSec,
    source: 'live'
  });
}

function cancelSlotLongPress(slot) {
  if (!slot) return;
  if (slot.longPressTimer !== null) {
    clearTimeout(slot.longPressTimer);
    slot.longPressTimer = null;
  }
  slot.activePointerId = null;
}

export function cancelAllStepLongPresses() {
  if (!stepButtonPool) return;
  for (let i = 0; i < stepButtonPool.length; i++) {
    cancelSlotLongPress(stepButtonPool[i]);
    stepButtonPool[i].longPressTriggered = false;
  }
}

function handleStepClick(i) {
  // If Note Detail dock is already open, tapping any step selects it for inspection/editing
  // without destructively toggling or flattening its events.
  if (state.sequencerUI.detailOpen) {
    state.sequencerUI.selectedStep = i;
    state.sequencerUI.selectedEventId = null;
    playClick(760);
    renderNoteDetailOverlay();
    renderSequencerGrid();
    updateAllHUD();
    return;
  }

  state.sequencerUI.selectedStep = i;
  state.sequencerUI.selectedEventId = null;
  const defaultMidi = getDefaultStepMidi();
  const res = toggleDefaultStep(
    state.scenes[state.currentScene],
    state.activeTrack,
    i,
    [defaultMidi]
  );

  if (res.action === 'added' && res.event) {
    markProjectDirty();
    const aud = auditionTrackEvent(state.activeTrack, res.event);
    if (!aud.triggered) {
      state.sequencerUI.feedbackText = aud.reason === 'TRACK_MUTED'
        ? `STEP ${String(i + 1).padStart(2, '0')} ADDED · TRK ${state.activeTrack + 1} MUTED (SILENT)`
        : `STEP ${String(i + 1).padStart(2, '0')} ADDED · TRK ${state.activeTrack + 1} UNASSIGNED (SILENT)`;
    } else {
      state.sequencerUI.feedbackText = `STEP ${String(i + 1).padStart(2, '0')} ON (${formatMidiNote(defaultMidi)})`;
    }
    renderSequencerGrid();
    updateAllHUD();
  } else if (res.action === 'removed') {
    markProjectDirty();
    playClick(480);
    state.sequencerUI.feedbackText = `STEP ${String(i + 1).padStart(2, '0')} CLEARED`;
    renderSequencerGrid();
    updateAllHUD();
  } else if (res.action === 'open_detail') {
    // Multi-event step: NEVER flatten or delete silently; open Note Detail!
    openNoteDetailOverlay(i);
  }
}

function ensureSequencerGridBuilt() {
  const grid = document.getElementById('sequencerStepGrid');
  if (!grid) return false;

  if (stepButtonPool && mountedGridEl === grid && grid.children.length === STEP_COUNT) {
    return true;
  }

  cancelAllStepLongPresses();
  grid.textContent = '';
  mountedGridEl = grid;
  stepButtonPool = [];

  for (let i = 0; i < STEP_COUNT; i++) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.dataset.stepIndex = String(i);

    const topRow = document.createElement('div');
    topRow.className = 'flex items-center justify-between w-full gap-0.5';

    const ledEl = document.createElement('span');
    ledEl.className = 'seq-step-led w-2 h-2 rounded-full shrink-0 bg-zinc-950';

    const badgeEl = document.createElement('span');
    badgeEl.className = 'hidden';

    const autoDotEl = document.createElement('span');
    autoDotEl.className = 'seq-auto-dot w-1.5 h-1.5 rounded-full';

    topRow.appendChild(ledEl);
    topRow.appendChild(badgeEl);
    topRow.appendChild(autoDotEl);

    const numEl = document.createElement('span');
    numEl.textContent = String(i + 1).padStart(2, '0');

    btn.appendChild(topRow);
    btn.appendChild(numEl);

    const slot = {
      index: i,
      btn,
      ledEl,
      badgeEl,
      autoDotEl,
      activePointerId: null,
      longPressTimer: null,
      longPressTriggered: false,
      lastBtnClass: '',
      lastLedClass: '',
      lastPlayhead: '0',
      lastBadgeClass: 'hidden',
      lastBadgeText: '',
      lastBadgeTitle: '',
      lastHasAuto: '0',
      lastAutoTitle: ''
    };

    // Persistent pointer & click handlers — never destroyed during playback
    btn.addEventListener('pointerdown', (e) => {
      if (typeof e.button === 'number' && e.button !== 0) return;
      if (slot.activePointerId !== null && slot.activePointerId !== e.pointerId) return;
      cancelSlotLongPress(slot);
      slot.activePointerId = e.pointerId;
      slot.longPressTriggered = false;
      slot.longPressTimer = setTimeout(() => {
        slot.longPressTimer = null;
        slot.longPressTriggered = true;
        openNoteDetailOverlay(i);
      }, LONG_PRESS_MS);
    });

    const handlePointerEnd = (e) => {
      if (slot.activePointerId === null || e.pointerId === slot.activePointerId) {
        cancelSlotLongPress(slot);
      }
    };
    btn.addEventListener('pointerup', handlePointerEnd);
    btn.addEventListener('pointercancel', handlePointerEnd);
    btn.addEventListener('pointerleave', handlePointerEnd);
    btn.addEventListener('lostpointercapture', handlePointerEnd);

    btn.addEventListener('click', () => {
      cancelSlotLongPress(slot);
      if (slot.longPressTriggered) {
        slot.longPressTriggered = false;
        return;
      }
      handleStepClick(i);
    });

    grid.appendChild(btn);
    stepButtonPool.push(slot);
  }

  lastRenderedPlayheadStep = -1;
  return true;
}

function setSlotPlayhead(slot, isPlayhead) {
  const val = isPlayhead ? '1' : '0';
  if (slot.lastPlayhead !== val) {
    slot.btn.dataset.playhead = val;
    slot.lastPlayhead = val;
  }
}

function updateStepButtonVisual(i) {
  if (!stepButtonPool || i < 0 || i >= STEP_COUNT) return;
  const slot = stepButtonPool[i];
  const steps = state.scenes[state.currentScene][state.activeTrack];
  const stepData = migrateStep(steps[i], i);

  const eventCount = stepData.events.length;
  const isActive = eventCount > 0;
  const hasMulti = eventCount > 1;
  const hasMicro = isActive && stepData.events.some(ev => getSubStepOffset(ev.onsetStep) > 0.005);
  const isPlayhead = state.isPlaying && state.currentStep === i;
  const isSelected = state.sequencerUI.selectedStep === i;
  const isQuarter = i % 4 === 0;
  const hasAuto = stepHasAutomation(stepData);

  const btnClass = `seq-step-btn hw-btn h-13 sm:h-14 rounded-xl font-mono-tech text-xs font-extrabold flex flex-col items-center justify-between p-1.5 cursor-pointer border ${
    isActive
      ? (hasMulti ? 'bg-[#b5271a] text-white border-amber-300' : 'bg-[#d93829] text-white border-amber-300/80')
      : (isQuarter ? 'bg-zinc-700 text-zinc-200 border-zinc-600' : 'bg-zinc-800 text-zinc-400 border-zinc-700')
  }${isSelected ? ' ring-2 ring-amber-300' : ''}`;

  if (slot.lastBtnClass !== btnClass) {
    slot.btn.className = btnClass;
    slot.lastBtnClass = btnClass;
  }

  setSlotPlayhead(slot, isPlayhead);

  const ledClass = `seq-step-led w-2 h-2 rounded-full shrink-0 ${isActive ? 'bg-amber-300' : 'bg-zinc-950'}`;
  if (slot.lastLedClass !== ledClass) {
    slot.ledEl.className = ledClass;
    slot.lastLedClass = ledClass;
  }

  let badgeClass = 'hidden';
  let badgeText = '';
  let badgeTitle = '';
  if (hasMulti) {
    badgeClass = 'text-[8px] px-1 rounded bg-black/50 text-amber-300 font-extrabold leading-tight';
    badgeText = `×${eventCount}`;
  } else if (hasMicro) {
    badgeClass = 'text-[8px] text-cyan-200 leading-tight';
    badgeText = '~';
    badgeTitle = 'Microtimed event';
  }
  if (slot.lastBadgeClass !== badgeClass) {
    slot.badgeEl.className = badgeClass;
    slot.lastBadgeClass = badgeClass;
  }
  if (slot.lastBadgeText !== badgeText) {
    slot.badgeEl.textContent = badgeText;
    slot.lastBadgeText = badgeText;
  }
  if (slot.lastBadgeTitle !== badgeTitle) {
    if (badgeTitle) {
      slot.badgeEl.title = badgeTitle;
    } else {
      slot.badgeEl.removeAttribute('title');
    }
    slot.lastBadgeTitle = badgeTitle;
  }

  const hasAutoFlag = hasAuto ? '1' : '0';
  const autoTitle = hasAuto ? 'Recorded X/Y Automation' : '';
  if (slot.lastHasAuto !== hasAutoFlag) {
    slot.btn.dataset.hasAuto = hasAutoFlag;
    slot.lastHasAuto = hasAutoFlag;
  }
  if (slot.lastAutoTitle !== autoTitle) {
    if (autoTitle) {
      slot.autoDotEl.title = autoTitle;
    } else {
      slot.autoDotEl.removeAttribute('title');
    }
    slot.lastAutoTitle = autoTitle;
  }
}

export function updateSequencerStepVisual(stepIndex) {
  if (DECK_MODES[state.modeIndex] !== 'SEQ') {
    sequencerGridDirty = true;
    return;
  }
  if (!ensureSequencerGridBuilt()) return;
  updateStepButtonVisual(stepIndex);
}

function updateSequencerPlayhead(stepIndex, autoChanged = false) {
  if (DECK_MODES[state.modeIndex] !== 'SEQ') {
    sequencerGridDirty = true;
    return;
  }
  if (!ensureSequencerGridBuilt()) return;

  if (sequencerGridDirty) {
    renderSequencerGrid();
    return;
  }

  const prevStep = lastRenderedPlayheadStep;
  if (prevStep >= 0 && prevStep !== stepIndex) {
    setSlotPlayhead(stepButtonPool[prevStep], false);
  }
  setSlotPlayhead(stepButtonPool[stepIndex], state.isPlaying);
  if (autoChanged) {
    updateStepButtonVisual(stepIndex);
  }
  lastRenderedPlayheadStep = state.isPlaying ? stepIndex : -1;
}

function handleVisualStep({ stepIndex, sceneIndex }) {
  // Continuous X/Y automation record & Web Audio-clock replay are handled in
  // js/mutate.js and js/sequencer-engine.js; visual step ticks only update playhead.
  updateSequencerPlayhead(stepIndex, false);
  updateVisualStepHUD({ stepIndex, sceneIndex, autoChanged: false });
}

export const sequencerEngine = createSequencerEngine({
  state,
  audioCtxManager,
  voiceEngine: sampleVoiceEngine,
  trackDspEngine,
  isTrackLiveOverridden,
  onScheduleMetronomeClick: (audioTime, isAccent) => {
    scheduleMetronomeClick(audioTime, isAccent);
  },
  onVisualStep: handleVisualStep,
  onSceneChanged: () => {
    renderSequencerGrid();
    if (state.sequencerUI.detailOpen) renderNoteDetailOverlay();
    if (state.sequencerUI.copyOverlayOpen) renderCopySceneOverlay();
    syncMutatorForActiveTrack();
    onExternalSyncCb();
    updateAllHUD();
  },
  onRecordingUpdated: () => {
    markProjectDirty();
    renderSequencerGrid();
    if (state.sequencerUI.detailOpen) renderNoteDetailOverlay();
    onExternalSyncCb();
    updateAllHUD();
  },
  onChainRecFinished: () => {
    finalizeActiveMutateGesture({ handoff: true });
    state.songUI.feedbackText = 'CHAIN REC COMPLETE · PLAY LOOPING CHAIN (SWITCH TRACK TO OVERDUB)';
    state.songUI.feedbackTone = 'success';
    updateTransportIndicators();
    renderSequencerGrid();
    onExternalSyncCb();
    updateAllHUD();
  },
  onTransportChanged: () => {
    updateTransportIndicators();
    onExternalSyncCb();
    updateAllHUD();
  }
});

export function hideTransportChainAuthStrip() {
  const strip = document.getElementById('transportChainAuthStrip');
  if (strip) {
    strip.classList.add('hidden');
    strip.classList.remove('flex');
  }
}

function showTransportChainAuthStrip(conflictScenes) {
  const strip = document.getElementById('transportChainAuthStrip');
  const msg = document.getElementById('transportChainAuthMsg');
  const labels = conflictScenes.map(formatSceneCode).join(', ');
  if (msg) {
    msg.textContent = `T${state.activeTrack + 1} HAS DATA IN ${labels} — AUTH OVERDUB?`;
  }
  if (strip) {
    strip.classList.remove('hidden');
    strip.classList.add('flex');
  }
  state.songUI.feedbackText = `CHAIN REC GUARDED: T${state.activeTrack + 1} ALREADY HAS DATA IN ${labels}. TAP AUTH & REC OR PICK EMPTY SCENES.`;
  state.songUI.feedbackTone = 'warn';
  updateAllHUD();
}

export function updateQuantizeButtons() {
  const qOn = Boolean(state.quantizeEnabled);
  const seqBtn = document.getElementById('btnSeqQuantize');
  if (seqBtn) {
    const nextText = qOn ? 'Q: ON' : 'Q: OFF';
    const nextCls = qOn
      ? 'hw-btn bg-cyan-500/20 border border-cyan-400/70 text-cyan-300 text-[10px] font-mono-tech font-extrabold px-2 py-0.5 rounded-md cursor-pointer'
      : 'hw-btn bg-amber-500/20 border border-amber-400/70 text-amber-300 text-[10px] font-mono-tech font-extrabold px-2 py-0.5 rounded-md cursor-pointer';
    if (seqBtn.textContent !== nextText) seqBtn.textContent = nextText;
    if (seqBtn.className !== nextCls) seqBtn.className = nextCls;
  }
  const trBtn = document.getElementById('btnTransportQuantize');
  if (trBtn) {
    const nextText = qOn ? 'Q:ON' : 'Q:OFF';
    const nextCls = qOn
      ? 'px-1.5 py-0.5 rounded bg-cyan-500/20 border border-cyan-400/60 text-cyan-300 text-[8.5px] font-extrabold cursor-pointer'
      : 'px-1.5 py-0.5 rounded bg-amber-500/20 border border-amber-400/60 text-amber-300 text-[8.5px] font-extrabold cursor-pointer';
    if (trBtn.textContent !== nextText) trBtn.textContent = nextText;
    if (trBtn.className !== nextCls) trBtn.className = nextCls;
  }
}

export function updateTransportIndicators() {
  const led = document.getElementById('transportLed');
  const lbl = document.getElementById('transportStatusLabel');
  if (led && lbl) {
    let ledCls;
    let lblText;
    let lblCls;
    if (state.isPlaying && state.metronome?.countInActive) {
      ledCls = 'w-2 h-2 rounded-full bg-amber-400 animate-pulse shrink-0';
      lblText = `CNT ${(state.metronome.countInBeat || 0) + 1}/4`;
      lblCls = 'font-bold text-amber-300 truncate';
    } else if (state.isRecording) {
      ledCls = 'w-2 h-2 rounded-full bg-red-500 rec-blink shrink-0';
      lblText = state.transportMode === 'CHAIN' ? 'CHAIN REC' : 'LIVE REC';
      lblCls = 'font-bold text-red-400 truncate';
    } else if (state.isPlaying) {
      ledCls = 'w-2 h-2 rounded-full bg-emerald-400 shadow-[0_0_8px_#34d399] shrink-0';
      lblText = state.transportMode === 'SONG'
        ? 'SONG PLAY'
        : (state.transportMode === 'CHAIN' ? 'CHAIN PLAY' : 'RUNNING');
      lblCls = 'font-bold text-emerald-400 truncate';
    } else {
      ledCls = 'w-2 h-2 rounded-full bg-zinc-700 shrink-0';
      lblText = 'STOPPED';
      lblCls = 'font-bold text-zinc-400 truncate';
    }
    if (led.className !== ledCls) led.className = ledCls;
    if (lbl.textContent !== lblText) lbl.textContent = lblText;
    if (lbl.className !== lblCls) lbl.className = lblCls;
  }

  document.querySelectorAll('.tr-mode-btn').forEach((btn) => {
    const active = btn.dataset.transportMode === state.transportMode;
    const nextCls = active
      ? 'tr-mode-btn px-1.5 py-0.5 rounded text-[8.5px] font-extrabold cursor-pointer bg-[#d93829] text-white'
      : 'tr-mode-btn px-1.5 py-0.5 rounded text-[8.5px] font-extrabold cursor-pointer text-zinc-400 hover:text-white';
    if (btn.className !== nextCls) btn.className = nextCls;
  });

  const clkBtn = document.getElementById('btnTransportMetronome');
  if (clkBtn) {
    const mode = state.metronome?.mode || 'OFF';
    const nextText = `CLK:${mode}`;
    const nextCls = mode === 'ON'
      ? 'px-1.5 py-0.5 rounded bg-emerald-500/25 border border-emerald-400/70 text-emerald-300 text-[8.5px] font-extrabold cursor-pointer'
      : (mode === 'REC'
        ? 'px-1.5 py-0.5 rounded bg-red-500/25 border border-red-400/70 text-red-300 text-[8.5px] font-extrabold cursor-pointer'
        : 'px-1.5 py-0.5 rounded bg-zinc-800 border border-zinc-600 text-zinc-400 text-[8.5px] font-extrabold cursor-pointer');
    if (clkBtn.textContent !== nextText) clkBtn.textContent = nextText;
    if (clkBtn.className !== nextCls) clkBtn.className = nextCls;
  }

  const cntBtn = document.getElementById('btnTransportCountIn');
  if (cntBtn) {
    const on = Boolean(state.metronome?.countIn);
    const nextText = on ? 'CNT:1B' : 'CNT:OFF';
    const nextCls = on
      ? 'px-1.5 py-0.5 rounded bg-amber-400/25 border border-amber-300/80 text-amber-200 text-[8.5px] font-extrabold cursor-pointer'
      : 'px-1.5 py-0.5 rounded bg-zinc-800 border border-zinc-600 text-zinc-400 text-[8.5px] font-extrabold cursor-pointer';
    if (cntBtn.textContent !== nextText) cntBtn.textContent = nextText;
    if (cntBtn.className !== nextCls) cntBtn.className = nextCls;
  }

  updateQuantizeButtons();
}

export function renderSequencerGrid() {
  if (!ensureSequencerGridBuilt()) return;

  for (let i = 0; i < STEP_COUNT; i++) {
    updateStepButtonVisual(i);
  }
  lastRenderedPlayheadStep = state.isPlaying ? state.currentStep : -1;
  sequencerGridDirty = false;

  const stepStr = String(state.sequencerUI.selectedStep + 1).padStart(2, '0');
  const detailBtn = document.getElementById('btnStepDetail');
  if (detailBtn) {
    const nextText = `DETAIL S${stepStr}`;
    const nextCls = state.sequencerUI.detailOpen
      ? 'hw-btn bg-amber-400 text-black border border-amber-200 text-[10px] font-mono-tech font-extrabold px-2 py-1 rounded-lg cursor-pointer'
      : 'hw-btn bg-zinc-800 hover:bg-zinc-700 text-amber-300 border border-amber-400/50 text-[10px] font-mono-tech font-bold px-2 py-1 rounded-lg cursor-pointer';
    if (detailBtn.textContent !== nextText) detailBtn.textContent = nextText;
    if (detailBtn.className !== nextCls) detailBtn.className = nextCls;
  }

  const copyBtn = document.getElementById('btnCopyScene');
  if (copyBtn) {
    const nextCls = state.sequencerUI.copyOverlayOpen
      ? 'hw-btn bg-cyan-400 text-black text-[10px] font-mono-tech font-extrabold px-2 py-1 rounded-lg cursor-pointer'
      : 'hw-btn bg-[#2f80ed] hover:bg-[#3d8ef8] text-white text-[10px] font-mono-tech font-bold px-2 py-1 rounded-lg cursor-pointer';
    if (copyBtn.className !== nextCls) copyBtn.className = nextCls;
  }

  const dockStepTag = document.getElementById('seqDockStepTag');
  if (dockStepTag) {
    const nextTag = `STEP ${stepStr}`;
    if (dockStepTag.textContent !== nextTag) dockStepTag.textContent = nextTag;
  }
}

export function openNoteDetailOverlay(stepIdx = state.sequencerUI.selectedStep) {
  state.sequencerUI.selectedStep = ((Math.floor(stepIdx) % STEP_COUNT) + STEP_COUNT) % STEP_COUNT;
  state.sequencerUI.selectedEventId = null;
  state.sequencerUI.copyOverlayOpen = false;
  state.sequencerUI.detailOpen = true;

  showDockView('seqDockDetail');
  renderNoteDetailOverlay();
  renderSequencerGrid();
  updateAllHUD();
}

export function closeNoteDetailOverlay() {
  state.sequencerUI.detailOpen = false;
  showDockView('seqDockDefault');
  renderSequencerGrid();
  updateAllHUD();
}

export function renderNoteDetailOverlay() {
  const tabsWrap = document.getElementById('seqDetailEventTabs');
  const pitchRow = document.getElementById('seqDetailPitchRow');
  const offVal = document.getElementById('seqDetailOffVal');
  const lenVal = document.getElementById('seqDetailLenVal');
  const audBtn = document.getElementById('btnSeqDetailAudition');
  const delBtn = document.getElementById('btnSeqDetailDelete');
  const offMinus = document.getElementById('btnSeqOffMinus');
  const offPlus = document.getElementById('btnSeqOffPlus');
  const lenMinus = document.getElementById('btnSeqLenMinus');
  const lenPlus = document.getElementById('btnSeqLenPlus');

  if (!tabsWrap || !pitchRow) return;

  const { sceneIdx, trackIdx, stepIdx, stepObj, activeEvent } = getSelectedStepAndEvent();
  tabsWrap.innerHTML = '';
  pitchRow.innerHTML = '';

  const stepLabel = document.createElement('span');
  stepLabel.className = 'text-[10px] font-extrabold text-amber-300 mr-1';
  stepLabel.textContent = `S${String(stepIdx + 1).padStart(2, '0')}`;
  tabsWrap.appendChild(stepLabel);

  stepObj.events.forEach((ev, idx) => {
    const isFocused = activeEvent && ev.id === activeEvent.id;
    const tab = document.createElement('button');
    tab.type = 'button';
    tab.dataset.eventId = ev.id;
    tab.className = isFocused
      ? 'hw-btn bg-amber-300 text-black px-2 py-0.5 rounded text-[10px] font-extrabold cursor-pointer'
      : 'hw-btn bg-zinc-800 hover:bg-zinc-700 text-zinc-300 border border-zinc-600 px-2 py-0.5 rounded text-[10px] font-bold cursor-pointer';
    tab.textContent = `EV #${idx + 1}`;
    tab.addEventListener('click', () => {
      state.sequencerUI.selectedEventId = ev.id;
      playClick(820);
      renderNoteDetailOverlay();
      updateAllHUD();
    });
    tabsWrap.appendChild(tab);
  });

  const hasEvent = Boolean(activeEvent);
  [audBtn, delBtn, offMinus, offPlus, lenMinus, lenPlus].forEach((b) => {
    if (!b) return;
    b.disabled = !hasEvent;
    b.classList.toggle('opacity-40', !hasEvent);
    b.classList.toggle('cursor-not-allowed', !hasEvent);
  });

  if (!activeEvent) {
    const emptyMsg = document.createElement('span');
    emptyMsg.className = 'text-[10px] text-zinc-400';
    emptyMsg.textContent = 'NO EVENTS ON THIS STEP · TAP "+ EV" TO ADD ONE';
    pitchRow.appendChild(emptyMsg);
    if (offVal) offVal.textContent = '+0%';
    if (lenVal) lenVal.textContent = '--';
    return;
  }

  // Render editable pitch chips for the focused event
  activeEvent.midiNotes.forEach((midi, notePos) => {
    const chip = document.createElement('span');
    chip.className = 'inline-flex items-center gap-0.5 bg-zinc-800 border border-zinc-600 rounded-md px-1.5 py-0.5 text-[10px] font-bold text-white';

    const dn = document.createElement('button');
    dn.type = 'button';
    dn.className = 'text-zinc-300 hover:text-white px-1 cursor-pointer font-extrabold';
    dn.textContent = '−';
    dn.title = 'Pitch down 1 semitone';
    dn.addEventListener('click', () => {
      const nextNotes = [...activeEvent.midiNotes];
      nextNotes[notePos] = clampMidi(nextNotes[notePos] - 1);
      updateEventInStep(state.scenes[sceneIdx], trackIdx, stepIdx, activeEvent.id, { midiNotes: nextNotes });
      auditionTrackEvent(trackIdx, activeEvent);
      renderNoteDetailOverlay();
      renderSequencerGrid();
      updateAllHUD();
    });

    const lbl = document.createElement('span');
    lbl.className = 'text-cyan-300 px-0.5';
    lbl.textContent = formatMidiNote(midi);

    const up = document.createElement('button');
    up.type = 'button';
    up.className = 'text-zinc-300 hover:text-white px-1 cursor-pointer font-extrabold';
    up.textContent = '+';
    up.title = 'Pitch up 1 semitone';
    up.addEventListener('click', () => {
      const nextNotes = [...activeEvent.midiNotes];
      nextNotes[notePos] = clampMidi(nextNotes[notePos] + 1);
      updateEventInStep(state.scenes[sceneIdx], trackIdx, stepIdx, activeEvent.id, { midiNotes: nextNotes });
      auditionTrackEvent(trackIdx, activeEvent);
      renderNoteDetailOverlay();
      renderSequencerGrid();
      updateAllHUD();
    });

    chip.appendChild(dn);
    chip.appendChild(lbl);
    chip.appendChild(up);

    if (activeEvent.midiNotes.length > 1) {
      const rm = document.createElement('button');
      rm.type = 'button';
      rm.className = 'text-red-400 hover:text-red-300 pl-1 cursor-pointer font-extrabold';
      rm.textContent = '×';
      rm.title = 'Remove pitch from chord';
      rm.addEventListener('click', () => {
        const nextNotes = activeEvent.midiNotes.filter((_, p) => p !== notePos);
        updateEventInStep(state.scenes[sceneIdx], trackIdx, stepIdx, activeEvent.id, {
          midiNotes: nextNotes,
          isChordGroup: nextNotes.length > 1
        });
        renderNoteDetailOverlay();
        renderSequencerGrid();
        updateAllHUD();
      });
      chip.appendChild(rm);
    }

    pitchRow.appendChild(chip);
  });

  const addPitchBtn = document.createElement('button');
  addPitchBtn.type = 'button';
  addPitchBtn.className = 'hw-btn bg-zinc-800 hover:bg-zinc-700 border border-emerald-500/50 text-emerald-300 text-[9px] font-extrabold px-2 py-0.5 rounded cursor-pointer';
  addPitchBtn.textContent = '+NOTE';
  addPitchBtn.title = 'Add another pitch to this event';
  addPitchBtn.addEventListener('click', () => {
    const topNote = activeEvent.midiNotes[activeEvent.midiNotes.length - 1] ?? 60;
    const nextNotes = [...activeEvent.midiNotes, clampMidi(topNote + 4)];
    updateEventInStep(state.scenes[sceneIdx], trackIdx, stepIdx, activeEvent.id, {
      midiNotes: nextNotes,
      isChordGroup: nextNotes.length > 1
    });
    renderNoteDetailOverlay();
    renderSequencerGrid();
    updateAllHUD();
  });
  pitchRow.appendChild(addPitchBtn);

  const offsetPct = Math.round(getSubStepOffset(activeEvent.onsetStep) * 100);
  if (offVal) offVal.textContent = `+${offsetPct}%`;
  if (lenVal) lenVal.textContent = `${activeEvent.durationSteps.toFixed(2)}st`;
}

export function openCopySceneOverlay() {
  state.sequencerUI.detailOpen = false;
  state.sequencerUI.copyOverlayOpen = true;
  state.sequencerUI.copyDestScene = (state.currentScene + 1) % SCENE_COUNT;

  showDockView('seqDockCopy');
  renderCopySceneOverlay();
  renderSequencerGrid();
  updateAllHUD();
}

export function closeCopySceneOverlay() {
  state.sequencerUI.copyOverlayOpen = false;
  showDockView('seqDockDefault');
  renderSequencerGrid();
  updateAllHUD();
}

export function renderCopySceneOverlay() {
  const srcTag = document.getElementById('copyDockSourceTag');
  const select = document.getElementById('copyDestSelect');
  const confirmBtn = document.getElementById('btnCopySceneConfirm');
  if (!select || !confirmBtn) return;

  const src = state.currentScene;
  const dest = ((state.sequencerUI.copyDestScene % SCENE_COUNT) + SCENE_COUNT) % SCENE_COUNT;
  state.sequencerUI.copyDestScene = dest;

  if (srcTag) {
    srcTag.textContent = `COPY SCN ${formatSceneNum(src)} → DEST:`;
  }

  if (select.options.length !== SCENE_COUNT) {
    select.innerHTML = '';
    for (let i = 0; i < SCENE_COUNT; i++) {
      const opt = document.createElement('option');
      opt.value = String(i);
      opt.textContent = `SCN ${formatSceneNum(i)}`;
      select.appendChild(opt);
    }
  }
  select.value = String(dest);

  if (dest === src) {
    confirmBtn.disabled = true;
    confirmBtn.textContent = 'SAME SCENE';
    confirmBtn.className = 'hw-btn bg-zinc-800 text-zinc-500 border border-zinc-700 py-1.5 px-3 rounded-lg text-xs font-extrabold tracking-wider cursor-not-allowed';
  } else if (isSceneEmpty(state.scenes[dest])) {
    confirmBtn.disabled = false;
    confirmBtn.textContent = `COPY TO SCN ${formatSceneNum(dest)}`;
    confirmBtn.className = 'hw-btn bg-[#2f80ed] hover:bg-[#3d8ef8] text-white py-1.5 px-3 rounded-lg text-xs font-extrabold tracking-wider cursor-pointer';
  } else {
    confirmBtn.disabled = false;
    confirmBtn.textContent = `OVERWRITE SCN ${formatSceneNum(dest)}`;
    confirmBtn.className = 'hw-btn bg-[#d93829] hover:bg-[#eb493a] text-white py-1.5 px-3 rounded-lg text-xs font-extrabold tracking-wider cursor-pointer';
  }

  // Update Left Display source/destination preview & overwrite warning
  updateAllHUD();
}

export function closeSequencerOverlays() {
  state.sequencerUI.detailOpen = false;
  state.sequencerUI.copyOverlayOpen = false;
  showDockView('seqDockDefault');
  renderSequencerGrid();
  updateAllHUD();
}

export function hasOpenSequencerOverlay() {
  return Boolean(state.sequencerUI.detailOpen || state.sequencerUI.copyOverlayOpen);
}

export function startTransport({ modeOverride = null } = {}) {
  hideTransportChainAuthStrip();
  const targetMode = modeOverride || state.transportMode;
  if (targetMode === 'SONG' && (!state.song?.blocks || state.song.blocks.length === 0)) {
    state.songUI.feedbackText = 'SONG EMPTY — ADD SCENES IN 04. SONG / SCENE BEFORE PLAYING SONG';
    state.songUI.feedbackTone = 'warn';
    playClick(340);
    updateAllHUD();
    return false;
  }
  const ok = sequencerEngine.start({ record: false, modeOverride });
  renderSequencerGrid();
  updateTransportIndicators();
  onExternalSyncCb();
  updateAllHUD();
  return ok;
}

export function stopTransport(resetStep = true) {
  hideTransportChainAuthStrip();
  finalizeActiveMutateGesture({ handoff: false });
  sequencerEngine.stop(resetStep);
  syncMutatorForActiveTrack();
  updateTransportIndicators();
  renderSequencerGrid();
  onExternalSyncCb();
  updateAllHUD();
}

export function setTransportMode(mode) {
  hideTransportChainAuthStrip();
  const next = sequencerEngine.setTransportMode(mode);
  playClick(860);
  updateTransportIndicators();
  renderSequencerGrid();
  onExternalSyncCb();
  updateAllHUD();
  return next;
}

export function cycleMetronomeMode() {
  const order = ['OFF', 'REC', 'ON'];
  const cur = state.metronome?.mode || 'OFF';
  const next = order[(order.indexOf(cur) + 1) % order.length];
  sequencerEngine.setMetronomeMode(next);
  markProjectDirty();
  playClick(next === 'OFF' ? 520 : (next === 'REC' ? 920 : 1140));
  updateTransportIndicators();
  updateAllHUD();
  return next;
}

export function toggleCountIn() {
  const next = !state.metronome?.countIn;
  sequencerEngine.setCountIn(next);
  markProjectDirty();
  playClick(next ? 1060 : 580);
  updateTransportIndicators();
  updateAllHUD();
  return next;
}

/**
 * Toggles Live REC with safe CHAIN overdub guard:
 * - In SONG mode: switches cleanly to LOOP or informs user (recording happens in LOOP or CHAIN).
 * - In CHAIN mode: verifies active-track conflicts before recording; if conflict exists and
 *   `overdubAuthorized` is false (unless `forceAuth === true`), surfaces inline authorization strip
 *   and never silently overwrites.
 */
export function requestLiveRecToggle({ forceAuth = false } = {}) {
  const nextRec = !state.isRecording;
  if (!nextRec) {
    hideTransportChainAuthStrip();
    finalizeActiveMutateGesture({ handoff: true });
    sequencerEngine.setRecording(false);
    playClick(520);
    updateTransportIndicators();
    renderSequencerGrid();
    onExternalSyncCb();
    updateAllHUD();
    return false;
  }

  if (state.transportMode === 'SONG') {
    state.songUI.feedbackText = 'SWITCH TO LOOP OR CHAIN MODE TO RECORD (SONG PLAYS ARRANGEMENT)';
    state.songUI.feedbackTone = 'warn';
    playClick(360);
    updateAllHUD();
    return false;
  }

  if (state.transportMode === 'CHAIN') {
    if (forceAuth) {
      state.chain.overdubAuthorized = true;
    }
    const safety = evaluateChainRecordingSafety(state, state.activeTrack);
    if (!safety.valid) {
      state.songUI.feedbackText = 'CHAIN EMPTY — SELECT CHAIN SCENES IN 04. SONG / SCENE';
      state.songUI.feedbackTone = 'warn';
      playClick(340);
      updateAllHUD();
      return false;
    }
    if (safety.needsAuth) {
      playClick(380);
      showTransportChainAuthStrip(safety.trackConflictScenes);
      return false;
    }
  }

  hideTransportChainAuthStrip();
  sequencerEngine.setRecording(true);
  playClick(1280);
  updateTransportIndicators();
  renderSequencerGrid();
  onExternalSyncCb();
  updateAllHUD();
  return state.isRecording;
}

export function getSequencerClockPosition() {
  return sequencerEngine.getCurrentAudioPosition();
}

export function getEffectiveTrackMutateXY(trackIndex = state.activeTrack) {
  return sequencerEngine.getEffectiveTrackXY(trackIndex);
}

export function resyncTrackDspAutomation(trackIndex = state.activeTrack) {
  sequencerEngine.resyncTrackAutomation(trackIndex);
}

export function toggleQuantize() {
  sequencerEngine.setQuantize(!state.quantizeEnabled);
  markProjectDirty();
  playClick(state.quantizeEnabled ? 1020 : 680);
  updateQuantizeButtons();
  state.sequencerUI.feedbackText = state.quantizeEnabled
    ? 'REC QUANTIZE ON (NEAREST 16TH STEP)'
    : 'REC QUANTIZE OFF (EXACT PERFORMED TIMING)';
  updateAllHUD();
}

export function requestSceneChange(targetSceneIndex) {
  return sequencerEngine.requestSceneChange(targetSceneIndex);
}

export function stepSceneSelection(delta) {
  const base = state.isPlaying && state.queuedScene !== null ? state.queuedScene : state.currentScene;
  const target = ((base + delta) % SCENE_COUNT + SCENE_COUNT) % SCENE_COUNT;
  return requestSceneChange(target);
}

export function updateSequencerBpm(newBpm) {
  const bpm = sequencerEngine.updateBpm(newBpm);
  markProjectDirty();
  onExternalSyncCb();
  updateAllHUD();
  return bpm;
}

export function recordLiveNoteOn(recordKey, payload) {
  return sequencerEngine.recordNoteOn(recordKey, payload);
}

export function recordLiveNoteOff(recordKey) {
  return sequencerEngine.recordNoteOff(recordKey);
}

export function initSequencer({ onExternalSync } = {}) {
  if (typeof onExternalSync === 'function') {
    onExternalSyncCb = onExternalSync;
  }
  // Quantize toggles (in SEQ-16 toolbar & persistent Right Transport bar)
  const seqQBtn = document.getElementById('btnSeqQuantize');
  if (seqQBtn) seqQBtn.addEventListener('click', toggleQuantize);
  const trQBtn = document.getElementById('btnTransportQuantize');
  if (trQBtn) trQBtn.addEventListener('click', toggleQuantize);

  // Quick Step Prev / Next / Add / Edit in default dock
  const stepPrevBtn = document.getElementById('btnSeqStepPrev');
  const stepNextBtn = document.getElementById('btnSeqStepNext');
  if (stepPrevBtn) {
    stepPrevBtn.addEventListener('click', () => {
      state.sequencerUI.selectedStep = (state.sequencerUI.selectedStep + STEP_COUNT - 1) % STEP_COUNT;
      state.sequencerUI.selectedEventId = null;
      playClick(700);
      renderSequencerGrid();
      updateAllHUD();
    });
  }
  if (stepNextBtn) {
    stepNextBtn.addEventListener('click', () => {
      state.sequencerUI.selectedStep = (state.sequencerUI.selectedStep + 1) % STEP_COUNT;
      state.sequencerUI.selectedEventId = null;
      playClick(780);
      renderSequencerGrid();
      updateAllHUD();
    });
  }

  const addEventAtSelectedStep = () => {
    const stepIdx = state.sequencerUI.selectedStep;
    const defaultMidi = getDefaultStepMidi();
    const ev = addEventToStep(state.scenes[state.currentScene], state.activeTrack, stepIdx, {
      midiNotes: [defaultMidi],
      onsetStep: stepIdx,
      durationSteps: DEFAULT_EVENT_DURATION_STEPS,
      isChordGroup: false
    });
    state.sequencerUI.selectedEventId = ev.id;
    auditionTrackEvent(state.activeTrack, ev);
    renderSequencerGrid();
    if (state.sequencerUI.detailOpen) renderNoteDetailOverlay();
    updateAllHUD();
  };

  const quickAddBtn = document.getElementById('btnSeqQuickAdd');
  if (quickAddBtn) quickAddBtn.addEventListener('click', addEventAtSelectedStep);

  const openDetailQuickBtn = document.getElementById('btnSeqOpenDetail');
  if (openDetailQuickBtn) {
    openDetailQuickBtn.addEventListener('click', () => {
      playClick(880);
      openNoteDetailOverlay(state.sequencerUI.selectedStep);
    });
  }

  // Step Detail toolbar toggle
  const detailBtn = document.getElementById('btnStepDetail');
  if (detailBtn) {
    detailBtn.addEventListener('click', () => {
      playClick(880);
      if (state.sequencerUI.detailOpen) {
        closeNoteDetailOverlay();
      } else {
        openNoteDetailOverlay(state.sequencerUI.selectedStep);
      }
    });
  }

  const detailClose = document.getElementById('btnSeqDetailClose');
  if (detailClose) {
    detailClose.addEventListener('click', () => {
      playClick(540);
      closeNoteDetailOverlay();
    });
  }

  const detailAdd = document.getElementById('btnSeqDetailAddEvent');
  if (detailAdd) detailAdd.addEventListener('click', addEventAtSelectedStep);

  const detailAudition = document.getElementById('btnSeqDetailAudition');
  if (detailAudition) {
    detailAudition.addEventListener('click', () => {
      const { trackIdx, activeEvent } = getSelectedStepAndEvent();
      if (activeEvent) auditionTrackEvent(trackIdx, activeEvent);
    });
  }

  const detailDelete = document.getElementById('btnSeqDetailDelete');
  if (detailDelete) {
    detailDelete.addEventListener('click', () => {
      const { sceneIdx, trackIdx, stepIdx, activeEvent } = getSelectedStepAndEvent();
      if (!activeEvent) return;
      deleteEventFromStep(state.scenes[sceneIdx], trackIdx, stepIdx, activeEvent.id);
      state.sequencerUI.selectedEventId = null;
      playClick(420);
      renderNoteDetailOverlay();
      renderSequencerGrid();
      updateAllHUD();
    });
  }

  const offMinus = document.getElementById('btnSeqOffMinus');
  if (offMinus) {
    offMinus.addEventListener('click', () => {
      const { sceneIdx, trackIdx, stepIdx, activeEvent } = getSelectedStepAndEvent();
      if (!activeEvent) return;
      const nextOff = Math.max(0, Math.round((getSubStepOffset(activeEvent.onsetStep) - 0.05) * 100) / 100);
      updateEventInStep(state.scenes[sceneIdx], trackIdx, stepIdx, activeEvent.id, { subStepOffset: nextOff });
      renderNoteDetailOverlay();
      renderSequencerGrid();
      updateAllHUD();
    });
  }

  const offPlus = document.getElementById('btnSeqOffPlus');
  if (offPlus) {
    offPlus.addEventListener('click', () => {
      const { sceneIdx, trackIdx, stepIdx, activeEvent } = getSelectedStepAndEvent();
      if (!activeEvent) return;
      const nextOff = Math.min(0.95, Math.round((getSubStepOffset(activeEvent.onsetStep) + 0.05) * 100) / 100);
      updateEventInStep(state.scenes[sceneIdx], trackIdx, stepIdx, activeEvent.id, { subStepOffset: nextOff });
      renderNoteDetailOverlay();
      renderSequencerGrid();
      updateAllHUD();
    });
  }

  const lenMinus = document.getElementById('btnSeqLenMinus');
  if (lenMinus) {
    lenMinus.addEventListener('click', () => {
      const { sceneIdx, trackIdx, stepIdx, activeEvent } = getSelectedStepAndEvent();
      if (!activeEvent) return;
      const stepDelta = activeEvent.durationSteps > 2 ? 0.5 : 0.25;
      updateEventInStep(state.scenes[sceneIdx], trackIdx, stepIdx, activeEvent.id, {
        durationSteps: Math.max(0.25, Math.round((activeEvent.durationSteps - stepDelta) * 100) / 100)
      });
      renderNoteDetailOverlay();
      updateAllHUD();
    });
  }

  const lenPlus = document.getElementById('btnSeqLenPlus');
  if (lenPlus) {
    lenPlus.addEventListener('click', () => {
      const { sceneIdx, trackIdx, stepIdx, activeEvent } = getSelectedStepAndEvent();
      if (!activeEvent) return;
      const stepDelta = activeEvent.durationSteps >= 16 ? 2.0 : (activeEvent.durationSteps >= 2 ? 0.5 : 0.25);
      updateEventInStep(state.scenes[sceneIdx], trackIdx, stepIdx, activeEvent.id, {
        durationSteps: Math.min(MAX_DURATION_STEPS, Math.round((activeEvent.durationSteps + stepDelta) * 100) / 100)
      });
      markProjectDirty();
      renderNoteDetailOverlay();
      updateAllHUD();
    });
  }

  // RND PAT — generates real sample events (ZERO oscillator fallback)
  document.getElementById('btnRndSteps').addEventListener('click', () => {
    const scene = state.scenes[state.currentScene];
    const trackIdx = state.activeTrack;
    const rootSemi = ROOT_NOTES[state.chordmatik.rootIndex]?.semi ?? 0;

    for (let i = 0; i < STEP_COUNT; i++) {
      const stepObj = migrateStep(scene[trackIdx][i], i);
      stepObj.events = [];
      const active = Math.random() > (i % 4 === 0 ? 0.25 : 0.72);
      if (active) {
        addEventToStep(scene, trackIdx, i, {
          midiNotes: [clampMidi(60 + rootSemi + (i % 7) * 2)],
          onsetStep: i,
          durationSteps: DEFAULT_EVENT_DURATION_STEPS,
          isChordGroup: false
        });
      } else {
        stepObj.active = false;
        stepObj.midiNotes = null;
      }
    }

    markProjectDirty();
    auditionTrackEvent(trackIdx, {
      midiNotes: [clampMidi(60 + rootSemi)],
      isChordGroup: false,
      durationSteps: 1.0
    });
    state.sequencerUI.selectedEventId = null;
    state.sequencerUI.feedbackText = `RANDOM PATTERN GENERATED ON TRK ${trackIdx + 1}`;
    renderSequencerGrid();
    if (state.sequencerUI.detailOpen) renderNoteDetailOverlay();
    onExternalSyncCb();
    updateAllHUD();
  });

  // Copy Entire Scene dock controls
  const btnCopyScene = document.getElementById('btnCopyScene');
  if (btnCopyScene) {
    btnCopyScene.addEventListener('click', () => {
      playClick(900);
      if (state.sequencerUI.copyOverlayOpen) {
        closeCopySceneOverlay();
      } else {
        openCopySceneOverlay();
      }
    });
  }

  const copyCancel = document.getElementById('btnCopySceneCancel');
  if (copyCancel) copyCancel.addEventListener('click', () => { playClick(520); closeCopySceneOverlay(); });

  const copyDestSelect = document.getElementById('copyDestSelect');
  if (copyDestSelect) {
    copyDestSelect.addEventListener('change', () => {
      state.sequencerUI.copyDestScene = Number(copyDestSelect.value) || 0;
      renderCopySceneOverlay();
    });
  }

  const stepCopyDest = (delta) => {
    state.sequencerUI.copyDestScene = ((state.sequencerUI.copyDestScene + delta) % SCENE_COUNT + SCENE_COUNT) % SCENE_COUNT;
    playClick(760);
    renderCopySceneOverlay();
  };
  const copyPrev = document.getElementById('copyDestPrev');
  const copyNext = document.getElementById('copyDestNext');
  const copyPlus8 = document.getElementById('copyDestPlus8');
  if (copyPrev) copyPrev.addEventListener('click', () => stepCopyDest(-1));
  if (copyNext) copyNext.addEventListener('click', () => stepCopyDest(1));
  if (copyPlus8) copyPlus8.addEventListener('click', () => stepCopyDest(8));

  const copyConfirm = document.getElementById('btnCopySceneConfirm');
  if (copyConfirm) {
    copyConfirm.addEventListener('click', () => {
      const src = state.currentScene;
      const dest = state.sequencerUI.copyDestScene;
      const res = copyEntireScene(state.scenes, src, dest);
      if (res.copied) {
        markProjectDirty();
        playClick(1120);
        state.sequencerUI.feedbackText = `COPIED ENTIRE SCN ${formatSceneNum(src)} → SCN ${formatSceneNum(dest)} (SOURCE PRESERVED)`;
        onExternalSyncCb();
        closeCopySceneOverlay();
      }
    });
  }

  // Clear active track steps in current scene (preserves X/Y automation)
  document.getElementById('btnClearSteps').addEventListener('click', () => {
    const steps = state.scenes[state.currentScene][state.activeTrack];
    steps.forEach((rawStep, i) => {
      const st = migrateStep(rawStep, i);
      st.events = [];
      st.active = false;
      st.midiNotes = null;
    });
    markProjectDirty();
    state.sequencerUI.selectedEventId = null;
    playClick(380);
    state.sequencerUI.feedbackText = `CLEARED ALL STEPS ON TRK ${state.activeTrack + 1}`;
    renderSequencerGrid();
    if (state.sequencerUI.detailOpen) renderNoteDetailOverlay();
    onExternalSyncCb();
    updateAllHUD();
  });

  // Persistent Transport Mode (LOOP / CHAIN / SONG), Metronome & Count-In
  document.querySelectorAll('.tr-mode-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      setTransportMode(btn.dataset.transportMode);
    });
  });

  const clkBtn = document.getElementById('btnTransportMetronome');
  if (clkBtn) clkBtn.addEventListener('click', cycleMetronomeMode);

  const cntBtn = document.getElementById('btnTransportCountIn');
  if (cntBtn) cntBtn.addEventListener('click', toggleCountIn);

  const authChainBtn = document.getElementById('btnTransportAuthChain');
  if (authChainBtn) {
    authChainBtn.addEventListener('click', () => {
      requestLiveRecToggle({ forceAuth: true });
    });
  }
  const cancelAuthBtn = document.getElementById('btnTransportCancelAuth');
  if (cancelAuthBtn) {
    cancelAuthBtn.addEventListener('click', () => {
      hideTransportChainAuthStrip();
      playClick(460);
    });
  }

  // Transport Controls (Right Performance Console)
  document.getElementById('btnPlay').addEventListener('click', () => {
    if (!state.isPlaying) startTransport();
  });

  document.getElementById('btnStop').addEventListener('click', () => {
    stopTransport(true);
    stopAllPerformanceAudio();
    playClick(400);
  });

  document.getElementById('btnLiveRec').addEventListener('click', () => {
    requestLiveRecToggle();
  });

  showDockView('seqDockDefault');
  updateQuantizeButtons();
  updateTransportIndicators();
}
