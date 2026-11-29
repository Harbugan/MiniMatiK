/**
 * MiniMatik — Shared Application State & Musical Constants
 *
 * Single source of truth for application state across all six peer-level pages:
 * 01 SAMPLER, 02 CHORDMATIK, 03 SEQ-16, 04 SONG / SCENE, 05 MUTATE, 06 PROJECT.
 * Manages 19-slot soundbank, 7 tracks, 64 scenes x 16 steps, fixed-length CHAIN,
 * reference-based Song Arrangement, bounded scene Undo, Metronome/Count-In,
 * ChordMatiK, X/Y Mutate, and Project persistence metadata.
 */
import {
  createEmptySoundbank,
  createInitialTracks,
  getLoadedCount as getSoundbankLoadedCount
} from './soundbank-state.js';
import {
  CHROMATIC_ROOTS,
  NOTE_NAMES,
  STRUM_DEFAULT_MS
} from './chordmatik-theory.js';
import { createInitialScenes, TRACK_COUNT } from './sequencer-model.js';
import {
  trackHasAutomation,
  countTrackAutoCoveredSteps
} from './mutate-automation.js';
import {
  createInitialSceneNames,
  createInitialChainState,
  createInitialSongState,
  createSceneUndoStack
} from './scene-song-model.js';

export const DECK_MODES = ['SAMPLER', 'CHORDMATIK', 'SEQ', 'SONG', 'MUTATE', 'PROJECT'];

export const JP_MODE_TITLES = {
  SAMPLER: 'サウンドバンク',
  CHORDMATIK: 'コードマティック',
  SEQ: 'シーケンサー',
  SONG: 'ソング場面',
  MUTATE: 'ミューテーター',
  PROJECT: 'プロジェクト'
};

export const MODE_DISPLAY_LABELS = {
  SAMPLER: '01. SAMPLER',
  CHORDMATIK: '02. CHORDMATIK',
  SEQ: '03. SEQ-16',
  SONG: '04. SONG / SCENE',
  MUTATE: '05. MUTATE',
  PROJECT: '06. PROJECT'
};

// All 12 chromatic keys (C through B)
export const ROOT_NOTES = CHROMATIC_ROOTS;

export { NOTE_NAMES, createInitialScenes };

export function createInitialState() {
  const now = Date.now();
  return {
    modeIndex: 0, // 0: SAMPLER, 1: CHORDMATIK, 2: SEQ, 3: SONG, 4: MUTATE, 5: PROJECT
    audioEnabled: true,
    isPlaying: false,
    isRecording: false,
    transportMode: 'LOOP', // 'LOOP' | 'CHAIN' | 'SONG'
    quantizeEnabled: true, // Q ON (nearest 16th) / Q OFF (preserved microtiming)
    bpm: 120,
    currentStep: 0,
    activeTrack: 0, // 0..6 (TRK 1..7)
    currentScene: 0, // 0..63 (SCN 01..64)
    queuedScene: null, // null | 0..63 (next-bar queued scene while playing in LOOP)
    selectedSlot: 0, // 0..18 (Slot 01..19)

    // Metronome & optional 1-bar count-in (utility signal only, excluded from WAV export)
    metronome: {
      mode: 'OFF', // 'OFF' | 'REC' | 'ON'
      countIn: false, // false = OFF, true = 1 BAR
      countInActive: false,
      countInBeat: 0 // 0..3 while countInActive
    },

    // 19 Soundbank slots — starts genuinely empty at 00/19 (no factory samples)
    soundbank: createEmptySoundbank(),

    // 7 Tracks — all unassigned on fresh load, defaults: ONE_SHOT / TAPE / POLY
    tracks: createInitialTracks(),

    // Sampler PR02 UI & capture state
    samplerUI: {
      overlayMode: null, // null | 'acquire' | 'record' | 'assign' | 'clear' | 'decoding'
      targetSlot: 0,
      isDecoding: false,
      decodingFileName: '',
      pendingImportSlot: null,
      previewSlot: null,
      recordStatus: 'idle', // 'idle' | 'requesting' | 'recording' | 'stopping'
      recordElapsedMs: 0,
      feedbackText: 'TAP EMPTY SLOT TO RECORD OR IMPORT · SELECT LOADED TO PREVIEW OR ASSIGN',
      feedbackTone: 'neutral' // 'neutral' | 'success' | 'warn' | 'error'
    },

    // Sequencer PR05 UI state
    sequencerUI: {
      selectedStep: 0,
      selectedEventId: null,
      detailOpen: false,
      copyOverlayOpen: false,
      copyDestScene: 1,
      feedbackText: 'TAP STEP TO TOGGLE · MULTI-EVENT OR DETAIL TO EDIT · REC OVERDUBS'
    },

    scenes: createInitialScenes(),
    sceneNames: createInitialSceneNames(),

    // Fixed-length multi-scene CHAIN & Reference-based Song Arrangement
    chain: createInitialChainState(),
    song: createInitialSongState(),
    sceneUndo: createSceneUndoStack(),

    // Mode 04 SONG / SCENE UI state
    songUI: {
      subTab: 'SCENES', // 'SCENES' | 'CHAIN' | 'SONG'
      sceneBankPage: 0, // 0..7 (8 scenes per bank page)
      selectedScene: 0, // 0..63 (library scene selected for inspection/editing)
      pendingOp: null,  // null | 'copy' | 'move' | 'swap' | 'clear' | 'clearSong' | 'chainAuth'
      targetScene: 1,
      songPage: 0,
      feedbackText: 'SCENE LIBRARY (64 SLOTS) · CHAIN RECORD · REFERENCE SONG ARRANGEMENT',
      feedbackTone: 'neutral'
    },

    // Mode 06 PROJECT persistence metadata & UI state
    project: {
      id: null,
      name: 'Untitled Project',
      createdAt: now,
      updatedAt: now,
      lastSavedAt: null,
      dirty: false
    },
    projectUI: {
      savedProjects: [],
      listPage: 0,
      pendingAction: null, // null | { type: 'new' | 'load' | 'delete' | 'import', projectId?, projectName?, file? }
      isBusy: false,
      busyLabel: '',
      exportProgress: 0,
      storageHealth: {
        supported: true,
        persisted: false,
        usageBytes: null,
        quotaBytes: null,
        evictionNotice: 'Safari/browser may evict local storage · export .mmt files for backup.'
      },
      feedbackText: 'SAVE LOCALLY, EXPORT PORTABLE .MMT, OR RENDER FULL SONG WAV',
      feedbackTone: 'neutral'
    },

    // ChordMatiK PR04 state
    chordmatik: {
      rootIndex: 0, // 0..11 (C..B)
      scaleMode: 'MAJOR', // 'MAJOR' | 'NATURAL_MINOR' | 'HARMONIC_MINOR'
      octave: 4,
      subMode: 'CHORD', // 'CHORD' | 'NOTE' | 'DRUM'
      strumMs: STRUM_DEFAULT_MS, // 20..150 ms
      modifiers: {
        '7TH': false,
        'SUS4': false,
        '9TH': false,
        'STRUM': false
      },
      lastVoicingName: 'C MAJ'
    },

    // Persistent Analog X/Y Joystick & PR06 Per-Track Mutator state
    joystick: {
      x: 0, // -1 to +1 (effective displayed X for active track)
      y: 0, // -1 to +1 (effective displayed Y for active track)
      isDragging: false,
      springReturn: true,
      springReturning: false,
      liveOverrideTrack: null, // null | 0..6 when dragging or spring-returning
      xTarget: 'FILTER',
      yTarget: 'DRIVE / BITCRUSH',
      trackLiveXY: Array.from({ length: TRACK_COUNT }, () => ({ x: 0, y: 0 }))
    },

    visualPulse: 0,
    chordCalloutTimer: null
  };
}

export const state = createInitialState();

export function markProjectDirty(appState = state) {
  if (appState?.project) {
    appState.project.dirty = true;
    appState.project.updatedAt = Date.now();
  }
}

export function getLoadedCount(appState = state) {
  return getSoundbankLoadedCount(appState.soundbank);
}

export function hasTrackAutomation(sceneIdx, trackIdx, appState = state) {
  return trackHasAutomation(appState.scenes[sceneIdx]?.[trackIdx]);
}

export function countTrackAutoSteps(sceneIdx, trackIdx, appState = state) {
  return countTrackAutoCoveredSteps(appState.scenes[sceneIdx]?.[trackIdx]);
}
