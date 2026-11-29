/**
 * MiniMatik — Mode 04 SONG / SCENE Controller (Dedicated Full Page — Right Controls Only)
 *
 * Owns all touch interaction for:
 * - Scene Library (64 slots in 8 banks x 8 pads): Cue/Load, Copy, Duplicate,
 *   Move, Swap, Insert, Clear, +Chain, +Song, and Bounded Undo
 * - Fixed-Length CHAIN Builder: 2/4/8-bar presets, append/remove, explicit
 *   overdub authorization toggle, Play Chain, Rec Chain
 * - Reference-Based Song Arrangement: paginated block grid, Add, Insert,
 *   Duplicate Block, Reorder Left/Right, Remove Block, Clear Song,
 *   LOOP SONG / STOP AT END toggle, and Play Song
 *
 * Strictly honors LEFT = SEE & UNDERSTAND (passive display.js) and
 * RIGHT = TOUCH & PLAY (all controls & non-blocking confirmation strips here).
 */
import { state, markProjectDirty } from './state.js';
import { playClick } from './audio.js';
import { updateAllHUD } from './display.js';
import {
  renderSequencerGrid,
  requestSceneChange,
  setTransportMode,
  startTransport,
  requestLiveRecToggle
} from './sequencer.js';
import { SCENE_COUNT, isSceneEmpty } from './sequencer-model.js';
import {
  MAX_CHAIN_LENGTH,
  getSceneSummary,
  getSceneReferences,
  getUndoSummary,
  undoLastSceneSongOp,
  sceneCopyOp,
  sceneDuplicateOp,
  sceneClearOp,
  sceneMoveOp,
  sceneSwapOp,
  sceneInsertOp,
  songAddBlockOp,
  songInsertBlockOp,
  songDuplicateBlockOp,
  songMoveBlockOp,
  songRemoveBlockOp,
  songClearOp,
  buildFixedChainFromScene,
  setChainScenes,
  evaluateChainRecordingSafety,
  formatSceneCode
} from './scene-song-model.js';
import { syncMutatorForActiveTrack } from './mutate.js';

const BLOCKS_PER_PAGE = 12;

function setFeedback(text, tone = 'neutral') {
  state.songUI.feedbackText = text;
  state.songUI.feedbackTone = tone;
}

function closeOpStrip() {
  state.songUI.pendingOp = null;
  const strip = document.getElementById('songOpStrip');
  if (strip) {
    strip.classList.add('hidden');
    strip.classList.remove('flex');
  }
}

function openOpStrip(opType) {
  const ui = state.songUI;
  ui.pendingOp = opType;
  if (opType === 'copy' || opType === 'move' || opType === 'swap') {
    ui.targetScene = (ui.selectedScene + 1) % SCENE_COUNT;
  }
  renderSongSceneUI();
  updateAllHUD();
}

function renderOpStrip() {
  const ui = state.songUI;
  const strip = document.getElementById('songOpStrip');
  const prompt = document.getElementById('songOpPrompt');
  const targetWrap = document.getElementById('songOpTargetWrap');
  const select = document.getElementById('songTargetSelect');
  const confirmBtn = document.getElementById('btnSongOpConfirm');
  if (!strip || !prompt || !confirmBtn) return;

  if (!ui.pendingOp) {
    strip.classList.add('hidden');
    strip.classList.remove('flex');
    return;
  }

  strip.classList.remove('hidden');
  strip.classList.add('flex');

  const needsTarget = ui.pendingOp === 'copy' || ui.pendingOp === 'move' || ui.pendingOp === 'swap';
  if (targetWrap) {
    targetWrap.classList.toggle('hidden', !needsTarget);
    targetWrap.classList.toggle('flex', needsTarget);
  }

  if (needsTarget && select) {
    if (select.options.length !== SCENE_COUNT) {
      select.innerHTML = '';
      for (let i = 0; i < SCENE_COUNT; i++) {
        const opt = document.createElement('option');
        opt.value = String(i);
        opt.textContent = formatSceneCode(i);
        select.appendChild(opt);
      }
    }
    select.value = String(ui.targetScene);
  }

  const selCode = formatSceneCode(ui.selectedScene);
  const tgtCode = formatSceneCode(ui.targetScene);
  const same = ui.targetScene === ui.selectedScene;
  const tgtOccupied = !isSceneEmpty(state.scenes[ui.targetScene]);

  if (ui.pendingOp === 'copy') {
    prompt.textContent = `COPY ${selCode} →`;
    confirmBtn.disabled = same;
    confirmBtn.textContent = same ? 'SAME SCN' : (tgtOccupied ? `OVERWRITE ${tgtCode}` : `COPY → ${tgtCode}`);
    confirmBtn.className = same
      ? 'hw-btn bg-zinc-800 text-zinc-500 px-2.5 py-1 rounded-lg text-[10px] font-extrabold cursor-not-allowed'
      : (tgtOccupied
        ? 'hw-btn bg-[#d93829] hover:bg-[#eb493a] text-white px-2.5 py-1 rounded-lg text-[10px] font-extrabold cursor-pointer'
        : 'hw-btn bg-[#2f80ed] hover:bg-[#3d8ef8] text-white px-2.5 py-1 rounded-lg text-[10px] font-extrabold cursor-pointer');
  } else if (ui.pendingOp === 'move') {
    prompt.textContent = `MOVE ${selCode} →`;
    confirmBtn.disabled = same;
    confirmBtn.textContent = same ? 'SAME SCN' : (tgtOccupied ? `OVERWRITE ${tgtCode}` : `MOVE → ${tgtCode}`);
    confirmBtn.className = same
      ? 'hw-btn bg-zinc-800 text-zinc-500 px-2.5 py-1 rounded-lg text-[10px] font-extrabold cursor-not-allowed'
      : (tgtOccupied
        ? 'hw-btn bg-[#d93829] hover:bg-[#eb493a] text-white px-2.5 py-1 rounded-lg text-[10px] font-extrabold cursor-pointer'
        : 'hw-btn bg-amber-500 hover:bg-amber-400 text-black px-2.5 py-1 rounded-lg text-[10px] font-extrabold cursor-pointer');
  } else if (ui.pendingOp === 'swap') {
    prompt.textContent = `SWAP ${selCode} ↔`;
    confirmBtn.disabled = same;
    confirmBtn.textContent = same ? 'SAME SCN' : `SWAP ↔ ${tgtCode}`;
    confirmBtn.className = same
      ? 'hw-btn bg-zinc-800 text-zinc-500 px-2.5 py-1 rounded-lg text-[10px] font-extrabold cursor-not-allowed'
      : 'hw-btn bg-cyan-500 hover:bg-cyan-400 text-black px-2.5 py-1 rounded-lg text-[10px] font-extrabold cursor-pointer';
  } else if (ui.pendingOp === 'clear') {
    const refs = getSceneReferences(state, ui.selectedScene);
    prompt.textContent = refs.totalRefs > 0
      ? `CLEAR ${selCode}? (${refs.songCount}× SONG REFS)`
      : `CONFIRM CLEAR ${selCode}?`;
    confirmBtn.disabled = false;
    confirmBtn.textContent = 'CONFIRM CLEAR';
    confirmBtn.className = 'hw-btn bg-[#d93829] hover:bg-[#eb493a] text-white px-2.5 py-1 rounded-lg text-[10px] font-extrabold cursor-pointer';
  } else if (ui.pendingOp === 'clearSong') {
    prompt.textContent = `CLEAR ALL ${state.song.blocks.length} SONG BLOCKS?`;
    confirmBtn.disabled = false;
    confirmBtn.textContent = 'CLEAR SONG';
    confirmBtn.className = 'hw-btn bg-[#d93829] hover:bg-[#eb493a] text-white px-2.5 py-1 rounded-lg text-[10px] font-extrabold cursor-pointer';
  }
}

function renderSceneLibraryView() {
  const ui = state.songUI;
  const bankBar = document.getElementById('songSceneBankBar');
  const padGrid = document.getElementById('songScenePadGrid');
  if (!bankBar || !padGrid) return;

  // 8 Bank Selector Buttons (01-08 .. 57-64)
  bankBar.innerHTML = '';
  for (let b = 0; b < 8; b++) {
    const startNum = b * 8 + 1;
    const endNum = startNum + 7;
    const isActiveBank = ui.sceneBankPage === b;
    let hasPopulated = false;
    for (let k = b * 8; k < b * 8 + 8; k++) {
      if (!isSceneEmpty(state.scenes[k])) {
        hasPopulated = true;
        break;
      }
    }
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.dataset.sceneBank = String(b);
    btn.className = `hw-btn py-1 rounded-lg font-mono-tech text-[9px] font-extrabold cursor-pointer border ${
      isActiveBank
        ? 'bg-[#d93829] text-white border-amber-300/80'
        : (hasPopulated
          ? 'bg-zinc-700 text-emerald-300 border-zinc-600 hover:bg-zinc-600'
          : 'bg-zinc-800 text-zinc-400 border-zinc-700 hover:bg-zinc-700')
    }`;
    btn.textContent = `${String(startNum).padStart(2, '0')}-${String(endNum).padStart(2, '0')}`;
    btn.addEventListener('click', () => {
      ui.sceneBankPage = b;
      playClick(760);
      renderSongSceneUI();
      updateAllHUD();
    });
    bankBar.appendChild(btn);
  }

  // 8 Scene Pads for Current Bank
  padGrid.innerHTML = '';
  const baseIdx = ui.sceneBankPage * 8;
  for (let offset = 0; offset < 8; offset++) {
    const scIdx = baseIdx + offset;
    const summary = getSceneSummary(state.scenes[scIdx]);
    const refs = getSceneReferences(state, scIdx);
    const isSelected = ui.selectedScene === scIdx;
    const isCurrent = state.currentScene === scIdx;
    const isQueued = state.queuedScene === scIdx;

    const pad = document.createElement('button');
    pad.type = 'button';
    pad.dataset.libraryScene = String(scIdx);
    pad.className = `hw-btn p-2 rounded-xl font-mono-tech text-left flex flex-col justify-between h-[56px] cursor-pointer border ${
      isSelected
        ? 'bg-zinc-700 border-amber-300 ring-2 ring-amber-300 text-white'
        : (isCurrent
          ? 'bg-emerald-950/70 border-emerald-400 text-emerald-200'
          : (!summary.isEmpty
            ? 'bg-zinc-800 border-zinc-600 hover:bg-zinc-700 text-zinc-100'
            : 'bg-[#16181c] border-zinc-800 hover:border-zinc-600 text-zinc-500'))
    }`;

    const top = document.createElement('div');
    top.className = 'flex items-center justify-between w-full gap-1';
    const numSpan = document.createElement('span');
    numSpan.className = 'text-[11px] font-extrabold';
    numSpan.textContent = formatSceneCode(scIdx);

    const badges = document.createElement('div');
    badges.className = 'flex items-center gap-1';
    if (refs.songCount > 0) {
      const sb = document.createElement('span');
      sb.className = 'text-[7.5px] px-1 rounded bg-emerald-500/25 text-emerald-300 font-extrabold';
      sb.textContent = `S×${refs.songCount}`;
      badges.appendChild(sb);
    }
    if (refs.chainCount > 0) {
      const cb = document.createElement('span');
      cb.className = 'text-[7.5px] px-1 rounded bg-amber-500/25 text-amber-300 font-extrabold';
      cb.textContent = 'C';
      badges.appendChild(cb);
    }
    const dot = document.createElement('span');
    dot.className = isQueued
      ? 'w-2 h-2 rounded-full bg-cyan-400 animate-pulse'
      : (isCurrent && state.isPlaying
        ? 'w-2 h-2 rounded-full bg-emerald-400 shadow-[0_0_6px_#34d399]'
        : (!summary.isEmpty ? 'w-2 h-2 rounded-full bg-[#d93829]' : 'w-2 h-2 rounded-full border border-zinc-600'));
    badges.appendChild(dot);

    top.appendChild(numSpan);
    top.appendChild(badges);

    const bottom = document.createElement('div');
    bottom.className = 'text-[8.5px] truncate w-full flex items-center justify-between';
    const leftMeta = document.createElement('span');
    leftMeta.className = summary.isEmpty ? 'text-zinc-600' : 'text-amber-300 font-bold';
    leftMeta.textContent = summary.isEmpty
      ? 'EMPTY'
      : `${summary.activeTracks}T · ${summary.totalEvents} EV${summary.autoSteps > 0 ? ' · A' : ''}`;
    const rightMeta = document.createElement('span');
    rightMeta.className = isCurrent ? 'text-emerald-300 font-extrabold' : 'text-zinc-500';
    rightMeta.textContent = isCurrent ? 'ACTIVE' : (isQueued ? 'NEXT' : '');
    bottom.appendChild(leftMeta);
    bottom.appendChild(rightMeta);

    pad.appendChild(top);
    pad.appendChild(bottom);

    pad.addEventListener('click', () => {
      ui.selectedScene = scIdx;
      if (ui.pendingOp) closeOpStrip();
      playClick(820);
      setFeedback(`SELECTED ${formatSceneCode(scIdx)} (${summary.isEmpty ? 'EMPTY' : `${summary.totalEvents} EV`}) · CUE, EDIT OR ADD TO SONG`, 'neutral');
      renderSongSceneUI();
      updateAllHUD();
    });

    padGrid.appendChild(pad);
  }
}

function renderChainBuilderView() {
  const row = document.getElementById('songChainSlotRow');
  const lenTag = document.getElementById('songChainLenTag');
  const authBtn = document.getElementById('btnChainAuthToggle');
  if (!row) return;

  const chain = state.chain.scenes || [];
  if (lenTag) {
    lenTag.textContent = `${chain.length} BAR${chain.length === 1 ? '' : 'S'} (${chain.length * 16} STEPS)`;
  }

  row.innerHTML = '';
  chain.forEach((scIdx, posIdx) => {
    const isPlayingThis = state.isPlaying && state.transportMode === 'CHAIN' && state.chain.playingChainIndex === posIdx;
    const summary = getSceneSummary(state.scenes[scIdx]);
    const pill = document.createElement('button');
    pill.type = 'button';
    pill.dataset.chainPos = String(posIdx);
    pill.className = `hw-btn px-2 py-1 rounded-lg text-[10px] font-extrabold cursor-pointer border flex items-center gap-1 ${
      isPlayingThis
        ? 'bg-emerald-500 text-black border-white shadow'
        : (!summary.isEmpty
          ? 'bg-zinc-700 text-amber-300 border-amber-400/50 hover:bg-zinc-600'
          : 'bg-zinc-800 text-zinc-200 border-zinc-600 hover:bg-zinc-700')
    }`;
    pill.textContent = `${posIdx + 1}:${formatSceneCode(scIdx)}`;
    pill.title = 'Tap to inspect this scene in Library';
    pill.addEventListener('click', () => {
      state.songUI.selectedScene = scIdx;
      state.songUI.sceneBankPage = Math.floor(scIdx / 8);
      playClick(780);
      renderSongSceneUI();
      updateAllHUD();
    });
    row.appendChild(pill);
  });

  if (authBtn) {
    const safety = evaluateChainRecordingSafety(state, state.activeTrack);
    if (state.chain.overdubAuthorized) {
      authBtn.textContent = 'OVERDUB: AUTHORIZED';
      authBtn.className = 'hw-btn bg-amber-400 text-black py-2 rounded-xl text-[10px] font-extrabold cursor-pointer';
    } else if (safety.needsAuth) {
      authBtn.textContent = `AUTH T${state.activeTrack + 1} OVERDUB`;
      authBtn.className = 'hw-btn bg-red-950/70 hover:bg-red-900 border border-red-400 text-red-200 py-2 rounded-xl text-[10px] font-extrabold cursor-pointer';
    } else {
      authBtn.textContent = `T${state.activeTrack + 1}: READY (SAFE)`;
      authBtn.className = 'hw-btn bg-emerald-950/60 hover:bg-emerald-900/70 border border-emerald-400/60 text-emerald-300 py-2 rounded-xl text-[10px] font-extrabold cursor-pointer';
    }
  }
}

function renderSongArrangeView() {
  const grid = document.getElementById('songArrangeGrid');
  const countTag = document.getElementById('songBlockCountTag');
  const pageLabel = document.getElementById('songPageLabel');
  const loopBtn = document.getElementById('btnSongLoopToggle');
  if (!grid) return;

  const blocks = state.song.blocks || [];
  const totalPages = Math.max(1, Math.ceil(blocks.length / BLOCKS_PER_PAGE));
  state.songUI.songPage = Math.max(0, Math.min(totalPages - 1, state.songUI.songPage));

  if (countTag) {
    countTag.textContent = `${blocks.length} BAR${blocks.length === 1 ? '' : 'S'}`;
  }
  if (pageLabel) {
    pageLabel.textContent = `${state.songUI.songPage + 1}/${totalPages}`;
  }
  if (loopBtn) {
    const loop = Boolean(state.song.loopSong);
    loopBtn.textContent = loop ? 'LOOP SONG' : 'STOP AT END';
    loopBtn.className = loop
      ? 'hw-btn bg-cyan-500/20 border border-cyan-400/70 text-cyan-200 py-1.5 rounded-lg text-[10px] font-extrabold cursor-pointer'
      : 'hw-btn bg-amber-500/20 border border-amber-400/70 text-amber-200 py-1.5 rounded-lg text-[10px] font-extrabold cursor-pointer';
  }

  grid.innerHTML = '';
  if (blocks.length === 0) {
    const emptyMsg = document.createElement('div');
    emptyMsg.className = 'col-span-4 bg-[#16181c] border border-dashed border-zinc-700 rounded-xl p-4 text-center text-[10px] text-zinc-400 flex flex-col items-center justify-center gap-1';
    emptyMsg.innerHTML = `
      <span class="text-amber-300 font-extrabold">SONG ARRANGEMENT IS EMPTY</span>
      <span>Tap "+ ADD SEL SCN" to append references to your 64 Library Scenes.</span>
    `;
    grid.appendChild(emptyMsg);
    return;
  }

  const start = state.songUI.songPage * BLOCKS_PER_PAGE;
  const end = Math.min(blocks.length, start + BLOCKS_PER_PAGE);

  for (let i = start; i < end; i++) {
    const blk = blocks[i];
    const isSel = state.song.selectedBlockIndex === i;
    const isPlayingThis = state.isPlaying && state.transportMode === 'SONG' && state.song.playingBlockIndex === i;
    const summary = getSceneSummary(state.scenes[blk.sceneIndex]);

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.dataset.songBlockIndex = String(i);
    btn.className = `hw-btn px-2 py-1.5 rounded-xl text-left flex flex-col justify-between h-[36px] cursor-pointer border ${
      isPlayingThis
        ? 'bg-emerald-500 text-black border-white ring-2 ring-cyan-300 font-extrabold'
        : (isSel
          ? 'bg-zinc-700 text-white border-amber-300 ring-2 ring-amber-300'
          : 'bg-zinc-800 text-zinc-200 border-zinc-600 hover:bg-zinc-700')
    }`;

    const top = document.createElement('div');
    top.className = 'flex items-center justify-between w-full text-[9.5px] font-extrabold leading-none';
    top.innerHTML = `<span>#${String(i + 1).padStart(2, '0')}</span><span>${formatSceneCode(blk.sceneIndex)}</span>`;

    const sub = document.createElement('div');
    sub.className = `text-[7.5px] leading-none truncate ${isPlayingThis ? 'text-black/80 font-bold' : (summary.isEmpty ? 'text-zinc-500' : 'text-emerald-300')}`;
    sub.textContent = summary.isEmpty ? 'EMPTY REF' : `${summary.activeTracks}T · ${summary.totalEvents} EV`;

    btn.appendChild(top);
    btn.appendChild(sub);

    btn.addEventListener('click', () => {
      state.song.selectedBlockIndex = i;
      state.songUI.selectedScene = blk.sceneIndex;
      playClick(820);
      setFeedback(`SELECTED SONG BLOCK #${i + 1} → ${formatSceneCode(blk.sceneIndex)} (REFERENCE)`, 'neutral');
      renderSongSceneUI();
      updateAllHUD();
    });

    grid.appendChild(btn);
  }
}

export function renderSongSceneUI() {
  const ui = state.songUI;

  // Sub-tab buttons
  document.querySelectorAll('.song-subtab-btn').forEach((btn) => {
    const active = btn.dataset.songTab === ui.subTab;
    btn.className = active
      ? 'song-subtab-btn px-2.5 py-1 rounded-lg font-extrabold cursor-pointer bg-[#d93829] text-white'
      : 'song-subtab-btn px-2.5 py-1 rounded-lg font-extrabold cursor-pointer text-zinc-400 hover:text-white';
  });

  // Show active sub-view panel
  const map = {
    SCENES: 'songSubScenes',
    CHAIN: 'songSubChain',
    SONG: 'songSubArrange'
  };
  Object.entries(map).forEach(([tab, id]) => {
    const el = document.getElementById(id);
    if (!el) return;
    const show = tab === ui.subTab;
    el.classList.toggle('hidden', !show);
    el.classList.toggle('flex', show);
  });

  // Always-visible bounded Undo button
  const undoBtn = document.getElementById('btnSongUndo');
  if (undoBtn) {
    const undo = getUndoSummary(state.sceneUndo);
    undoBtn.disabled = !undo.canUndo;
    undoBtn.textContent = undo.canUndo ? `↶ UNDO (${undo.count})` : '↶ UNDO (0)';
    undoBtn.title = undo.lastLabel ? `Undo: ${undo.lastLabel}` : 'Nothing to undo';
    undoBtn.className = undo.canUndo
      ? 'hw-btn bg-amber-400 hover:bg-amber-300 text-black px-2.5 py-1 rounded-lg text-[10px] font-extrabold cursor-pointer'
      : 'hw-btn bg-zinc-800 text-zinc-500 border border-zinc-700 px-2.5 py-1 rounded-lg text-[10px] font-extrabold cursor-not-allowed';
  }

  renderOpStrip();
  if (ui.subTab === 'SCENES') {
    renderSceneLibraryView();
  } else if (ui.subTab === 'CHAIN') {
    renderChainBuilderView();
  } else {
    renderSongArrangeView();
  }
}

function executePendingOp() {
  const ui = state.songUI;
  const op = ui.pendingOp;
  if (!op) return;

  if (op === 'copy') {
    const res = sceneCopyOp(state, state.sceneUndo, ui.selectedScene, ui.targetScene);
    if (res.ok) {
      markProjectDirty();
      playClick(1100);
      setFeedback(`COPIED ${formatSceneCode(res.src)} → ${formatSceneCode(res.dest)} (UNDO READY)`, 'success');
    }
  } else if (op === 'move') {
    const res = sceneMoveOp(state, state.sceneUndo, ui.selectedScene, ui.targetScene);
    if (res.ok) {
      markProjectDirty();
      ui.selectedScene = res.to;
      ui.sceneBankPage = Math.floor(res.to / 8);
      playClick(1040);
      setFeedback(`MOVED ${formatSceneCode(res.from)} → ${formatSceneCode(res.to)} · REFS UPDATED`, 'success');
    }
  } else if (op === 'swap') {
    const res = sceneSwapOp(state, state.sceneUndo, ui.selectedScene, ui.targetScene);
    if (res.ok) {
      markProjectDirty();
      ui.selectedScene = res.b;
      ui.sceneBankPage = Math.floor(res.b / 8);
      playClick(1080);
      setFeedback(`SWAPPED ${formatSceneCode(res.a)} ↔ ${formatSceneCode(res.b)} · SONG REFS PRESERVED`, 'success');
    }
  } else if (op === 'clear') {
    const res = sceneClearOp(state, state.sceneUndo, ui.selectedScene);
    if (res.ok) {
      markProjectDirty();
      playClick(380);
      setFeedback(`CLEARED ${formatSceneCode(res.target)} (TAP UNDO TO RESTORE)`, 'warn');
    }
  } else if (op === 'clearSong') {
    const res = songClearOp(state, state.sceneUndo);
    if (res.ok) {
      markProjectDirty();
      playClick(380);
      setFeedback('CLEARED SONG ARRANGEMENT · LIBRARY SCENES UNTOUCHED (UNDO READY)', 'warn');
    }
  }

  closeOpStrip();
  renderSequencerGrid();
  syncMutatorForActiveTrack();
  renderSongSceneUI();
  updateAllHUD();
}

export function initSongScene() {
  // Sub-tabs
  document.querySelectorAll('.song-subtab-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.songUI.subTab = btn.dataset.songTab;
      closeOpStrip();
      playClick(860);
      renderSongSceneUI();
      updateAllHUD();
    });
  });

  // Bounded UNDO
  const undoBtn = document.getElementById('btnSongUndo');
  if (undoBtn) {
    undoBtn.addEventListener('click', () => {
      const res = undoLastSceneSongOp(state, state.sceneUndo);
      if (res.undone) {
        markProjectDirty();
        closeOpStrip();
        playClick(980);
        setFeedback(`UNDONE: ${res.label}`, 'success');
        renderSequencerGrid();
        syncMutatorForActiveTrack();
        renderSongSceneUI();
        updateAllHUD();
      }
    });
  }

  // Op strip target controls
  const stepTarget = (delta) => {
    state.songUI.targetScene = ((state.songUI.targetScene + delta) % SCENE_COUNT + SCENE_COUNT) % SCENE_COUNT;
    playClick(760);
    renderSongSceneUI();
    updateAllHUD();
  };
  document.getElementById('btnSongTargetPrev')?.addEventListener('click', () => stepTarget(-1));
  document.getElementById('btnSongTargetNext')?.addEventListener('click', () => stepTarget(1));
  document.getElementById('btnSongTargetPlus8')?.addEventListener('click', () => stepTarget(8));
  document.getElementById('songTargetSelect')?.addEventListener('change', (e) => {
    state.songUI.targetScene = Number(e.target.value) || 0;
    renderSongSceneUI();
    updateAllHUD();
  });
  document.getElementById('btnSongOpConfirm')?.addEventListener('click', executePendingOp);
  document.getElementById('btnSongOpCancel')?.addEventListener('click', () => {
    closeOpStrip();
    playClick(480);
    renderSongSceneUI();
    updateAllHUD();
  });

  // Scene Library Actions
  document.getElementById('btnScnCue')?.addEventListener('click', () => {
    const target = state.songUI.selectedScene;
    const res = requestSceneChange(target);
    playClick(920);
    setFeedback(
      res.immediate
        ? `LOADED ${formatSceneCode(target)} AS ACTIVE SCENE`
        : (res.queuedScene !== null ? `QUEUED ${formatSceneCode(target)} FOR NEXT BAR` : `ACTIVE: ${formatSceneCode(state.currentScene)}`),
      'success'
    );
    renderSequencerGrid();
    renderSongSceneUI();
    updateAllHUD();
  });

  document.getElementById('btnScnCopy')?.addEventListener('click', () => { playClick(860); openOpStrip('copy'); });
  document.getElementById('btnScnMove')?.addEventListener('click', () => { playClick(860); openOpStrip('move'); });
  document.getElementById('btnScnSwap')?.addEventListener('click', () => { playClick(860); openOpStrip('swap'); });
  document.getElementById('btnScnClear')?.addEventListener('click', () => { playClick(520); openOpStrip('clear'); });

  document.getElementById('btnScnDuplicate')?.addEventListener('click', () => {
    const res = sceneDuplicateOp(state, state.sceneUndo, state.songUI.selectedScene);
    if (res.ok) {
      markProjectDirty();
      state.songUI.selectedScene = res.dest;
      state.songUI.sceneBankPage = Math.floor(res.dest / 8);
      playClick(1060);
      setFeedback(`DUPLICATED ${formatSceneCode(res.src)} → ${formatSceneCode(res.dest)} (UNDO READY)`, 'success');
    } else {
      playClick(340);
      setFeedback('ALL 64 SCENES OCCUPIED — CLEAR A SCENE OR USE COPY →', 'warn');
    }
    renderSongSceneUI();
    updateAllHUD();
  });

  document.getElementById('btnScnInsert')?.addEventListener('click', () => {
    const res = sceneInsertOp(state, state.sceneUndo, state.songUI.selectedScene);
    if (res.ok) {
      markProjectDirty();
      playClick(1020);
      setFeedback(`INSERTED EMPTY SCENE AT ${formatSceneCode(res.insertedAt)} · REFS SHIFTED SAFELY`, 'success');
    } else {
      playClick(340);
      setFeedback(res.message || 'CANNOT INSERT SCENE', 'warn');
    }
    renderSequencerGrid();
    renderSongSceneUI();
    updateAllHUD();
  });

  document.getElementById('btnScnAddToChain')?.addEventListener('click', () => {
    const cur = [...(state.chain.scenes || [])];
    if (cur.length >= MAX_CHAIN_LENGTH) {
      playClick(340);
      setFeedback(`CHAIN MAX LENGTH IS ${MAX_CHAIN_LENGTH} SCENES`, 'warn');
    } else {
      cur.push(state.songUI.selectedScene);
      setChainScenes(state, cur);
      markProjectDirty();
      playClick(960);
      setFeedback(`ADDED ${formatSceneCode(state.songUI.selectedScene)} TO CHAIN (${cur.length} BARS)`, 'success');
    }
    renderSongSceneUI();
    updateAllHUD();
  });

  document.getElementById('btnScnAddToSong')?.addEventListener('click', () => {
    const res = songAddBlockOp(state, state.sceneUndo, state.songUI.selectedScene);
    if (res.ok) {
      markProjectDirty();
      playClick(1040);
      setFeedback(`ADDED ${formatSceneCode(state.songUI.selectedScene)} TO SONG (BAR #${res.index + 1})`, 'success');
    } else {
      playClick(340);
      setFeedback('SONG ARRANGEMENT FULL', 'warn');
    }
    renderSongSceneUI();
    updateAllHUD();
  });

  // Chain Builder Actions
  const applyPreset = (len) => {
    const seq = buildFixedChainFromScene(state.songUI.selectedScene, len);
    setChainScenes(state, seq);
    markProjectDirty();
    playClick(920);
    setFeedback(`SET ${len}-BAR CHAIN: ${seq.map(formatSceneCode).join(' → ')}`, 'success');
    renderSongSceneUI();
    updateAllHUD();
  };
  document.getElementById('btnChainPreset2')?.addEventListener('click', () => applyPreset(2));
  document.getElementById('btnChainPreset4')?.addEventListener('click', () => applyPreset(4));
  document.getElementById('btnChainPreset8')?.addEventListener('click', () => applyPreset(8));

  document.getElementById('btnChainAppendSel')?.addEventListener('click', () => {
    const cur = [...(state.chain.scenes || [])];
    if (cur.length >= MAX_CHAIN_LENGTH) {
      playClick(340);
      setFeedback(`CHAIN MAX LENGTH IS ${MAX_CHAIN_LENGTH} BARS`, 'warn');
    } else {
      cur.push(state.songUI.selectedScene);
      setChainScenes(state, cur);
      markProjectDirty();
      playClick(940);
      setFeedback(`APPENDED ${formatSceneCode(state.songUI.selectedScene)} TO CHAIN`, 'success');
    }
    renderSongSceneUI();
    updateAllHUD();
  });

  document.getElementById('btnChainPopLast')?.addEventListener('click', () => {
    const cur = [...(state.chain.scenes || [])];
    if (cur.length > 1) {
      cur.pop();
      setChainScenes(state, cur);
      markProjectDirty();
      playClick(580);
      setFeedback(`REMOVED LAST CHAIN BAR (${cur.length} BARS REMAINING)`, 'neutral');
    } else {
      playClick(360);
      setFeedback('CHAIN MUST CONTAIN AT LEAST 1 SCENE', 'warn');
    }
    renderSongSceneUI();
    updateAllHUD();
  });

  document.getElementById('btnChainAuthToggle')?.addEventListener('click', () => {
    state.chain.overdubAuthorized = !state.chain.overdubAuthorized;
    playClick(state.chain.overdubAuthorized ? 1020 : 620);
    setFeedback(
      state.chain.overdubAuthorized
        ? `AUTHORIZED CHAIN OVERDUB ON ACTIVE TRACK T${state.activeTrack + 1}`
        : 'CHAIN OVERDUB GUARD RESTORED (PROTECTS EXISTING TRACK NOTES)',
      state.chain.overdubAuthorized ? 'warn' : 'neutral'
    );
    renderSongSceneUI();
    updateAllHUD();
  });

  document.getElementById('btnChainPlayNow')?.addEventListener('click', () => {
    setTransportMode('CHAIN');
    startTransport({ modeOverride: 'CHAIN' });
    renderSongSceneUI();
  });

  document.getElementById('btnChainRecNow')?.addEventListener('click', () => {
    setTransportMode('CHAIN');
    requestLiveRecToggle();
    renderSongSceneUI();
  });

  // Song Arrangement Actions
  document.getElementById('btnSongPagePrev')?.addEventListener('click', () => {
    state.songUI.songPage = Math.max(0, state.songUI.songPage - 1);
    playClick(700);
    renderSongSceneUI();
  });
  document.getElementById('btnSongPageNext')?.addEventListener('click', () => {
    state.songUI.songPage += 1;
    playClick(780);
    renderSongSceneUI();
  });

  document.getElementById('btnSongAddBlock')?.addEventListener('click', () => {
    const res = songAddBlockOp(state, state.sceneUndo, state.songUI.selectedScene);
    if (res.ok) {
      markProjectDirty();
      state.songUI.songPage = Math.floor(res.index / BLOCKS_PER_PAGE);
      playClick(1020);
      setFeedback(`APPENDED ${formatSceneCode(state.songUI.selectedScene)} AT SONG BAR #${res.index + 1}`, 'success');
    }
    renderSongSceneUI();
    updateAllHUD();
  });

  document.getElementById('btnSongInsBlock')?.addEventListener('click', () => {
    const res = songInsertBlockOp(state, state.sceneUndo, state.song.selectedBlockIndex, state.songUI.selectedScene);
    if (res.ok) {
      markProjectDirty();
      playClick(980);
      setFeedback(`INSERTED ${formatSceneCode(state.songUI.selectedScene)} AT BAR #${res.index + 1}`, 'success');
    }
    renderSongSceneUI();
    updateAllHUD();
  });

  document.getElementById('btnSongDupBlock')?.addEventListener('click', () => {
    const res = songDuplicateBlockOp(state, state.sceneUndo, state.song.selectedBlockIndex);
    if (res.ok) {
      markProjectDirty();
      state.songUI.songPage = Math.floor(res.index / BLOCKS_PER_PAGE);
      playClick(960);
      setFeedback(`DUPLICATED SONG BLOCK → BAR #${res.index + 1}`, 'success');
    }
    renderSongSceneUI();
    updateAllHUD();
  });

  document.getElementById('btnSongMoveLeft')?.addEventListener('click', () => {
    const cur = state.song.selectedBlockIndex;
    const res = songMoveBlockOp(state, state.sceneUndo, cur, cur - 1);
    if (res.ok) {
      markProjectDirty();
      state.songUI.songPage = Math.floor(res.to / BLOCKS_PER_PAGE);
      playClick(820);
      setFeedback(`MOVED SONG BLOCK TO BAR #${res.to + 1}`, 'neutral');
    }
    renderSongSceneUI();
    updateAllHUD();
  });

  document.getElementById('btnSongMoveRight')?.addEventListener('click', () => {
    const cur = state.song.selectedBlockIndex;
    const res = songMoveBlockOp(state, state.sceneUndo, cur, cur + 1);
    if (res.ok) {
      markProjectDirty();
      state.songUI.songPage = Math.floor(res.to / BLOCKS_PER_PAGE);
      playClick(880);
      setFeedback(`MOVED SONG BLOCK TO BAR #${res.to + 1}`, 'neutral');
    }
    renderSongSceneUI();
    updateAllHUD();
  });

  document.getElementById('btnSongRemBlock')?.addEventListener('click', () => {
    const res = songRemoveBlockOp(state, state.sceneUndo, state.song.selectedBlockIndex);
    if (res.ok) {
      markProjectDirty();
      playClick(460);
      setFeedback('REMOVED SONG BLOCK (LIBRARY SCENE UNTOUCHED)', 'neutral');
    }
    renderSongSceneUI();
    updateAllHUD();
  });

  document.getElementById('btnSongLoopToggle')?.addEventListener('click', () => {
    state.song.loopSong = !state.song.loopSong;
    markProjectDirty();
    playClick(state.song.loopSong ? 940 : 680);
    setFeedback(state.song.loopSong ? 'SONG END MODE: LOOP SONG' : 'SONG END MODE: STOP AT END', 'neutral');
    renderSongSceneUI();
    updateAllHUD();
  });

  document.getElementById('btnSongClearAll')?.addEventListener('click', () => {
    if (state.song.blocks.length === 0) return;
    playClick(500);
    openOpStrip('clearSong');
  });

  document.getElementById('btnSongPlayNow')?.addEventListener('click', () => {
    setTransportMode('SONG');
    startTransport({ modeOverride: 'SONG' });
    renderSongSceneUI();
  });

  renderSongSceneUI();
}
