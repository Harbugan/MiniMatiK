/**
 * MiniMatik — Scene Library Manager, Reference-Based Song Arrangement,
 * Fixed-Length Chain Model & Bounded Undo History
 *
 * Pure, DOM-free module managing:
 * - 64-scene Library operations: Copy, Clear, Duplicate, Move, Swap, Insert
 * - Non-destructive reference-based Song Arrangement (repeated blocks, reorder,
 *   insert, remove, clear, LOOP SONG / STOP AT END)
 * - Fixed-length CHAIN sequence selection & safe overdub/overwrite authorization
 * - Bounded Undo history (MAX_UNDO_HISTORY = 25) storing lightweight scene deltas
 *   and arrangement snapshots ONLY — NEVER duplicating AudioBuffers or rawBytes.
 */
import {
  SCENE_COUNT,
  TRACK_COUNT,
  STEP_COUNT,
  createEmptyScene,
  cloneScene,
  isSceneEmpty,
  migrateStep
} from './sequencer-model.js';
import { stepHasAutomation, trackHasAutomation } from './mutate-automation.js';

export const MAX_UNDO_HISTORY = 25;
export const MAX_CHAIN_LENGTH = 16;
export const MAX_SONG_BLOCKS = 128;

let nextSongBlockCounter = 1;

export function generateSongBlockId() {
  return `blk_${nextSongBlockCounter++}`;
}

export function normalizeSceneIndex(idx) {
  const n = Math.floor(Number(idx));
  if (!Number.isFinite(n)) return 0;
  return ((n % SCENE_COUNT) + SCENE_COUNT) % SCENE_COUNT;
}

export function createInitialSceneNames() {
  return Array.from({ length: SCENE_COUNT }, () => '');
}

export function createInitialChainState() {
  return {
    scenes: [0, 1, 2, 3], // Default 4-bar fixed chain (SCN 01..04)
    overdubAuthorized: false,
    playingChainIndex: 0
  };
}

export function createInitialSongState() {
  return {
    blocks: [], // [{ id, sceneIndex }, ...]
    loopSong: true, // true = LOOP SONG, false = STOP AT END
    selectedBlockIndex: 0,
    playingBlockIndex: 0
  };
}

export function createSceneUndoStack() {
  return {
    entries: [], // [{ label, timestamp, sceneDeltas: [{ index, scene, name }], songBlocks, loopSong, chainScenes, currentScene }]
    maxEntries: MAX_UNDO_HISTORY
  };
}

export function formatSceneCode(sceneIndex) {
  return `SCN ${String(normalizeSceneIndex(sceneIndex) + 1).padStart(2, '0')}`;
}

/**
 * Summarizes notes, automation, and active tracks inside one scene.
 */
export function getSceneSummary(scene) {
  if (!Array.isArray(scene)) {
    return { isEmpty: true, activeTracks: 0, totalEvents: 0, autoSteps: 0 };
  }
  let activeTracks = 0;
  let totalEvents = 0;
  let autoSteps = 0;

  for (let t = 0; t < Math.min(TRACK_COUNT, scene.length); t++) {
    const trackSteps = scene[t];
    if (!Array.isArray(trackSteps)) continue;
    let trackHasData = false;
    for (let s = 0; s < Math.min(STEP_COUNT, trackSteps.length); s++) {
      const st = migrateStep(trackSteps[s], s);
      if (st.events.length > 0) {
        totalEvents += st.events.length;
        trackHasData = true;
      }
      if (stepHasAutomation(st)) {
        autoSteps++;
        trackHasData = true;
      }
    }
    if (trackHasData) activeTracks++;
  }

  return {
    isEmpty: totalEvents === 0 && autoSteps === 0,
    activeTracks,
    totalEvents,
    autoSteps
  };
}

/**
 * Returns true if a specific track inside `scene` has any note events or automation.
 */
export function isSceneTrackEmpty(scene, trackIndex) {
  if (!Array.isArray(scene) || !Array.isArray(scene[trackIndex])) return true;
  const trackSteps = scene[trackIndex];
  if (trackHasAutomation(trackSteps)) return false;
  for (let s = 0; s < Math.min(STEP_COUNT, trackSteps.length); s++) {
    const st = migrateStep(trackSteps[s], s);
    if (st.events.length > 0) return false;
  }
  return true;
}

/**
 * Counts and locates every Song Arrangement and Chain reference to `sceneIndex`.
 */
export function getSceneReferences(appState, sceneIndex) {
  const idx = normalizeSceneIndex(sceneIndex);
  const songBlockIndices = [];
  const blocks = appState.song?.blocks || [];
  for (let i = 0; i < blocks.length; i++) {
    if (blocks[i].sceneIndex === idx) {
      songBlockIndices.push(i);
    }
  }

  const chainIndices = [];
  const chainScenes = appState.chain?.scenes || [];
  for (let i = 0; i < chainScenes.length; i++) {
    if (chainScenes[i] === idx) {
      chainIndices.push(i);
    }
  }

  return {
    sceneIndex: idx,
    songCount: songBlockIndices.length,
    songBlockIndices,
    chainCount: chainIndices.length,
    chainIndices,
    totalRefs: songBlockIndices.length + chainIndices.length
  };
}

/**
 * Pushes a lightweight, bounded Undo entry capturing ONLY the specified scene
 * indices (never AudioBuffers/soundbank) plus song/chain references.
 */
function pushUndoEntry(appState, undoStack, label, affectedSceneIndices = []) {
  if (!undoStack || !Array.isArray(undoStack.entries)) return;
  const uniqueIndices = [...new Set(affectedSceneIndices.map(normalizeSceneIndex))];
  const sceneDeltas = uniqueIndices.map((idx) => ({
    index: idx,
    scene: cloneScene(appState.scenes[idx]),
    name: appState.sceneNames?.[idx] || ''
  }));

  const entry = {
    label,
    timestamp: Date.now(),
    sceneDeltas,
    songBlocks: (appState.song?.blocks || []).map((b) => ({ id: b.id, sceneIndex: b.sceneIndex })),
    loopSong: Boolean(appState.song?.loopSong ?? true),
    selectedBlockIndex: appState.song?.selectedBlockIndex || 0,
    chainScenes: [...(appState.chain?.scenes || [])],
    currentScene: appState.currentScene || 0
  };

  undoStack.entries.push(entry);
  const maxEntries = undoStack.maxEntries || MAX_UNDO_HISTORY;
  if (undoStack.entries.length > maxEntries) {
    undoStack.entries.splice(0, undoStack.entries.length - maxEntries);
  }
}

export function getUndoSummary(undoStack) {
  if (!undoStack || !Array.isArray(undoStack.entries) || undoStack.entries.length === 0) {
    return { canUndo: false, count: 0, lastLabel: null };
  }
  const top = undoStack.entries[undoStack.entries.length - 1];
  return {
    canUndo: true,
    count: undoStack.entries.length,
    lastLabel: top.label
  };
}

/**
 * Restores the most recent Scene Library or Song Arrangement operation cleanly.
 */
export function undoLastSceneSongOp(appState, undoStack) {
  if (!undoStack || !Array.isArray(undoStack.entries) || undoStack.entries.length === 0) {
    return { undone: false, reason: 'EMPTY_UNDO' };
  }
  const entry = undoStack.entries.pop();

  for (const delta of entry.sceneDeltas) {
    appState.scenes[delta.index] = cloneScene(delta.scene);
    if (Array.isArray(appState.sceneNames)) {
      appState.sceneNames[delta.index] = delta.name || '';
    }
  }

  if (appState.song) {
    appState.song.blocks = entry.songBlocks.map((b) => ({ id: b.id, sceneIndex: b.sceneIndex }));
    appState.song.loopSong = entry.loopSong;
    appState.song.selectedBlockIndex = Math.max(
      0,
      Math.min(Math.max(0, appState.song.blocks.length - 1), entry.selectedBlockIndex)
    );
  }

  if (appState.chain) {
    appState.chain.scenes = [...entry.chainScenes];
    appState.chain.overdubAuthorized = false;
  }

  if (!appState.isPlaying) {
    appState.currentScene = normalizeSceneIndex(entry.currentScene);
  }

  return {
    undone: true,
    label: entry.label,
    remainingCount: undoStack.entries.length
  };
}

// ============================================================================
// SCENE LIBRARY OPERATIONS (64 slots x 7 tracks)
// ============================================================================

export function sceneCopyOp(appState, undoStack, srcIdx, destIdx) {
  const src = normalizeSceneIndex(srcIdx);
  const dest = normalizeSceneIndex(destIdx);
  if (src === dest) {
    return { ok: false, reason: 'SAME_SCENE' };
  }

  const overwritten = !isSceneEmpty(appState.scenes[dest]);
  const destRefs = getSceneReferences(appState, dest);
  pushUndoEntry(appState, undoStack, `COPY ${formatSceneCode(src)} → ${formatSceneCode(dest)}`, [dest]);

  appState.scenes[dest] = cloneScene(appState.scenes[src]);
  if (Array.isArray(appState.sceneNames)) {
    appState.sceneNames[dest] = appState.sceneNames[src] || '';
  }

  return {
    ok: true,
    src,
    dest,
    overwritten,
    destRefs
  };
}

export function sceneDuplicateOp(appState, undoStack, srcIdx, preferredDestIdx = null) {
  const src = normalizeSceneIndex(srcIdx);
  let dest = null;

  if (preferredDestIdx !== null && Number.isInteger(preferredDestIdx)) {
    dest = normalizeSceneIndex(preferredDestIdx);
    if (dest === src) dest = null;
  }

  if (dest === null) {
    // Find nearest empty slot after src (wrapping around 0..63)
    for (let offset = 1; offset < SCENE_COUNT; offset++) {
      const candidate = (src + offset) % SCENE_COUNT;
      if (isSceneEmpty(appState.scenes[candidate])) {
        dest = candidate;
        break;
      }
    }
  }

  if (dest === null) {
    return { ok: false, reason: 'NO_EMPTY_SCENE' };
  }

  const overwritten = !isSceneEmpty(appState.scenes[dest]);
  pushUndoEntry(appState, undoStack, `DUPLICATE ${formatSceneCode(src)} → ${formatSceneCode(dest)}`, [dest]);

  appState.scenes[dest] = cloneScene(appState.scenes[src]);
  if (Array.isArray(appState.sceneNames)) {
    const baseName = appState.sceneNames[src] || '';
    appState.sceneNames[dest] = baseName ? `${baseName} (2)`.slice(0, 20) : '';
  }

  return { ok: true, src, dest, overwritten };
}

export function sceneClearOp(appState, undoStack, targetIdx) {
  const target = normalizeSceneIndex(targetIdx);
  const wasEmpty = isSceneEmpty(appState.scenes[target]);
  const refs = getSceneReferences(appState, target);

  pushUndoEntry(appState, undoStack, `CLEAR ${formatSceneCode(target)}`, [target]);

  appState.scenes[target] = createEmptyScene();
  if (Array.isArray(appState.sceneNames)) {
    appState.sceneNames[target] = '';
  }

  return {
    ok: true,
    target,
    wasEmpty,
    refs
  };
}

/**
 * Moves scene content from `fromIdx` to `toIdx`, leaving `fromIdx` empty,
 * and preserves reference integrity by updating Song Arrangement & Chain
 * references pointing to `fromIdx` so they follow the moved scene to `toIdx`.
 */
export function sceneMoveOp(appState, undoStack, fromIdx, toIdx) {
  const from = normalizeSceneIndex(fromIdx);
  const to = normalizeSceneIndex(toIdx);
  if (from === to) {
    return { ok: false, reason: 'SAME_SCENE' };
  }

  const overwritten = !isSceneEmpty(appState.scenes[to]);
  const destRefsBefore = getSceneReferences(appState, to);

  pushUndoEntry(appState, undoStack, `MOVE ${formatSceneCode(from)} → ${formatSceneCode(to)}`, [from, to]);

  appState.scenes[to] = cloneScene(appState.scenes[from]);
  appState.scenes[from] = createEmptyScene();

  if (Array.isArray(appState.sceneNames)) {
    appState.sceneNames[to] = appState.sceneNames[from] || '';
    appState.sceneNames[from] = '';
  }

  // Remap Song Arrangement & Chain references pointing to `from` -> `to`
  let remappedSongBlocks = 0;
  if (appState.song?.blocks) {
    for (const blk of appState.song.blocks) {
      if (blk.sceneIndex === from) {
        blk.sceneIndex = to;
        remappedSongBlocks++;
      }
    }
  }
  let remappedChainEntries = 0;
  if (appState.chain?.scenes) {
    for (let i = 0; i < appState.chain.scenes.length; i++) {
      if (appState.chain.scenes[i] === from) {
        appState.chain.scenes[i] = to;
        remappedChainEntries++;
      }
    }
  }

  if (appState.currentScene === from && !appState.isPlaying) {
    appState.currentScene = to;
  }

  return {
    ok: true,
    from,
    to,
    overwritten,
    destRefsBefore,
    remappedSongBlocks,
    remappedChainEntries
  };
}

/**
 * Swaps two scenes in the Library and remaps Song Arrangement & Chain references
 * (`a <-> b`) so the musical Song / Chain playback remains 100% intact.
 */
export function sceneSwapOp(appState, undoStack, idxA, idxB) {
  const a = normalizeSceneIndex(idxA);
  const b = normalizeSceneIndex(idxB);
  if (a === b) {
    return { ok: false, reason: 'SAME_SCENE' };
  }

  pushUndoEntry(appState, undoStack, `SWAP ${formatSceneCode(a)} ↔ ${formatSceneCode(b)}`, [a, b]);

  const tmpScene = appState.scenes[a];
  appState.scenes[a] = appState.scenes[b];
  appState.scenes[b] = tmpScene;

  if (Array.isArray(appState.sceneNames)) {
    const tmpName = appState.sceneNames[a];
    appState.sceneNames[a] = appState.sceneNames[b];
    appState.sceneNames[b] = tmpName;
  }

  let remappedSongBlocks = 0;
  if (appState.song?.blocks) {
    for (const blk of appState.song.blocks) {
      if (blk.sceneIndex === a) {
        blk.sceneIndex = b;
        remappedSongBlocks++;
      } else if (blk.sceneIndex === b) {
        blk.sceneIndex = a;
        remappedSongBlocks++;
      }
    }
  }
  let remappedChainEntries = 0;
  if (appState.chain?.scenes) {
    for (let i = 0; i < appState.chain.scenes.length; i++) {
      if (appState.chain.scenes[i] === a) {
        appState.chain.scenes[i] = b;
        remappedChainEntries++;
      } else if (appState.chain.scenes[i] === b) {
        appState.chain.scenes[i] = a;
        remappedChainEntries++;
      }
    }
  }

  if (!appState.isPlaying) {
    if (appState.currentScene === a) appState.currentScene = b;
    else if (appState.currentScene === b) appState.currentScene = a;
  }

  return {
    ok: true,
    a,
    b,
    remappedSongBlocks,
    remappedChainEntries
  };
}

/**
 * Inserts a fresh empty scene at `insertAtIdx`, shifting `[insertAtIdx..62]`
 * right to `[insertAtIdx+1..63]` and incrementing all Song / Chain references
 * `>= insertAtIdx` by +1 so referenced scenes never shift or corrupt.
 *
 * Refuses if slot 64 (`index 63`) is non-empty or referenced so content is
 * never silently pushed off the end of the 64-scene bank.
 */
export function sceneInsertOp(appState, undoStack, insertAtIdx) {
  const idx = normalizeSceneIndex(insertAtIdx);
  const lastIdx = SCENE_COUNT - 1;

  if (!isSceneEmpty(appState.scenes[lastIdx])) {
    return {
      ok: false,
      reason: 'LAST_SLOT_OCCUPIED',
      message: 'Cannot insert: SCN 64 is occupied. Clear or move SCN 64 first.'
    };
  }
  const lastRefs = getSceneReferences(appState, lastIdx);
  if (lastRefs.totalRefs > 0) {
    return {
      ok: false,
      reason: 'LAST_SLOT_REFERENCED',
      message: 'Cannot insert: SCN 64 is referenced in Song or Chain.'
    };
  }

  const affected = [];
  for (let i = idx; i < SCENE_COUNT; i++) {
    affected.push(i);
  }
  pushUndoEntry(appState, undoStack, `INSERT AT ${formatSceneCode(idx)}`, affected);

  for (let i = lastIdx; i > idx; i--) {
    appState.scenes[i] = appState.scenes[i - 1];
    if (Array.isArray(appState.sceneNames)) {
      appState.sceneNames[i] = appState.sceneNames[i - 1] || '';
    }
  }
  appState.scenes[idx] = createEmptyScene();
  if (Array.isArray(appState.sceneNames)) {
    appState.sceneNames[idx] = '';
  }

  if (appState.song?.blocks) {
    for (const blk of appState.song.blocks) {
      if (blk.sceneIndex >= idx && blk.sceneIndex < lastIdx) {
        blk.sceneIndex += 1;
      }
    }
  }
  if (appState.chain?.scenes) {
    for (let i = 0; i < appState.chain.scenes.length; i++) {
      if (appState.chain.scenes[i] >= idx && appState.chain.scenes[i] < lastIdx) {
        appState.chain.scenes[i] += 1;
      }
    }
  }

  if (!appState.isPlaying && appState.currentScene >= idx && appState.currentScene < lastIdx) {
    appState.currentScene += 1;
  }

  return { ok: true, insertedAt: idx };
}

// ============================================================================
// SONG ARRANGEMENT OPERATIONS (Strictly References — Never Mutates Library)
// ============================================================================

export function songAddBlockOp(appState, undoStack, sceneIdx) {
  if (!appState.song) return { ok: false, reason: 'NO_SONG_STATE' };
  if (appState.song.blocks.length >= MAX_SONG_BLOCKS) {
    return { ok: false, reason: 'SONG_FULL' };
  }
  const idx = normalizeSceneIndex(sceneIdx);
  pushUndoEntry(appState, undoStack, `SONG +${formatSceneCode(idx)}`, []);

  const block = { id: generateSongBlockId(), sceneIndex: idx };
  appState.song.blocks.push(block);
  appState.song.selectedBlockIndex = appState.song.blocks.length - 1;
  return { ok: true, block, index: appState.song.selectedBlockIndex };
}

export function songInsertBlockOp(appState, undoStack, atBlockIdx, sceneIdx) {
  if (!appState.song) return { ok: false, reason: 'NO_SONG_STATE' };
  if (appState.song.blocks.length >= MAX_SONG_BLOCKS) {
    return { ok: false, reason: 'SONG_FULL' };
  }
  const idx = normalizeSceneIndex(sceneIdx);
  const pos = Math.max(0, Math.min(appState.song.blocks.length, Math.floor(Number(atBlockIdx) || 0)));
  pushUndoEntry(appState, undoStack, `SONG INS ${formatSceneCode(idx)} @#${pos + 1}`, []);

  const block = { id: generateSongBlockId(), sceneIndex: idx };
  appState.song.blocks.splice(pos, 0, block);
  appState.song.selectedBlockIndex = pos;
  return { ok: true, block, index: pos };
}

export function songDuplicateBlockOp(appState, undoStack, blockIdx) {
  if (!appState.song) return { ok: false, reason: 'NO_SONG_STATE' };
  const blocks = appState.song.blocks;
  if (blockIdx < 0 || blockIdx >= blocks.length) return { ok: false, reason: 'OUT_OF_RANGE' };
  if (blocks.length >= MAX_SONG_BLOCKS) return { ok: false, reason: 'SONG_FULL' };

  const source = blocks[blockIdx];
  pushUndoEntry(appState, undoStack, `SONG DUP #${blockIdx + 1} (${formatSceneCode(source.sceneIndex)})`, []);

  const copy = { id: generateSongBlockId(), sceneIndex: source.sceneIndex };
  blocks.splice(blockIdx + 1, 0, copy);
  appState.song.selectedBlockIndex = blockIdx + 1;
  return { ok: true, block: copy, index: blockIdx + 1 };
}

export function songMoveBlockOp(appState, undoStack, fromBlockIdx, toBlockIdx) {
  if (!appState.song) return { ok: false, reason: 'NO_SONG_STATE' };
  const blocks = appState.song.blocks;
  if (fromBlockIdx < 0 || fromBlockIdx >= blocks.length) return { ok: false, reason: 'OUT_OF_RANGE' };
  const dest = Math.max(0, Math.min(blocks.length - 1, Math.floor(Number(toBlockIdx) || 0)));
  if (fromBlockIdx === dest) return { ok: false, reason: 'NO_OP' };

  pushUndoEntry(appState, undoStack, `SONG MOVE #${fromBlockIdx + 1} → #${dest + 1}`, []);

  const [moved] = blocks.splice(fromBlockIdx, 1);
  blocks.splice(dest, 0, moved);
  appState.song.selectedBlockIndex = dest;
  return { ok: true, from: fromBlockIdx, to: dest };
}

export function songRemoveBlockOp(appState, undoStack, blockIdx) {
  if (!appState.song) return { ok: false, reason: 'NO_SONG_STATE' };
  const blocks = appState.song.blocks;
  if (blockIdx < 0 || blockIdx >= blocks.length) return { ok: false, reason: 'OUT_OF_RANGE' };

  const removed = blocks[blockIdx];
  pushUndoEntry(appState, undoStack, `SONG REM #${blockIdx + 1} (${formatSceneCode(removed.sceneIndex)})`, []);

  blocks.splice(blockIdx, 1);
  appState.song.selectedBlockIndex = Math.max(0, Math.min(blocks.length - 1, blockIdx));
  return { ok: true, removed };
}

export function songClearOp(appState, undoStack) {
  if (!appState.song) return { ok: false, reason: 'NO_SONG_STATE' };
  if (appState.song.blocks.length === 0) return { ok: false, reason: 'ALREADY_EMPTY' };

  pushUndoEntry(appState, undoStack, `CLEAR SONG (${appState.song.blocks.length} BARS)`, []);
  appState.song.blocks = [];
  appState.song.selectedBlockIndex = 0;
  appState.song.playingBlockIndex = 0;
  return { ok: true };
}

// ============================================================================
// CHAIN SEQUENCE HELPERS & SAFE OVERDUB GUARD
// ============================================================================

export function buildFixedChainFromScene(startSceneIdx, length = 4) {
  const start = normalizeSceneIndex(startSceneIdx);
  const count = Math.max(1, Math.min(MAX_CHAIN_LENGTH, Math.floor(Number(length) || 4)));
  const out = [];
  for (let i = 0; i < count; i++) {
    out.push((start + i) % SCENE_COUNT);
  }
  return out;
}

export function setChainScenes(appState, sceneIndices) {
  if (!appState.chain) return [];
  const cleaned = (Array.isArray(sceneIndices) ? sceneIndices : [])
    .slice(0, MAX_CHAIN_LENGTH)
    .map(normalizeSceneIndex);
  appState.chain.scenes = cleaned.length > 0 ? cleaned : [normalizeSceneIndex(appState.currentScene)];
  appState.chain.overdubAuthorized = false;
  appState.chain.playingChainIndex = 0;
  return [...appState.chain.scenes];
}

/**
 * Evaluates whether CHAIN recording into `state.chain.scenes` for `trackIndex`
 * can start immediately or requires explicit user authorization.
 *
 * Rules:
 * - Empty scenes: always safe.
 * - Scenes with content ONLY on OTHER tracks (active track is empty): safe for
 *   track-specific overdub (other tracks are preserved untouched).
 * - Scenes with existing content on `trackIndex`: require explicit
 *   `state.chain.overdubAuthorized === true` so no destructive/unintended
 *   overwrite ever happens silently.
 */
export function evaluateChainRecordingSafety(appState, trackIndex = appState.activeTrack) {
  const chainScenes = appState.chain?.scenes || [];
  if (chainScenes.length === 0) {
    return {
      valid: false,
      safe: false,
      needsAuth: false,
      reason: 'EMPTY_CHAIN',
      trackConflictScenes: [],
      otherTrackOnlyScenes: [],
      emptyScenes: []
    };
  }

  const uniqueScenes = [...new Set(chainScenes.map(normalizeSceneIndex))];
  const trackConflictScenes = [];
  const otherTrackOnlyScenes = [];
  const emptyScenes = [];

  for (const scIdx of uniqueScenes) {
    const scene = appState.scenes[scIdx];
    if (isSceneEmpty(scene)) {
      emptyScenes.push(scIdx);
    } else if (isSceneTrackEmpty(scene, trackIndex)) {
      otherTrackOnlyScenes.push(scIdx);
    } else {
      trackConflictScenes.push(scIdx);
    }
  }

  const authorized = Boolean(appState.chain?.overdubAuthorized);
  const needsAuth = trackConflictScenes.length > 0 && !authorized;

  return {
    valid: true,
    safe: !needsAuth,
    needsAuth,
    authorized,
    trackConflictScenes,
    otherTrackOnlyScenes,
    emptyScenes
  };
}
