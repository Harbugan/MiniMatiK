/**
 * MiniMatik — Mode 06 PROJECT Controller (Dedicated Full Page — Right Controls Only)
 *
 * Owns all touch controls for:
 * - NEW Project (empty 00/19 bank, warns on unsaved changes)
 * - SAVE LOCAL / SAVE AS NEW / LOAD / DELETE via IndexedDB (`project-storage.js`)
 * - IMPORT .MMT (strict schema & asset validation + transactional restore;
 *   invalid archives NEVER overwrite the live session)
 * - EXPORT .MMT (portable versioned ZIP-compatible container with original user samples)
 * - EXPORT WAV (deterministic full-song stereo 44.1 kHz / 16-bit PCM; metronome excluded;
 *   honest actionable error if no Song Arrangement exists)
 */
import { state, markProjectDirty } from './state.js';
import {
  audioCtxManager,
  playClick,
  stopAllPerformanceAudio,
  trackDspEngine
} from './audio.js';
import { decodeAudioDataCompat } from './sample-decoder.js';
import { updateAllHUD } from './display.js';
import {
  stopTransport,
  renderSequencerGrid,
  updateTransportIndicators,
  closeSequencerOverlays
} from './sequencer.js';
import {
  renderSoundbankGrid,
  stopSamplePreview,
  closeSamplerOverlay,
  isSamplerBusy
} from './sampler.js';
import { renderChordMatiKUI, releaseAllChordMatiKInputs } from './chordmatik.js';
import {
  renderMutateConfigUI,
  finalizeActiveMutateGesture,
  syncMutatorForActiveTrack
} from './mutate.js';
import { renderSongSceneUI } from './song-scene.js';
import {
  sanitizeProjectName,
  buildSafeFileStem,
  exportProjectToMmtBytes,
  parseAndStageMmtArchive,
  applyStagedProjectToState,
  resetStateToNewProject
} from './project-format.js';
import { createProjectStorage } from './project-storage.js';
import { renderSongToWav } from './song-exporter.js';

const PROJECTS_PER_PAGE = 4;

const storage = createProjectStorage();
let onFullStateReplacedCb = () => {};

function setProjectFeedback(text, tone = 'neutral') {
  state.projectUI.feedbackText = text;
  state.projectUI.feedbackTone = tone;
}

function triggerFileDownload(bytes, filename, mimeType) {
  const blob = new Blob([bytes], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

function stopEverythingForSessionSwap() {
  finalizeActiveMutateGesture({ handoff: false });
  stopTransport(true);
  stopSamplePreview();
  releaseAllChordMatiKInputs();
  stopAllPerformanceAudio();
  trackDspEngine.dispose();
  if (state.samplerUI.overlayMode && !isSamplerBusy()) {
    closeSamplerOverlay();
  }
  closeSequencerOverlays();
}

function refreshAllViewsAfterSwap() {
  renderSoundbankGrid();
  renderChordMatiKUI();
  renderSequencerGrid();
  renderSongSceneUI();
  renderMutateConfigUI();
  syncMutatorForActiveTrack();
  updateTransportIndicators();
  onFullStateReplacedCb();
  renderProjectUI();
  updateAllHUD();
}

function clearPendingAction() {
  state.projectUI.pendingAction = null;
  renderProjectUI();
  updateAllHUD();
}

function setPendingAction(action) {
  state.projectUI.pendingAction = action;
  renderProjectUI();
  updateAllHUD();
}

function formatShortDate(ts) {
  if (!Number.isFinite(ts)) return '';
  const d = new Date(ts);
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  const hh = String(d.getHours()).padStart(2, '0');
  const mi = String(d.getMinutes()).padStart(2, '0');
  return `${mm}/${dd} ${hh}:${mi}`;
}

export async function refreshLocalProjectsList() {
  try {
    state.projectUI.savedProjects = await storage.listProjects();
    state.projectUI.storageHealth = await storage.getStorageHealth();
  } catch (err) {
    state.projectUI.savedProjects = [];
    state.projectUI.storageHealth = await storage.getStorageHealth();
    setProjectFeedback(err?.message || 'Could not read local saved projects.', 'warn');
  }
  renderProjectUI();
  updateAllHUD();
}

export function renderProjectUI() {
  const ui = state.projectUI;
  const proj = state.project;

  const nameInput = document.getElementById('projectNameInput');
  if (nameInput && document.activeElement !== nameInput && nameInput.value !== proj.name) {
    nameInput.value = proj.name;
  }

  const dirtyBadge = document.getElementById('projectDirtyBadge');
  if (dirtyBadge) {
    dirtyBadge.textContent = proj.dirty ? 'UNSAVED ●' : (proj.lastSavedAt ? 'SAVED ✓' : 'CLEAN');
    dirtyBadge.className = proj.dirty
      ? 'text-[9px] px-1.5 py-0.5 rounded bg-amber-500/25 border border-amber-400/70 text-amber-300 font-extrabold shrink-0'
      : 'text-[9px] px-1.5 py-0.5 rounded bg-emerald-950/70 border border-emerald-500/40 text-emerald-300 font-bold shrink-0';
  }

  // Confirmation Strip
  const confirmStrip = document.getElementById('projectConfirmStrip');
  const confirmText = document.getElementById('projectConfirmText');
  if (confirmStrip && confirmText) {
    if (ui.pendingAction) {
      confirmStrip.classList.remove('hidden');
      confirmStrip.classList.add('flex');
      const pa = ui.pendingAction;
      if (pa.type === 'new') confirmText.textContent = 'UNSAVED CHANGES — START EMPTY NEW PROJECT?';
      else if (pa.type === 'load') confirmText.textContent = `UNSAVED CHANGES — LOAD "${pa.projectName}"?`;
      else if (pa.type === 'delete') confirmText.textContent = `DELETE "${pa.projectName}" FROM LOCAL STORAGE?`;
      else if (pa.type === 'import') confirmText.textContent = 'UNSAVED CHANGES — IMPORT .MMT ARCHIVE?';
    } else {
      confirmStrip.classList.add('hidden');
      confirmStrip.classList.remove('flex');
    }
  }

  // Disable primary buttons while busy; highlight WAV export state honestly
  const hasSong = Array.isArray(state.song?.blocks) && state.song.blocks.length > 0;
  const wavBtn = document.getElementById('btnProjExportWav');
  if (wavBtn) {
    wavBtn.disabled = ui.isBusy;
    wavBtn.className = ui.isBusy
      ? 'hw-btn bg-zinc-800 text-zinc-500 py-2 px-1 rounded-xl text-[10px] font-extrabold cursor-not-allowed text-center'
      : (hasSong
        ? 'hw-btn bg-[#d93829] hover:bg-[#eb493a] text-white py-2 px-1 rounded-xl text-[10px] font-extrabold cursor-pointer text-center'
        : 'hw-btn bg-zinc-800 hover:bg-zinc-700 border border-zinc-600 text-zinc-300 py-2 px-1 rounded-xl text-[10px] font-extrabold cursor-pointer text-center');
  }

  for (const id of ['btnProjNew', 'btnProjSave', 'btnProjSaveAs', 'btnProjImportMmt', 'btnProjExportMmt']) {
    const b = document.getElementById(id);
    if (b) b.disabled = ui.isBusy;
  }

  // Saved Projects Paginated List (4 rows/page — zero page scroll)
  const listEl = document.getElementById('projectSavedList');
  const pageLabel = document.getElementById('projListPageLabel');
  if (!listEl) return;

  const items = ui.savedProjects || [];
  const totalPages = Math.max(1, Math.ceil(items.length / PROJECTS_PER_PAGE));
  ui.listPage = Math.max(0, Math.min(totalPages - 1, ui.listPage));
  if (pageLabel) pageLabel.textContent = `${ui.listPage + 1}/${totalPages}`;

  listEl.innerHTML = '';
  if (items.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'flex-1 flex items-center justify-center text-[10px] text-zinc-500 border border-dashed border-zinc-800 rounded-lg px-2 text-center';
    empty.textContent = 'NO LOCAL SAVED PROJECTS YET · TAP "SAVE LOCAL" OR "IMPORT .MMT"';
    listEl.appendChild(empty);
    return;
  }

  const start = ui.listPage * PROJECTS_PER_PAGE;
  const slice = items.slice(start, start + PROJECTS_PER_PAGE);

  for (const rec of slice) {
    const isCurrent = proj.id === rec.id;
    const row = document.createElement('div');
    row.className = `flex items-center justify-between gap-2 px-2 py-1 rounded-lg border text-[10px] ${
      isCurrent ? 'bg-zinc-800/90 border-cyan-400/60' : 'bg-zinc-900/80 border-zinc-800'
    }`;

    const meta = document.createElement('div');
    meta.className = 'min-w-0 flex-1';
    meta.innerHTML = `
      <div class="font-extrabold text-white truncate">${rec.name}${isCurrent ? ' <span class="text-cyan-300">[ACTIVE]</span>' : ''}</div>
      <div class="text-[8.5px] text-zinc-400 truncate">${rec.loadedSampleCount || 0}/19 SMP · ${rec.songBlockCount || 0}B SONG · ${rec.bpm || 120} BPM · ${formatShortDate(rec.updatedAt)}</div>
    `;

    const actions = document.createElement('div');
    actions.className = 'flex items-center gap-1 shrink-0';

    const loadBtn = document.createElement('button');
    loadBtn.type = 'button';
    loadBtn.className = 'hw-btn bg-[#2f80ed] hover:bg-[#3d8ef8] text-white px-2.5 py-1 rounded text-[9.5px] font-extrabold cursor-pointer';
    loadBtn.textContent = 'LOAD';
    loadBtn.disabled = ui.isBusy;
    loadBtn.addEventListener('click', () => {
      if (state.project.dirty) {
        playClick(520);
        setPendingAction({ type: 'load', projectId: rec.id, projectName: rec.name });
      } else {
        executeLoadLocalProject(rec.id);
      }
    });

    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'hw-btn bg-zinc-800 hover:bg-[#d93829] border border-zinc-700 text-zinc-300 hover:text-white px-2 py-1 rounded text-[9.5px] font-bold cursor-pointer';
    delBtn.textContent = 'DEL';
    delBtn.disabled = ui.isBusy;
    delBtn.addEventListener('click', () => {
      playClick(460);
      setPendingAction({ type: 'delete', projectId: rec.id, projectName: rec.name });
    });

    actions.appendChild(loadBtn);
    actions.appendChild(delBtn);
    row.appendChild(meta);
    row.appendChild(actions);
    listEl.appendChild(row);
  }
}

async function decodeMmtAudioAsset(rawBytes) {
  const ctx = audioCtxManager.getContext();
  return decodeAudioDataCompat(ctx, rawBytes.buffer.slice(rawBytes.byteOffset, rawBytes.byteOffset + rawBytes.byteLength));
}

async function executeSaveLocal({ saveAsNew = false } = {}) {
  const ui = state.projectUI;
  if (ui.isBusy) return;

  const nameInput = document.getElementById('projectNameInput');
  const nextName = sanitizeProjectName(nameInput?.value ?? state.project.name, 'Untitled Project');
  state.project.name = nextName;

  ui.isBusy = true;
  ui.busyLabel = 'SAVING PROJECT LOCALLY...';
  ui.exportProgress = 0.4;
  renderProjectUI();
  updateAllHUD();

  try {
    const { bytes, manifest } = exportProjectToMmtBytes(state);
    const saved = await storage.saveProject({
      id: saveAsNew ? null : state.project.id,
      name: nextName,
      mmtBytes: bytes,
      manifest
    });

    state.project.id = saved.id;
    state.project.name = saved.name;
    state.project.createdAt = saved.createdAt;
    state.project.updatedAt = saved.updatedAt;
    state.project.lastSavedAt = saved.updatedAt;
    state.project.dirty = false;

    playClick(1120);
    setProjectFeedback(`SAVED "${saved.name}" LOCALLY (${Math.max(1, Math.round(saved.byteSize / 1024))} KB) · EXPORT .MMT FOR BACKUP`, 'success');
  } catch (err) {
    playClick(300);
    setProjectFeedback(err?.message || 'Failed to save project locally.', 'error');
  } finally {
    ui.isBusy = false;
    ui.busyLabel = '';
    ui.exportProgress = 0;
    await refreshLocalProjectsList();
  }
}

async function executeLoadLocalProject(projectId) {
  const ui = state.projectUI;
  if (ui.isBusy) return;

  ui.isBusy = true;
  ui.busyLabel = 'VALIDATING & LOADING PROJECT...';
  ui.exportProgress = 0.35;
  ui.pendingAction = null;
  renderProjectUI();
  updateAllHUD();

  try {
    const rec = await storage.loadProject(projectId);
    const staged = await parseAndStageMmtArchive(rec.mmtBytes, {
      decodeAudioBytes: decodeMmtAudioAsset
    });

    // Only swap live session AFTER full validation & decode succeeded!
    stopEverythingForSessionSwap();
    applyStagedProjectToState(state, staged, { localStorageId: rec.id });
    playClick(1160);
    setProjectFeedback(`LOADED "${state.project.name}" (${staged.manifest.loadedSampleCount}/19 SAMPLES)`, 'success');
    refreshAllViewsAfterSwap();
  } catch (err) {
    playClick(300);
    setProjectFeedback(`LOAD ABORTED (SESSION UNCHANGED): ${err?.message || 'Corrupted project data.'}`, 'error');
  } finally {
    ui.isBusy = false;
    ui.busyLabel = '';
    ui.exportProgress = 0;
    renderProjectUI();
    updateAllHUD();
  }
}

async function executeImportMmtFile(file) {
  const ui = state.projectUI;
  if (!file || ui.isBusy) return;

  ui.isBusy = true;
  ui.busyLabel = `VALIDATING "${file.name}"...`;
  ui.exportProgress = 0.3;
  ui.pendingAction = null;
  renderProjectUI();
  updateAllHUD();

  try {
    const arrayBuffer = await file.arrayBuffer();
    const staged = await parseAndStageMmtArchive(new Uint8Array(arrayBuffer), {
      decodeAudioBytes: decodeMmtAudioAsset
    });

    // Atomic transactional swap only after every asset validated & decoded!
    stopEverythingForSessionSwap();
    applyStagedProjectToState(state, staged, { localStorageId: null });
    playClick(1180);
    setProjectFeedback(`IMPORTED "${state.project.name}" (${staged.manifest.loadedSampleCount}/19 SAMPLES · ${staged.manifest.songBlockCount}B SONG)`, 'success');
    refreshAllViewsAfterSwap();
  } catch (err) {
    playClick(300);
    setProjectFeedback(`IMPORT REJECTED (SESSION UNCHANGED): ${err?.message || 'Invalid .mmt file.'}`, 'error');
  } finally {
    ui.isBusy = false;
    ui.busyLabel = '';
    ui.exportProgress = 0;
    renderProjectUI();
    updateAllHUD();
  }
}

function executeExportMmt() {
  const ui = state.projectUI;
  if (ui.isBusy) return;

  const nameInput = document.getElementById('projectNameInput');
  state.project.name = sanitizeProjectName(nameInput?.value ?? state.project.name, 'Untitled Project');

  try {
    const { bytes, manifest } = exportProjectToMmtBytes(state);
    const filename = `${buildSafeFileStem(state.project.name)}.mmt`;
    triggerFileDownload(bytes, filename, 'application/octet-stream');
    playClick(1160);
    setProjectFeedback(`EXPORTED "${filename}" (${Math.max(1, Math.round(bytes.byteLength / 1024))} KB · ${manifest.loadedSampleCount}/19 SAMPLES)`, 'success');
  } catch (err) {
    playClick(300);
    setProjectFeedback(err?.message || 'Failed to export .mmt archive.', 'error');
  }
  renderProjectUI();
  updateAllHUD();
}

async function executeExportWav() {
  const ui = state.projectUI;
  if (ui.isBusy) return;

  if (!state.song?.blocks || state.song.blocks.length === 0) {
    playClick(340);
    setProjectFeedback('NO SONG ARRANGEMENT TO EXPORT — ADD SCENES IN 04. SONG / SCENE FIRST', 'warn');
    renderProjectUI();
    updateAllHUD();
    return;
  }

  ui.isBusy = true;
  ui.busyLabel = 'RENDERING 44.1KHZ STEREO WAV...';
  ui.exportProgress = 0.1;
  renderProjectUI();
  updateAllHUD();

  try {
    const result = await renderSongToWav(state, {
      onProgress: (p, label) => {
        ui.exportProgress = p;
        ui.busyLabel = label;
        updateAllHUD();
      }
    });
    const filename = `${buildSafeFileStem(state.project.name)}.wav`;
    triggerFileDownload(result.wavBytes, filename, 'audio/wav');
    playClick(1220);
    setProjectFeedback(
      `EXPORTED "${filename}" (44.1kHz 16-BIT STEREO · ${result.durationSec.toFixed(1)}s · CLICK EXCLUDED)`,
      'success'
    );
  } catch (err) {
    playClick(300);
    setProjectFeedback(err?.message || 'WAV export failed.', 'error');
  } finally {
    ui.isBusy = false;
    ui.busyLabel = '';
    ui.exportProgress = 0;
    renderProjectUI();
    updateAllHUD();
  }
}

function executeNewProject() {
  stopEverythingForSessionSwap();
  resetStateToNewProject(state, { name: 'Untitled Project' });
  state.projectUI.pendingAction = null;
  playClick(900);
  setProjectFeedback('NEW PROJECT CREATED · 00/19 EMPTY SLOTS · 64 EMPTY SCENES', 'success');
  refreshAllViewsAfterSwap();
}

export function initProject({ onFullStateReplaced } = {}) {
  if (typeof onFullStateReplaced === 'function') {
    onFullStateReplacedCb = onFullStateReplaced;
  }

  const nameInput = document.getElementById('projectNameInput');
  if (nameInput) {
    nameInput.addEventListener('input', () => {
      state.project.name = sanitizeProjectName(nameInput.value, 'Untitled Project');
      markProjectDirty();
      renderProjectUI();
      updateAllHUD();
    });
  }

  const fileInput = document.getElementById('projectFileInput');
  if (fileInput) {
    fileInput.addEventListener('change', () => {
      const file = fileInput.files && fileInput.files[0] ? fileInput.files[0] : null;
      fileInput.value = '';
      if (!file) return;
      if (state.project.dirty) {
        setPendingAction({ type: 'import', file, projectName: file.name });
      } else {
        executeImportMmtFile(file);
      }
    });
  }

  document.getElementById('btnProjNew')?.addEventListener('click', () => {
    if (state.project.dirty) {
      playClick(520);
      setPendingAction({ type: 'new' });
    } else {
      executeNewProject();
    }
  });

  document.getElementById('btnProjSave')?.addEventListener('click', () => executeSaveLocal({ saveAsNew: false }));
  document.getElementById('btnProjSaveAs')?.addEventListener('click', () => executeSaveLocal({ saveAsNew: true }));
  document.getElementById('btnProjExportMmt')?.addEventListener('click', executeExportMmt);
  document.getElementById('btnProjExportWav')?.addEventListener('click', executeExportWav);

  document.getElementById('btnProjImportMmt')?.addEventListener('click', () => {
    if (state.projectUI.isBusy) return;
    // Warm up AudioContext inside user gesture for Safari decodeAudioData
    try { audioCtxManager.getContext(); } catch (_) {}
    if (fileInput) {
      fileInput.value = '';
      fileInput.click();
    }
  });

  document.getElementById('btnProjConfirmYes')?.addEventListener('click', async () => {
    const pa = state.projectUI.pendingAction;
    if (!pa) return;
    if (pa.type === 'new') {
      executeNewProject();
    } else if (pa.type === 'load') {
      await executeLoadLocalProject(pa.projectId);
    } else if (pa.type === 'import') {
      await executeImportMmtFile(pa.file);
    } else if (pa.type === 'delete') {
      try {
        await storage.deleteProject(pa.projectId);
        if (state.project.id === pa.projectId) {
          state.project.id = null;
          state.project.lastSavedAt = null;
        }
        playClick(420);
        setProjectFeedback(`DELETED LOCAL PROJECT "${pa.projectName}"`, 'neutral');
      } catch (err) {
        setProjectFeedback(err?.message || 'Delete failed.', 'error');
      }
      state.projectUI.pendingAction = null;
      await refreshLocalProjectsList();
    }
  });

  document.getElementById('btnProjConfirmCancel')?.addEventListener('click', () => {
    playClick(480);
    clearPendingAction();
  });

  document.getElementById('btnProjListPrev')?.addEventListener('click', () => {
    state.projectUI.listPage = Math.max(0, state.projectUI.listPage - 1);
    playClick(700);
    renderProjectUI();
  });

  document.getElementById('btnProjListNext')?.addEventListener('click', () => {
    state.projectUI.listPage += 1;
    playClick(780);
    renderProjectUI();
  });

  refreshLocalProjectsList();
}
