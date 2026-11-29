/**
 * MiniMatik — Mode 01 Sampler UI & PR02 Real Soundbank Integration
 *
 * Right Control Surface owns all 19 slot pads and shallow contextual action
 * strips (Record/Stop, Import, Preview/Stop, Assign T1-T7, Clear Confirm/Cancel).
 * Left Display (via display.js) shows slot metadata, waveform, recording timer,
 * decoding status, track assignment map, destructive warnings, and feedback.
 */
import { state, getLoadedCount, markProjectDirty } from './state.js';
import {
  formatSlotNumber,
  formatDuration,
  buildRecordingName,
  getTracksForSlot,
  storeSampleInSlot,
  assignSlotToTrack,
  clearSlot
} from './soundbank-state.js';
import { decodeFile, decodeRecordedBlob } from './sample-decoder.js';
import { checkRecordingSupport, createRecorderController } from './sample-recorder.js';
import { createSamplePreviewPlayer } from './sample-preview.js';
import { audioCtxManager, sampleVoiceEngine } from './audio.js';
import { updateAllHUD, syncLeftRecordTimer } from './display.js';

let onTracksChangedCallback = () => {};
let importCancelFallbackTimer = null;

const STRIP_IDS = [
  'samplerStripIdle',
  'samplerStripAcquire',
  'samplerStripRecord',
  'samplerStripAssign',
  'samplerStripClear',
  'samplerStripDecoding'
];

function showContextStrip(activeId) {
  STRIP_IDS.forEach((id) => {
    const el = document.getElementById(id);
    if (!el) return;
    if (id === activeId) {
      el.classList.remove('hidden');
      el.classList.add('flex');
    } else {
      el.classList.add('hidden');
      el.classList.remove('flex');
    }
  });
}

const samplePreview = createSamplePreviewPlayer(audioCtxManager, {
  onStateChange: ({ playing, slotIndex }) => {
    state.samplerUI.previewSlot = playing ? slotIndex : null;
    renderSoundbankGrid();
    updateAllHUD();
  }
});

const sampleRecorder = createRecorderController({
  onStateChange: (recStatus) => {
    state.samplerUI.recordStatus = recStatus;
    updateRecordingStripState();
    updateAllHUD();
  },
  onTick: (elapsedMs) => {
    state.samplerUI.recordElapsedMs = elapsedMs;
    syncLeftRecordTimer(elapsedMs);
  }
});

export function isSamplerBusy() {
  return sampleRecorder.isBusy() || state.samplerUI.isDecoding;
}

export function stopSamplePreview() {
  samplePreview.stop();
}

export function cleanupSamplerResources() {
  sampleRecorder.forceCleanup();
  samplePreview.stop();
}

export function setSamplerFeedback(message, tone = 'neutral') {
  state.samplerUI.feedbackText = message;
  state.samplerUI.feedbackTone = tone;
  updateAllHUD();
}

export function updateSamplerActionButtons() {
  const sel = state.soundbank[state.selectedSlot];
  const isLoaded = Boolean(sel && sel.loaded && sel.buffer);
  const isPreviewingSel = state.samplerUI.previewSlot === state.selectedSlot;
  const busy = isSamplerBusy();

  const btnAcquire = document.getElementById('btnAcquireSlot');
  const btnPreview = document.getElementById('btnPreviewSample');
  const btnAssign = document.getElementById('btnAssignSlot');
  const btnClear = document.getElementById('btnClearSlot');

  if (btnAcquire) {
    if (isLoaded) {
      btnAcquire.classList.add('hidden');
    } else {
      btnAcquire.classList.remove('hidden');
      btnAcquire.disabled = busy;
    }
  }

  if (btnPreview) {
    btnPreview.disabled = !isLoaded || busy;
    if (isLoaded && !busy) {
      if (isPreviewingSel) {
        btnPreview.textContent = '■ STOP';
        btnPreview.className = 'hw-btn bg-amber-400 hover:bg-amber-300 text-black text-[11px] font-bold px-2.5 py-1.5 rounded-lg cursor-pointer';
      } else {
        btnPreview.textContent = '▶ PREVIEW';
        btnPreview.className = 'hw-btn bg-[#27ae60] hover:bg-[#2ecc71] text-white text-[11px] font-bold px-2.5 py-1.5 rounded-lg cursor-pointer';
      }
    } else {
      btnPreview.textContent = '▶ PREVIEW';
      btnPreview.className = 'hw-btn bg-zinc-800 text-zinc-500 border border-zinc-700 text-[11px] font-bold px-2.5 py-1.5 rounded-lg cursor-not-allowed';
    }
  }

  if (btnAssign) {
    btnAssign.disabled = !isLoaded || busy;
    btnAssign.className = (isLoaded && !busy)
      ? 'hw-btn bg-[#2f80ed] hover:bg-[#3d8ef8] text-white text-[11px] font-bold px-2.5 py-1.5 rounded-lg cursor-pointer'
      : 'hw-btn bg-zinc-800 text-zinc-500 border border-zinc-700 text-[11px] font-bold px-2.5 py-1.5 rounded-lg cursor-not-allowed';
  }

  if (btnClear) {
    btnClear.disabled = !isLoaded || busy;
    btnClear.className = (isLoaded && !busy)
      ? 'hw-btn bg-zinc-700 hover:bg-[#d93829] text-zinc-100 text-[11px] font-bold px-2.5 py-1.5 rounded-lg cursor-pointer'
      : 'hw-btn bg-zinc-800 text-zinc-500 border border-zinc-700 text-[11px] font-bold px-2.5 py-1.5 rounded-lg cursor-not-allowed';
  }
}

export function renderSoundbankGrid() {
  const grid = document.getElementById('soundbankGrid');
  if (!grid) return;
  grid.innerHTML = '';

  const sel = state.soundbank[state.selectedSlot];
  const slotIdEl = document.getElementById('samplerSlotId');
  if (slotIdEl) slotIdEl.textContent = formatSlotNumber(state.selectedSlot);

  const slotBadge = document.getElementById('samplerSlotBadge');
  if (slotBadge) {
    if (sel && sel.loaded && sel.buffer) {
      slotBadge.textContent = sel.name;
      slotBadge.className = 'text-[10px] px-1.5 py-0.5 rounded bg-emerald-950/70 border border-emerald-500/40 text-emerald-300 font-bold truncate max-w-[140px]';
    } else {
      slotBadge.textContent = 'EMPTY';
      slotBadge.className = 'text-[10px] px-1.5 py-0.5 rounded bg-zinc-800 text-zinc-400 font-bold';
    }
  }

  updateSamplerActionButtons();

  state.soundbank.forEach((slot, idx) => {
    const isSel = idx === state.selectedSlot;
    const isPreviewing = state.samplerUI.previewSlot === idx;
    const assignedTracks = getTracksForSlot(state.tracks, idx);
    const slotNum = formatSlotNumber(idx);

    const pad = document.createElement('button');
    pad.type = 'button';
    pad.dataset.slotIndex = String(idx);
    pad.dataset.slotLoaded = slot.loaded ? 'true' : 'false';
    pad.setAttribute('aria-label', slot.loaded
      ? `Slot ${slotNum}: ${slot.name}`
      : `Slot ${slotNum}: Empty`);

    pad.className = `hw-btn p-1.5 rounded-xl font-mono-tech text-left flex flex-col justify-between h-14 sm:h-16 cursor-pointer border ${
      isPreviewing
        ? 'ring-2 ring-emerald-400 border-emerald-300 bg-zinc-700'
        : (isSel
          ? 'ring-2 ring-amber-300 border-white ' + (slot.loaded ? 'bg-zinc-700' : 'bg-zinc-800')
          : (slot.loaded ? 'bg-zinc-800 border-zinc-600 hover:bg-zinc-700' : 'bg-[#16181c] border-zinc-800 hover:border-zinc-600'))
    }`;

    const topRow = document.createElement('div');
    topRow.className = 'flex items-center justify-between w-full gap-1';

    const numSpan = document.createElement('span');
    numSpan.className = `text-[11px] font-extrabold ${slot.loaded ? 'text-white' : 'text-zinc-500'}`;
    numSpan.textContent = slotNum;
    topRow.appendChild(numSpan);

    const rightMeta = document.createElement('div');
    rightMeta.className = 'flex items-center gap-1';

    if (slot.loaded && assignedTracks.length > 0) {
      const badge = document.createElement('span');
      badge.className = 'text-[7px] font-extrabold px-1 rounded bg-black/60 text-amber-300 leading-tight';
      badge.textContent = assignedTracks.length === 1
        ? `T${assignedTracks[0] + 1}`
        : `T${assignedTracks[0] + 1}+`;
      rightMeta.appendChild(badge);
    }

    const dot = document.createElement('span');
    if (isPreviewing) {
      dot.className = 'w-2 h-2 rounded-full bg-emerald-400 shadow-[0_0_8px_#34d399] animate-pulse';
    } else if (slot.loaded) {
      dot.className = 'w-2 h-2 rounded-full';
      dot.style.background = slot.color;
      dot.style.boxShadow = `0 0 6px ${slot.color}`;
    } else {
      dot.className = 'w-2 h-2 rounded-full border border-zinc-600';
    }
    rightMeta.appendChild(dot);
    topRow.appendChild(rightMeta);

    const nameRow = document.createElement('div');
    nameRow.className = `text-[8px] truncate w-full ${slot.loaded ? 'text-amber-300 font-bold' : 'text-zinc-600'}`;
    nameRow.textContent = slot.loaded ? slot.name : 'EMPTY';

    pad.appendChild(topRow);
    pad.appendChild(nameRow);

    pad.addEventListener('click', () => {
      if (isSamplerBusy()) return;

      state.selectedSlot = idx;
      if (!slot.loaded) {
        renderSoundbankGrid();
        openSamplerOverlay('acquire', idx);
        return;
      }

      // Selecting a loaded slot exits any prior contextual strip cleanly
      if (state.samplerUI.overlayMode) {
        closeSamplerOverlay();
      }
      // Selecting a loaded slot does NOT overwrite track routing or play fake oscillator audio.
      state.samplerUI.feedbackText = `Selected S${slotNum} "${slot.name}" (${formatDuration(slot.duration)}) — tap PREVIEW, ASSIGN, or CLR.`;
      state.samplerUI.feedbackTone = 'neutral';
      renderSoundbankGrid();
      updateAllHUD();
    });

    grid.appendChild(pad);
  });
}

export function updateAcquireRoutingHint() {
  // Routing preview is rendered live on the LEFT DISPLAY via updateAllHUD()
  updateAllHUD();
}

function updateRecordingStripState() {
  const status = state.samplerUI.recordStatus;
  const led = document.getElementById('samplerRecordLed');
  const tag = document.getElementById('samplerRecordTag');
  const stopBtn = document.getElementById('btnRecordStop');
  const cancelBtn = document.getElementById('btnRecordCancel');
  if (state.samplerUI.overlayMode !== 'record' || !led || !tag || !stopBtn || !cancelBtn) return;

  const slotNum = formatSlotNumber(state.samplerUI.targetSlot);

  if (status === 'requesting') {
    led.className = 'w-2.5 h-2.5 rounded-full bg-amber-400 animate-pulse shrink-0';
    tag.textContent = `MIC S${slotNum}: REQUESTING`;
    tag.className = 'text-xs font-extrabold text-amber-300 truncate';
    stopBtn.disabled = true;
    stopBtn.className = 'hw-btn bg-zinc-800 text-zinc-500 border border-zinc-700 py-1.5 px-4 rounded-lg text-xs font-extrabold tracking-wider cursor-not-allowed';
    cancelBtn.disabled = false;
  } else if (status === 'recording') {
    led.className = 'w-2.5 h-2.5 rounded-full bg-red-500 rec-blink shrink-0';
    tag.textContent = `● REC S${slotNum}`;
    tag.className = 'text-xs font-extrabold text-red-400 truncate';
    stopBtn.disabled = false;
    stopBtn.className = 'hw-btn bg-[#27ae60] hover:bg-[#2ecc71] text-white py-1.5 px-4 rounded-lg text-xs font-extrabold tracking-wider cursor-pointer';
    cancelBtn.disabled = false;
  } else if (status === 'stopping') {
    led.className = 'w-2.5 h-2.5 rounded-full bg-cyan-400 animate-pulse shrink-0';
    tag.textContent = `STOPPING S${slotNum}...`;
    tag.className = 'text-xs font-extrabold text-cyan-300 truncate';
    stopBtn.disabled = true;
    stopBtn.className = 'hw-btn bg-zinc-800 text-zinc-500 border border-zinc-700 py-1.5 px-4 rounded-lg text-xs font-extrabold tracking-wider cursor-not-allowed';
    cancelBtn.disabled = true;
  }
}

export function openSamplerOverlay(mode, slotIdx) {
  state.samplerUI.overlayMode = mode;
  state.samplerUI.targetSlot = slotIdx;

  const slotNum = formatSlotNumber(slotIdx);
  const slot = state.soundbank[slotIdx];

  if (mode === 'acquire') {
    const tag = document.getElementById('samplerAcquireTag');
    if (tag) tag.textContent = `SLOT ${slotNum}:`;
    showContextStrip('samplerStripAcquire');
  } else if (mode === 'record') {
    state.samplerUI.recordElapsedMs = 0;
    showContextStrip('samplerStripRecord');
    updateRecordingStripState();
  } else if (mode === 'assign') {
    const tag = document.getElementById('samplerAssignTag');
    if (tag) tag.textContent = `S${slotNum}→`;

    const trackGrid = document.getElementById('assignTrackGrid');
    if (trackGrid) {
      trackGrid.innerHTML = '';
      state.tracks.forEach((trk, trkIdx) => {
        const isAlreadyHere = trk.assignedSlot === slotIdx;
        const hasOther = trk.assignedSlot !== null && trk.assignedSlot !== slotIdx;
        const currentCode = trk.assignedSlot !== null
          ? `S${formatSlotNumber(trk.assignedSlot)}`
          : '--';

        const btn = document.createElement('button');
        btn.type = 'button';
        btn.dataset.assignTrack = String(trkIdx);
        btn.className = `hw-btn py-1 px-0.5 rounded-lg font-mono-tech flex flex-col items-center justify-center cursor-pointer border ${
          isAlreadyHere
            ? 'bg-[#27ae60] text-white border-emerald-300'
            : (hasOther
              ? 'bg-zinc-800 hover:bg-[#2f80ed] text-white border-amber-400/60'
              : 'bg-zinc-800 hover:bg-[#2f80ed] text-white border-zinc-600')
        } ${trkIdx === state.activeTrack ? 'ring-1 ring-amber-300' : ''}`;

        const tLabel = document.createElement('span');
        tLabel.className = 'text-[10px] font-extrabold leading-tight';
        tLabel.textContent = `T${trk.id}`;
        const sLabel = document.createElement('span');
        sLabel.className = `text-[8px] font-bold leading-tight ${isAlreadyHere ? 'text-emerald-100' : (hasOther ? 'text-amber-300' : 'text-zinc-400')}`;
        sLabel.textContent = currentCode;

        btn.appendChild(tLabel);
        btn.appendChild(sLabel);

        btn.addEventListener('click', () => {
          const res = assignSlotToTrack(state.soundbank, state.tracks, slotIdx, trkIdx);
          closeSamplerOverlay();
          if (res.assigned) {
            markProjectDirty();
            if (res.replaced) {
              sampleVoiceEngine.stopTrack(trkIdx);
            }
            const msg = res.replaced
              ? `Assigned S${slotNum} "${slot.name}" → T${trk.id} (replaced S${formatSlotNumber(res.previousSlot)}).`
              : `Assigned S${slotNum} "${slot.name}" → T${trk.id}.`;
            state.samplerUI.feedbackText = msg;
            state.samplerUI.feedbackTone = 'success';
            renderSoundbankGrid();
            onTracksChangedCallback();
            updateAllHUD();
          }
        });

        trackGrid.appendChild(btn);
      });
    }
    showContextStrip('samplerStripAssign');
  } else if (mode === 'clear') {
    const tag = document.getElementById('samplerClearTag');
    if (tag) tag.textContent = `CLEAR S${slotNum}?`;
    showContextStrip('samplerStripClear');
  } else if (mode === 'decoding') {
    showContextStrip('samplerStripDecoding');
  }

  updateAllHUD();
}

export function closeSamplerOverlay() {
  state.samplerUI.overlayMode = null;
  state.samplerUI.decodingFileName = '';
  showContextStrip('samplerStripIdle');
  updateSamplerActionButtons();
  updateAllHUD();
}

function finishSampleAcquisition(slotIdx, decodedPayload, displayName) {
  const result = storeSampleInSlot(
    state.soundbank,
    state.tracks,
    state.activeTrack,
    slotIdx,
    {
      ...decodedPayload,
      name: displayName
    }
  );

  markProjectDirty();
  state.selectedSlot = slotIdx;
  state.visualPulse = 0.85;
  state.samplerUI.overlayMode = null;
  state.samplerUI.decodingFileName = '';
  showContextStrip('samplerStripIdle');

  const slotNum = formatSlotNumber(slotIdx);
  const durStr = formatDuration(result.slot.duration);
  const actionVerb = result.slot.sourceType === 'record' ? 'Recorded' : 'Imported';

  let routingNote;
  if (result.autoAssigned) {
    routingNote = `auto-assigned to T${result.autoAssignedTrack + 1}.`;
  } else if (result.preservedSlot !== null) {
    routingNote = `T${state.activeTrack + 1} kept S${formatSlotNumber(result.preservedSlot)} (tap ASSIGN to route).`;
  } else {
    routingNote = 'ready to preview or assign.';
  }

  state.samplerUI.feedbackText = `${actionVerb} "${result.slot.name}" (${durStr}) in S${slotNum} — ${routingNote}`;
  state.samplerUI.feedbackTone = 'success';

  renderSoundbankGrid();
  onTracksChangedCallback();
  updateAllHUD();
}

async function handleSelectedImportFile(file, slotIdx) {
  const slotNum = formatSlotNumber(slotIdx);
  if (!file) {
    state.samplerUI.feedbackText = `Import cancelled — Slot ${slotNum} unchanged.`;
    state.samplerUI.feedbackTone = 'warn';
    closeSamplerOverlay();
    renderSoundbankGrid();
    return;
  }

  samplePreview.stop();
  state.samplerUI.isDecoding = true;
  state.samplerUI.decodingFileName = file.name || 'audio file';
  openSamplerOverlay('decoding', slotIdx);
  updateSamplerActionButtons();

  try {
    const decoded = await decodeFile(file, audioCtxManager);
    state.samplerUI.isDecoding = false;
    finishSampleAcquisition(slotIdx, decoded, file.name);
  } catch (err) {
    state.samplerUI.isDecoding = false;
    state.samplerUI.feedbackText = (err && err.message)
      ? err.message
      : `Could not decode audio file — Slot ${slotNum} unchanged.`;
    state.samplerUI.feedbackTone = 'error';
    closeSamplerOverlay();
    renderSoundbankGrid();
  }
}

async function startMicrophoneCapture(slotIdx) {
  if (isSamplerBusy()) return;

  const slotNum = formatSlotNumber(slotIdx);
  samplePreview.stop();

  const support = checkRecordingSupport();
  if (!support.supported) {
    state.samplerUI.feedbackText = support.message;
    state.samplerUI.feedbackTone = 'error';
    closeSamplerOverlay();
    renderSoundbankGrid();
    return;
  }

  openSamplerOverlay('record', slotIdx);
  updateSamplerActionButtons();

  try {
    const startResult = await sampleRecorder.start();
    if (startResult && startResult.cancelled) {
      state.samplerUI.feedbackText = `Recording cancelled — Slot ${slotNum} unchanged.`;
      state.samplerUI.feedbackTone = 'warn';
      closeSamplerOverlay();
      renderSoundbankGrid();
    }
  } catch (err) {
    state.samplerUI.feedbackText = (err && err.message)
      ? err.message
      : `Microphone recording failed — Slot ${slotNum} unchanged.`;
    state.samplerUI.feedbackTone = 'error';
    closeSamplerOverlay();
    renderSoundbankGrid();
  }
}

async function stopMicrophoneCapture() {
  const slotIdx = state.samplerUI.targetSlot;
  const slotNum = formatSlotNumber(slotIdx);

  try {
    const capture = await sampleRecorder.stop();
    if (!capture || capture.cancelled) {
      state.samplerUI.feedbackText = `Recording cancelled — Slot ${slotNum} unchanged.`;
      state.samplerUI.feedbackTone = 'warn';
      closeSamplerOverlay();
      renderSoundbankGrid();
      return;
    }

    state.samplerUI.isDecoding = true;
    state.samplerUI.decodingFileName = `Microphone capture (Slot ${slotNum})`;
    openSamplerOverlay('decoding', slotIdx);
    updateSamplerActionButtons();

    const decoded = await decodeRecordedBlob(capture.blob, audioCtxManager);
    state.samplerUI.isDecoding = false;
    finishSampleAcquisition(
      slotIdx,
      decoded,
      buildRecordingName(slotIdx)
    );
  } catch (err) {
    state.samplerUI.isDecoding = false;
    state.samplerUI.feedbackText = (err && err.message)
      ? err.message
      : `Recording failed — Slot ${slotNum} unchanged.`;
    state.samplerUI.feedbackTone = 'error';
    closeSamplerOverlay();
    renderSoundbankGrid();
  }
}

function cancelMicrophoneCapture() {
  const slotNum = formatSlotNumber(state.samplerUI.targetSlot);
  sampleRecorder.cancel();
  state.samplerUI.feedbackText = `Recording cancelled — Slot ${slotNum} unchanged.`;
  state.samplerUI.feedbackTone = 'warn';
  closeSamplerOverlay();
  renderSoundbankGrid();
}

async function toggleSelectedSlotPreview() {
  const slotIdx = state.selectedSlot;
  const slot = state.soundbank[slotIdx];
  const slotNum = formatSlotNumber(slotIdx);

  if (!slot || !slot.loaded || !slot.buffer) return;

  if (samplePreview.isPlaying() && samplePreview.getPlayingSlotIndex() === slotIdx) {
    samplePreview.stop();
    setSamplerFeedback(`Preview stopped (S${slotNum}).`, 'neutral');
    return;
  }

  if (!state.audioEnabled) {
    setSamplerFeedback('Audio is muted — enable AUDIO on right global bar to preview.', 'warn');
    return;
  }

  try {
    await samplePreview.play(slotIdx, slot.buffer);
    state.visualPulse = 1.0;
    setSamplerFeedback(
      `Previewing S${slotNum} "${slot.name}" (${formatDuration(slot.duration)}).`,
      'neutral'
    );
  } catch (err) {
    setSamplerFeedback(
      (err && err.message) ? `Preview failed: ${err.message}` : 'Unable to preview sample.',
      'error'
    );
  }
}

function clearImportPending() {
  state.samplerUI.pendingImportSlot = null;
  if (importCancelFallbackTimer !== null) {
    clearTimeout(importCancelFallbackTimer);
    importCancelFallbackTimer = null;
  }
}

function handleImportCancelled(slotIdx) {
  clearImportPending();
  const slotNum = formatSlotNumber(slotIdx);
  state.samplerUI.feedbackText = `Import cancelled — Slot ${slotNum} unchanged.`;
  state.samplerUI.feedbackTone = 'warn';
  if (state.samplerUI.overlayMode === 'acquire') {
    closeSamplerOverlay();
  } else {
    updateAllHUD();
  }
  renderSoundbankGrid();
}

export function initSampler({ onTracksChanged } = {}) {
  if (typeof onTracksChanged === 'function') {
    onTracksChangedCallback = onTracksChanged;
  }

  const sampleFileInput = document.getElementById('sampleFileInput');

  document.getElementById('btnAcquireSlot').addEventListener('click', () => {
    if (isSamplerBusy()) return;
    const slot = state.soundbank[state.selectedSlot];
    if (!slot.loaded) {
      openSamplerOverlay('acquire', state.selectedSlot);
    }
  });

  document.getElementById('btnPreviewSample').addEventListener('click', () => {
    if (isSamplerBusy()) return;
    toggleSelectedSlotPreview();
  });

  document.getElementById('btnAssignSlot').addEventListener('click', () => {
    if (isSamplerBusy()) return;
    const slot = state.soundbank[state.selectedSlot];
    if (slot && slot.loaded && slot.buffer) {
      openSamplerOverlay('assign', state.selectedSlot);
    }
  });

  document.getElementById('btnClearSlot').addEventListener('click', () => {
    if (isSamplerBusy()) return;
    const slot = state.soundbank[state.selectedSlot];
    if (slot && slot.loaded) {
      openSamplerOverlay('clear', state.selectedSlot);
    }
  });

  // Contextual Strip Action Handlers (All on Right Control Surface)
  document.getElementById('btnOverlayRecord').addEventListener('click', () => {
    const targetSlot = state.samplerUI.targetSlot;
    startMicrophoneCapture(targetSlot);
  });

  document.getElementById('btnOverlayImport').addEventListener('click', () => {
    if (isSamplerBusy()) return;
    const targetSlot = state.samplerUI.targetSlot;

    if (!audioCtxManager.isWebAudioSupported()) {
      state.samplerUI.feedbackText = 'Web Audio API is unavailable in this browser — cannot decode audio files.';
      state.samplerUI.feedbackTone = 'error';
      closeSamplerOverlay();
      return;
    }

    // Warm up AudioContext synchronously inside user gesture (important on iPad Safari).
    try {
      audioCtxManager.getContext();
    } catch (_) {}

    clearImportPending();
    state.samplerUI.pendingImportSlot = targetSlot;
    sampleFileInput.value = '';

    // Focus fallback for browsers that do not emit the HTMLInputElement "cancel" event.
    const onWindowFocusAfterPicker = () => {
      window.removeEventListener('focus', onWindowFocusAfterPicker);
      importCancelFallbackTimer = setTimeout(() => {
        importCancelFallbackTimer = null;
        if (
          state.samplerUI.pendingImportSlot === targetSlot &&
          (!sampleFileInput.files || sampleFileInput.files.length === 0)
        ) {
          handleImportCancelled(targetSlot);
        }
      }, 550);
    };
    window.addEventListener('focus', onWindowFocusAfterPicker, { once: true });

    sampleFileInput.click();
  });

  const acquireCancelBtn = document.getElementById('btnAcquireCancel');
  if (acquireCancelBtn) {
    acquireCancelBtn.addEventListener('click', () => {
      if (isSamplerBusy()) return;
      closeSamplerOverlay();
    });
  }

  sampleFileInput.addEventListener('change', () => {
    const slotIdx = state.samplerUI.pendingImportSlot !== null
      ? state.samplerUI.pendingImportSlot
      : state.selectedSlot;
    const file = sampleFileInput.files && sampleFileInput.files[0] ? sampleFileInput.files[0] : null;
    clearImportPending();
    sampleFileInput.value = '';
    handleSelectedImportFile(file, slotIdx);
  });

  sampleFileInput.addEventListener('cancel', () => {
    const slotIdx = state.samplerUI.pendingImportSlot !== null
      ? state.samplerUI.pendingImportSlot
      : state.selectedSlot;
    handleImportCancelled(slotIdx);
  });

  document.getElementById('btnRecordStop').addEventListener('click', () => {
    stopMicrophoneCapture();
  });

  document.getElementById('btnRecordCancel').addEventListener('click', () => {
    cancelMicrophoneCapture();
  });

  document.getElementById('btnAssignCancel').addEventListener('click', () => {
    closeSamplerOverlay();
  });

  document.getElementById('btnClearConfirm').addEventListener('click', () => {
    const slotIdx = state.samplerUI.targetSlot;
    const slotNum = formatSlotNumber(slotIdx);
    if (samplePreview.getPlayingSlotIndex() === slotIdx) {
      samplePreview.stop();
    }
    const res = clearSlot(state.soundbank, state.tracks, slotIdx);
    for (const trackIdx of res.unassignedTracks) {
      sampleVoiceEngine.stopTrack(trackIdx);
    }
    if (res.cleared) {
      markProjectDirty();
      const trackMsg = res.unassignedTracks.length > 0
        ? ` (unassigned ${res.unassignedTracks.map(t => `T${t + 1}`).join(', ')})`
        : '';
      state.samplerUI.feedbackText = `Cleared Slot ${slotNum}${trackMsg}.`;
      state.samplerUI.feedbackTone = 'neutral';
    }
    closeSamplerOverlay();
    renderSoundbankGrid();
    onTracksChangedCallback();
    updateAllHUD();
  });

  document.getElementById('btnClearCancel').addEventListener('click', () => {
    closeSamplerOverlay();
  });

  showContextStrip('samplerStripIdle');
}
