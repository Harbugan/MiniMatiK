/**
 * MiniMatik — Portable Versioned .mmt Project Container, Validation & Transactional Restore
 *
 * Pure, DOM-free module defining the `.mmt` ZIP-compatible portable project format:
 * - `manifest.json`: format ID, schema version, project metadata, asset manifest
 * - `project.json`: 7 tracks, 19 slot descriptors, 64 scenes x 7 tracks x 16 steps
 *   (multi-event notes, microtiming, extended durations, continuous X/Y automation),
 *   scene names, fixed CHAIN sequence, reference-based Song Arrangement, BPM,
 *   ChordMatiK settings, Mutator settings, and Metronome settings.
 * - `samples/slot-01.<ext>` .. `samples/slot-19.<ext>`: original user audio assets
 *   (exact rawBytes when available, or lossless 16-bit PCM WAV fallback). Zero factory audio.
 *
 * Safety guarantees:
 * - Strict schema & asset validation before touching live session state.
 * - Transactional restore: all sample assets decode into a staging bank first;
 *   if ANY asset or field fails validation, the current live session stays 100% intact.
 * - Deterministic schema migration path (`migrateProjectSchema`).
 */
import { buildZipArchive, parseZipArchive } from './zip-codec.js';
import { encodeAudioBufferToWav16 } from './wav-codec.js';
import {
  SLOT_COUNT,
  TRACK_COUNT,
  SLOT_COLORS,
  createEmptySlot,
  createEmptySoundbank,
  createInitialTracks,
  formatSlotNumber,
  sanitizeSampleName
} from './soundbank-state.js';
import {
  SCENE_COUNT,
  STEP_COUNT,
  createEmptyScene,
  createInitialScenes,
  migrateScene,
  cloneScene
} from './sequencer-model.js';
import { clampAxis } from './mutate-automation.js';
import {
  MAX_CHAIN_LENGTH,
  MAX_SONG_BLOCKS,
  createInitialSceneNames,
  createInitialChainState,
  createInitialSongState,
  generateSongBlockId,
  normalizeSceneIndex
} from './scene-song-model.js';
import { STRUM_DEFAULT_MS, STRUM_MIN_MS, STRUM_MAX_MS, normalizeRootIndex } from './chordmatik-theory.js';

export const MMT_FORMAT_ID = 'minimatik-project';
export const MMT_SCHEMA_VERSION = 1;
export const MMT_MAX_SUPPORTED_VERSION = 1;
export const MMT_APP_VERSION = '1.0.0';

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder('utf-8', { fatal: false });

const VALID_PLAYBACK_MODES = new Set(['ONE_SHOT', 'GATE']);
const VALID_VOICE_MODES = new Set(['POLY', 'MONO']);
const VALID_SCALE_MODES = new Set(['MAJOR', 'NATURAL_MINOR', 'HARMONIC_MINOR']);
const VALID_SUB_MODES = new Set(['CHORD', 'NOTE', 'DRUM']);
const VALID_METRONOME_MODES = new Set(['OFF', 'REC', 'ON']);
const VALID_TRANSPORT_MODES = new Set(['LOOP', 'CHAIN', 'SONG']);

export class ProjectFormatError extends Error {
  constructor(code, message, details = null) {
    super(message);
    this.name = 'ProjectFormatError';
    this.code = code;
    this.details = details;
  }
}

export function sanitizeProjectName(rawName, fallback = 'Untitled Project') {
  if (typeof rawName !== 'string') return fallback;
  const cleaned = rawName
    .replace(/[\u0000-\u001F\u007F]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return fallback;
  return cleaned.slice(0, 48);
}

export function buildSafeFileStem(name, fallback = 'minimatik-project') {
  const stem = sanitizeProjectName(name, fallback)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
  return stem || fallback;
}

function inferSampleExtension(slot) {
  if (slot.fileName && typeof slot.fileName === 'string') {
    const m = slot.fileName.match(/\.([a-zA-Z0-9]{1,6})$/);
    if (m) return m[1].toLowerCase();
  }
  const mime = (slot.mimeType || '').toLowerCase();
  if (mime.includes('wav')) return 'wav';
  if (mime.includes('mpeg') || mime.includes('mp3')) return 'mp3';
  if (mime.includes('mp4') || mime.includes('m4a') || mime.includes('aac')) return 'm4a';
  if (mime.includes('ogg')) return 'ogg';
  if (mime.includes('webm')) return 'webm';
  if (mime.includes('flac')) return 'flac';
  if (mime.includes('aiff') || mime.includes('aif')) return 'aiff';
  return 'wav';
}

function isSerializedStepEmpty(st) {
  const hasEvents = Array.isArray(st.events) && st.events.length > 0;
  const hasAuto = (Array.isArray(st.autoPoints) && st.autoPoints.length > 0)
    || (st.autoX !== null && st.autoX !== undefined)
    || (st.autoY !== null && st.autoY !== undefined);
  return !hasEvents && !hasAuto;
}

function serializeSceneForJson(scene) {
  const cloned = cloneScene(scene);
  let hasAnyData = false;
  const compact = cloned.map((trackSteps) =>
    trackSteps.map((st) => {
      if (isSerializedStepEmpty(st)) {
        return null;
      }
      hasAnyData = true;
      return {
        active: Boolean(st.events && st.events.length > 0),
        midiNotes: st.events && st.events.length > 0 ? [...st.events[0].midiNotes] : null,
        events: (st.events || []).map((ev) => ({
          id: ev.id,
          midiNotes: [...ev.midiNotes],
          onsetStep: ev.onsetStep,
          durationSteps: ev.durationSteps,
          isChordGroup: Boolean(ev.isChordGroup),
          strumEnabled: Boolean(ev.strumEnabled),
          strumMs: ev.strumMs
        })),
        autoPoints: (st.autoPoints || []).map((p) => ({
          pos: p.pos,
          x: p.x,
          y: p.y
        })),
        autoX: st.autoX ?? null,
        autoY: st.autoY ?? null
      };
    })
  );
  return hasAnyData ? compact : null;
}

/**
 * Produces a portable JSON-serializable snapshot of `appState` plus binary asset entries.
 * Never embeds factory audio; only includes user-supplied loaded slots.
 */
export function serializeProject(appState) {
  const now = Date.now();
  const projectName = sanitizeProjectName(appState.project?.name, 'Untitled Project');
  const projectId = appState.project?.id || `proj_${now}`;
  const createdAt = Number.isFinite(appState.project?.createdAt) ? appState.project.createdAt : now;

  const assets = [];
  const soundbankMeta = [];

  for (let i = 0; i < SLOT_COUNT; i++) {
    const slot = appState.soundbank?.[i];
    if (slot && slot.loaded && slot.buffer) {
      let assetBytes = null;
      let ext = inferSampleExtension(slot);
      let mimeType = slot.mimeType || 'audio/wav';

      if (slot.rawBytes instanceof Uint8Array && slot.rawBytes.byteLength > 0) {
        assetBytes = slot.rawBytes;
      } else if (typeof slot.buffer.getChannelData === 'function') {
        assetBytes = encodeAudioBufferToWav16(slot.buffer);
        ext = 'wav';
        mimeType = 'audio/wav';
      } else {
        throw new ProjectFormatError(
          'UNEXPORTABLE_SAMPLE',
          `Slot ${formatSlotNumber(i)} ("${slot.name || 'Sample'}") has no raw audio data or readable PCM buffer.`
        );
      }

      const assetPath = `samples/slot-${formatSlotNumber(i)}.${ext}`;
      assets.push({ name: assetPath, data: assetBytes });
      soundbankMeta.push({
        id: i + 1,
        loaded: true,
        name: sanitizeSampleName(slot.name, `Sample ${formatSlotNumber(i)}`),
        duration: Number.isFinite(slot.duration) ? slot.duration : (slot.buffer.duration || 0),
        sampleRate: slot.sampleRate || slot.buffer.sampleRate || 44100,
        channels: slot.channels || slot.buffer.numberOfChannels || 1,
        sourceType: slot.sourceType === 'record' ? 'record' : 'import',
        mimeType,
        fileName: slot.fileName || `slot-${formatSlotNumber(i)}.${ext}`,
        fileSize: assetBytes.byteLength,
        createdAt: slot.createdAt || now,
        color: slot.color || SLOT_COLORS[i % SLOT_COLORS.length],
        assetPath
      });
    } else {
      soundbankMeta.push({
        id: i + 1,
        loaded: false,
        name: null,
        duration: 0,
        sampleRate: 0,
        channels: 0,
        sourceType: null,
        mimeType: null,
        fileName: null,
        fileSize: 0,
        createdAt: null,
        color: SLOT_COLORS[i % SLOT_COLORS.length],
        assetPath: null
      });
    }
  }

  const tracks = Array.from({ length: TRACK_COUNT }, (_, i) => {
    const t = appState.tracks?.[i] || {};
    return {
      id: i + 1,
      muted: Boolean(t.muted),
      assignedSlot: Number.isInteger(t.assignedSlot) && t.assignedSlot >= 0 && t.assignedSlot < SLOT_COUNT
        ? t.assignedSlot
        : null,
      playbackMode: VALID_PLAYBACK_MODES.has(t.playbackMode) ? t.playbackMode : 'ONE_SHOT',
      voiceMode: VALID_VOICE_MODES.has(t.voiceMode) ? t.voiceMode : 'POLY',
      pitchMode: 'TAPE'
    };
  });

  const scenes = Array.from({ length: SCENE_COUNT }, (_, idx) => {
    const sc = appState.scenes?.[idx] || createEmptyScene();
    return serializeSceneForJson(sc);
  });

  const sceneNames = Array.from({ length: SCENE_COUNT }, (_, idx) =>
    typeof appState.sceneNames?.[idx] === 'string' ? appState.sceneNames[idx].slice(0, 24) : ''
  );

  const chainScenes = Array.isArray(appState.chain?.scenes) && appState.chain.scenes.length > 0
    ? appState.chain.scenes.slice(0, MAX_CHAIN_LENGTH).map(normalizeSceneIndex)
    : [0, 1, 2, 3];

  const songBlocks = Array.isArray(appState.song?.blocks)
    ? appState.song.blocks.slice(0, MAX_SONG_BLOCKS).map((b) => ({
        id: typeof b?.id === 'string' && b.id ? b.id : generateSongBlockId(),
        sceneIndex: normalizeSceneIndex(b?.sceneIndex)
      }))
    : [];

  const projectData = {
    format: MMT_FORMAT_ID,
    schemaVersion: MMT_SCHEMA_VERSION,
    meta: {
      id: projectId,
      name: projectName,
      createdAt,
      updatedAt: now
    },
    settings: {
      bpm: Math.max(60, Math.min(200, Math.round(Number(appState.bpm) || 120))),
      quantizeEnabled: Boolean(appState.quantizeEnabled ?? true),
      activeTrack: Math.max(0, Math.min(TRACK_COUNT - 1, Math.floor(Number(appState.activeTrack) || 0))),
      currentScene: normalizeSceneIndex(appState.currentScene),
      transportMode: VALID_TRANSPORT_MODES.has(appState.transportMode) ? appState.transportMode : 'LOOP',
      metronome: {
        mode: VALID_METRONOME_MODES.has(appState.metronome?.mode) ? appState.metronome.mode : 'OFF',
        countIn: Boolean(appState.metronome?.countIn)
      },
      chordmatik: {
        rootIndex: normalizeRootIndex(appState.chordmatik?.rootIndex || 0),
        scaleMode: VALID_SCALE_MODES.has(appState.chordmatik?.scaleMode) ? appState.chordmatik.scaleMode : 'MAJOR',
        octave: Math.max(2, Math.min(6, Math.round(Number(appState.chordmatik?.octave) || 4))),
        subMode: VALID_SUB_MODES.has(appState.chordmatik?.subMode) ? appState.chordmatik.subMode : 'CHORD',
        strumMs: Math.max(STRUM_MIN_MS, Math.min(STRUM_MAX_MS, Math.round(Number(appState.chordmatik?.strumMs) || STRUM_DEFAULT_MS))),
        modifiers: {
          '7TH': Boolean(appState.chordmatik?.modifiers?.['7TH']),
          'SUS4': Boolean(appState.chordmatik?.modifiers?.['SUS4']),
          '9TH': Boolean(appState.chordmatik?.modifiers?.['9TH']),
          'STRUM': Boolean(appState.chordmatik?.modifiers?.['STRUM'])
        }
      },
      joystick: {
        springReturn: Boolean(appState.joystick?.springReturn ?? true),
        trackLiveXY: Array.from({ length: TRACK_COUNT }, (_, i) => ({
          x: clampAxis(appState.joystick?.trackLiveXY?.[i]?.x || 0),
          y: clampAxis(appState.joystick?.trackLiveXY?.[i]?.y || 0)
        }))
      }
    },
    tracks,
    soundbank: soundbankMeta,
    scenes,
    sceneNames,
    chain: {
      scenes: chainScenes,
      overdubAuthorized: false
    },
    song: {
      blocks: songBlocks,
      loopSong: Boolean(appState.song?.loopSong ?? true)
    }
  };

  const manifest = {
    format: MMT_FORMAT_ID,
    schemaVersion: MMT_SCHEMA_VERSION,
    appVersion: MMT_APP_VERSION,
    projectId,
    projectName,
    createdAt,
    updatedAt: now,
    bpm: projectData.settings.bpm,
    loadedSampleCount: assets.length,
    songBlockCount: songBlocks.length,
    assets: assets.map((a) => ({ path: a.name, byteLength: a.data.byteLength }))
  };

  return { manifest, projectData, assets };
}

/**
 * Exports `appState` to a complete ZIP-compatible `.mmt` Uint8Array.
 */
export function exportProjectToMmtBytes(appState) {
  const { manifest, projectData, assets } = serializeProject(appState);
  const entries = [
    { name: 'manifest.json', data: textEncoder.encode(JSON.stringify(manifest, null, 2)) },
    { name: 'project.json', data: textEncoder.encode(JSON.stringify(projectData)) },
    ...assets
  ];
  return {
    bytes: buildZipArchive(entries),
    manifest,
    projectData
  };
}

/**
 * Migrates older schema versions (e.g. legacy v0 drafts without song/chain/metronome
 * or legacy step-level `{ active, midiNotes, autoX, autoY }`) forward to `MMT_SCHEMA_VERSION`.
 * Rejects unsupported future versions cleanly.
 */
export function migrateProjectSchema(rawProject) {
  if (!rawProject || typeof rawProject !== 'object' || Array.isArray(rawProject)) {
    throw new ProjectFormatError('INVALID_PROJECT_JSON', 'project.json must contain a valid JSON object.');
  }

  const rawVersion = rawProject.schemaVersion === undefined ? 0 : Number(rawProject.schemaVersion);
  if (!Number.isInteger(rawVersion) || rawVersion < 0) {
    throw new ProjectFormatError('INVALID_SCHEMA_VERSION', 'Project schemaVersion is missing or invalid.');
  }
  if (rawVersion > MMT_MAX_SUPPORTED_VERSION) {
    throw new ProjectFormatError(
      'UNSUPPORTED_SCHEMA_VERSION',
      `Project requires MiniMatik schema v${rawVersion}, but this version supports up to v${MMT_MAX_SUPPORTED_VERSION}.`
    );
  }

  // Normalize v0 -> v1 forward cleanly
  const migrated = {
    format: rawProject.format || MMT_FORMAT_ID,
    schemaVersion: MMT_SCHEMA_VERSION,
    meta: {
      id: typeof rawProject.meta?.id === 'string' && rawProject.meta.id ? rawProject.meta.id : `proj_${Date.now()}`,
      name: sanitizeProjectName(rawProject.meta?.name || rawProject.name, 'Imported Project'),
      createdAt: Number.isFinite(rawProject.meta?.createdAt) ? rawProject.meta.createdAt : Date.now(),
      updatedAt: Number.isFinite(rawProject.meta?.updatedAt) ? rawProject.meta.updatedAt : Date.now()
    },
    settings: {
      bpm: Math.max(60, Math.min(200, Math.round(Number(rawProject.settings?.bpm ?? rawProject.bpm) || 120))),
      quantizeEnabled: Boolean(rawProject.settings?.quantizeEnabled ?? rawProject.quantizeEnabled ?? true),
      activeTrack: Math.max(0, Math.min(TRACK_COUNT - 1, Math.floor(Number(rawProject.settings?.activeTrack) || 0))),
      currentScene: normalizeSceneIndex(rawProject.settings?.currentScene ?? rawProject.currentScene ?? 0),
      transportMode: VALID_TRANSPORT_MODES.has(rawProject.settings?.transportMode) ? rawProject.settings.transportMode : 'LOOP',
      metronome: {
        mode: VALID_METRONOME_MODES.has(rawProject.settings?.metronome?.mode) ? rawProject.settings.metronome.mode : 'OFF',
        countIn: Boolean(rawProject.settings?.metronome?.countIn)
      },
      chordmatik: {
        rootIndex: normalizeRootIndex(rawProject.settings?.chordmatik?.rootIndex ?? 0),
        scaleMode: VALID_SCALE_MODES.has(rawProject.settings?.chordmatik?.scaleMode) ? rawProject.settings.chordmatik.scaleMode : 'MAJOR',
        octave: Math.max(2, Math.min(6, Math.round(Number(rawProject.settings?.chordmatik?.octave) || 4))),
        subMode: VALID_SUB_MODES.has(rawProject.settings?.chordmatik?.subMode) ? rawProject.settings.chordmatik.subMode : 'CHORD',
        strumMs: Math.max(STRUM_MIN_MS, Math.min(STRUM_MAX_MS, Math.round(Number(rawProject.settings?.chordmatik?.strumMs) || STRUM_DEFAULT_MS))),
        modifiers: {
          '7TH': Boolean(rawProject.settings?.chordmatik?.modifiers?.['7TH']),
          'SUS4': Boolean(rawProject.settings?.chordmatik?.modifiers?.['SUS4']),
          '9TH': Boolean(rawProject.settings?.chordmatik?.modifiers?.['9TH']),
          'STRUM': Boolean(rawProject.settings?.chordmatik?.modifiers?.['STRUM'])
        }
      },
      joystick: {
        springReturn: Boolean(rawProject.settings?.joystick?.springReturn ?? true),
        trackLiveXY: Array.from({ length: TRACK_COUNT }, (_, i) => ({
          x: clampAxis(rawProject.settings?.joystick?.trackLiveXY?.[i]?.x || 0),
          y: clampAxis(rawProject.settings?.joystick?.trackLiveXY?.[i]?.y || 0)
        }))
      }
    },
    tracks: rawProject.tracks,
    soundbank: rawProject.soundbank,
    scenes: rawProject.scenes,
    sceneNames: Array.isArray(rawProject.sceneNames)
      ? Array.from({ length: SCENE_COUNT }, (_, i) =>
          typeof rawProject.sceneNames[i] === 'string' ? rawProject.sceneNames[i].slice(0, 24) : ''
        )
      : createInitialSceneNames(),
    chain: {
      scenes: Array.isArray(rawProject.chain?.scenes) && rawProject.chain.scenes.length > 0
        ? rawProject.chain.scenes.slice(0, MAX_CHAIN_LENGTH).map(normalizeSceneIndex)
        : [0, 1, 2, 3],
      overdubAuthorized: false
    },
    song: {
      blocks: Array.isArray(rawProject.song?.blocks)
        ? rawProject.song.blocks.slice(0, MAX_SONG_BLOCKS).map((b) => ({
            id: typeof b?.id === 'string' && b.id ? b.id : generateSongBlockId(),
            sceneIndex: normalizeSceneIndex(b?.sceneIndex)
          }))
        : [],
      loopSong: Boolean(rawProject.song?.loopSong ?? true)
    }
  };

  return migrated;
}

/**
 * Validates manifest, migrated project schema, and presence of every referenced sample asset.
 */
export function validateProjectPackage(manifest, rawProject, filesMap) {
  const errors = [];

  if (!manifest || typeof manifest !== 'object') {
    errors.push('Missing or invalid manifest.json.');
  } else {
    if (manifest.format !== MMT_FORMAT_ID) {
      errors.push(`Unexpected archive format "${manifest.format}".`);
    }
    if (!Number.isInteger(manifest.schemaVersion) || manifest.schemaVersion > MMT_MAX_SUPPORTED_VERSION) {
      errors.push(`Unsupported manifest schemaVersion: ${manifest.schemaVersion}.`);
    }
  }

  let projectData;
  try {
    projectData = migrateProjectSchema(rawProject);
  } catch (err) {
    return {
      valid: false,
      errors: [err.message || 'Schema validation failed.'],
      manifest,
      projectData: null
    };
  }

  if (projectData.format !== MMT_FORMAT_ID) {
    errors.push(`Invalid project format identifier: "${projectData.format}".`);
  }

  // Validate soundbank array (must be 19 slots)
  if (!Array.isArray(projectData.soundbank) || projectData.soundbank.length !== SLOT_COUNT) {
    errors.push(`Soundbank must contain exactly ${SLOT_COUNT} slots.`);
  } else {
    for (let i = 0; i < SLOT_COUNT; i++) {
      const slot = projectData.soundbank[i];
      if (!slot || typeof slot !== 'object') {
        errors.push(`Soundbank slot ${formatSlotNumber(i)} descriptor is invalid.`);
        continue;
      }
      if (slot.loaded) {
        if (typeof slot.assetPath !== 'string' || !slot.assetPath.startsWith('samples/')) {
          errors.push(`Loaded slot ${formatSlotNumber(i)} is missing a valid samples/ assetPath.`);
        } else {
          const assetBytes = filesMap.get(slot.assetPath);
          if (!(assetBytes instanceof Uint8Array) || assetBytes.byteLength === 0) {
            errors.push(`Missing or empty audio asset "${slot.assetPath}" for slot ${formatSlotNumber(i)}.`);
          }
        }
      }
    }
  }

  // Validate tracks array (must be 7 tracks)
  if (!Array.isArray(projectData.tracks) || projectData.tracks.length !== TRACK_COUNT) {
    errors.push(`Tracks array must contain exactly ${TRACK_COUNT} tracks.`);
  } else {
    for (let t = 0; t < TRACK_COUNT; t++) {
      const trk = projectData.tracks[t];
      if (!trk || typeof trk !== 'object') {
        errors.push(`Track ${t + 1} descriptor is invalid.`);
        continue;
      }
      if (trk.assignedSlot !== null && (!Number.isInteger(trk.assignedSlot) || trk.assignedSlot < 0 || trk.assignedSlot >= SLOT_COUNT)) {
        errors.push(`Track ${t + 1} has out-of-range assignedSlot: ${trk.assignedSlot}.`);
      }
    }
  }

  // Validate scenes array (must be 64 entries; null = empty scene, or 7 tracks x 16 steps where null = empty step)
  if (!Array.isArray(projectData.scenes) || projectData.scenes.length !== SCENE_COUNT) {
    errors.push(`Scenes array must contain exactly ${SCENE_COUNT} scenes.`);
  } else {
    for (let sc = 0; sc < SCENE_COUNT; sc++) {
      const scene = projectData.scenes[sc];
      if (scene === null) continue;
      if (!Array.isArray(scene) || scene.length !== TRACK_COUNT) {
        errors.push(`Scene ${sc + 1} must contain exactly ${TRACK_COUNT} tracks.`);
        break;
      }
      let badSteps = false;
      for (let t = 0; t < TRACK_COUNT; t++) {
        if (scene[t] === null) continue;
        if (!Array.isArray(scene[t]) || scene[t].length !== STEP_COUNT) {
          errors.push(`Scene ${sc + 1} track ${t + 1} must contain exactly ${STEP_COUNT} steps.`);
          badSteps = true;
          break;
        }
      }
      if (badSteps) break;
    }
  }

  if (errors.length > 0) {
    return { valid: false, errors, manifest, projectData: null };
  }

  // Hydrate & migrate every scene in the staged object cleanly
  projectData.scenes = projectData.scenes.map((sc) => {
    if (sc === null) return createEmptyScene();
    const hydrated = sc.map((trackSteps) => {
      if (!Array.isArray(trackSteps)) return createEmptyScene()[0];
      return trackSteps.map((rawStep, sIdx) => (rawStep === null ? createEmptyScene()[0][sIdx] : rawStep));
    });
    return migrateScene(cloneScene(hydrated));
  });

  // Normalize tracks & clear any dangling assignment to an unloaded slot
  projectData.tracks = projectData.tracks.map((trk, i) => {
    let assigned = trk.assignedSlot;
    if (assigned !== null && !projectData.soundbank[assigned]?.loaded) {
      assigned = null;
    }
    return {
      id: i + 1,
      muted: Boolean(trk.muted),
      assignedSlot: assigned,
      playbackMode: VALID_PLAYBACK_MODES.has(trk.playbackMode) ? trk.playbackMode : 'ONE_SHOT',
      voiceMode: VALID_VOICE_MODES.has(trk.voiceMode) ? trk.voiceMode : 'POLY',
      pitchMode: 'TAPE'
    };
  });

  return { valid: true, errors: [], manifest, projectData };
}

/**
 * Parses, validates, and decodes a `.mmt` archive into an isolated STAGING object.
 * NEVER touches live `appState` — guarantees transactional safety on invalid/corrupted imports.
 *
 * `decodeAudioBytes(uint8Array, slotMeta)` must resolve to a decoded AudioBuffer (or compatible mock).
 */
export async function parseAndStageMmtArchive(mmtBytes, { decodeAudioBytes } = {}) {
  if (typeof decodeAudioBytes !== 'function') {
    throw new ProjectFormatError('MISSING_DECODER', 'Audio decoder callback is required to import .mmt archives.');
  }

  let filesMap;
  try {
    filesMap = await parseZipArchive(mmtBytes);
  } catch (err) {
    throw new ProjectFormatError(
      err.code || 'INVALID_ARCHIVE',
      err.message || 'Could not read .mmt archive.'
    );
  }

  const manifestBytes = filesMap.get('manifest.json');
  const projectBytes = filesMap.get('project.json');
  if (!manifestBytes) {
    throw new ProjectFormatError('MISSING_MANIFEST', 'Invalid .mmt project: missing manifest.json.');
  }
  if (!projectBytes) {
    throw new ProjectFormatError('MISSING_PROJECT_JSON', 'Invalid .mmt project: missing project.json.');
  }

  let manifest;
  let rawProject;
  try {
    manifest = JSON.parse(textDecoder.decode(manifestBytes));
  } catch (_) {
    throw new ProjectFormatError('CORRUPT_MANIFEST', 'manifest.json is corrupted and cannot be parsed.');
  }
  try {
    rawProject = JSON.parse(textDecoder.decode(projectBytes));
  } catch (_) {
    throw new ProjectFormatError('CORRUPT_PROJECT_JSON', 'project.json is corrupted and cannot be parsed.');
  }

  const validation = validateProjectPackage(manifest, rawProject, filesMap);
  if (!validation.valid) {
    throw new ProjectFormatError(
      'VALIDATION_FAILED',
      `Project validation failed: ${validation.errors[0]}`,
      validation.errors
    );
  }

  const { projectData } = validation;
  const stagedSoundbank = createEmptySoundbank();

  // Decode ALL sample assets into staging before mutating live session
  for (let i = 0; i < SLOT_COUNT; i++) {
    const meta = projectData.soundbank[i];
    if (!meta.loaded) continue;

    const rawBytes = filesMap.get(meta.assetPath);
    let audioBuffer;
    try {
      audioBuffer = await decodeAudioBytes(rawBytes, meta);
    } catch (err) {
      throw new ProjectFormatError(
        'SAMPLE_DECODE_FAILED',
        `Failed to decode audio for Slot ${formatSlotNumber(i)} ("${meta.name || meta.assetPath}"): ${err?.message || 'decode error'}`
      );
    }

    if (!audioBuffer || !audioBuffer.length || !audioBuffer.duration || audioBuffer.numberOfChannels <= 0) {
      throw new ProjectFormatError(
        'INVALID_SAMPLE_BUFFER',
        `Decoded audio for Slot ${formatSlotNumber(i)} has no playable frames.`
      );
    }

    const slot = createEmptySlot(i);
    slot.loaded = true;
    slot.name = sanitizeSampleName(meta.name, `Sample ${formatSlotNumber(i)}`);
    slot.buffer = audioBuffer;
    slot.rawBytes = rawBytes.slice();
    slot.duration = Number.isFinite(audioBuffer.duration) ? audioBuffer.duration : meta.duration;
    slot.sampleRate = audioBuffer.sampleRate || meta.sampleRate || 44100;
    slot.channels = audioBuffer.numberOfChannels || meta.channels || 1;
    slot.sourceType = meta.sourceType === 'record' ? 'record' : 'import';
    slot.mimeType = meta.mimeType || 'audio/wav';
    slot.fileName = meta.fileName || null;
    slot.fileSize = rawBytes.byteLength;
    slot.createdAt = meta.createdAt || Date.now();
    slot.color = meta.color || SLOT_COLORS[i % SLOT_COLORS.length];
    stagedSoundbank[i] = slot;
  }

  return {
    manifest,
    projectData,
    soundbank: stagedSoundbank
  };
}

/**
 * Atomically replaces live `appState` from a validated, fully decoded `staged` object.
 */
export function applyStagedProjectToState(appState, staged, { localStorageId = null } = {}) {
  const { projectData, soundbank } = staged;
  const s = projectData.settings;

  // Replace 19 soundbank slots atomically
  for (let i = 0; i < SLOT_COUNT; i++) {
    appState.soundbank[i] = soundbank[i];
  }

  // Replace 7 tracks atomically
  for (let t = 0; t < TRACK_COUNT; t++) {
    appState.tracks[t] = { ...projectData.tracks[t] };
  }

  // Replace 64 scenes & names atomically
  appState.scenes = projectData.scenes.map((sc) => cloneScene(sc));
  appState.sceneNames = [...projectData.sceneNames];

  // Settings
  appState.bpm = s.bpm;
  appState.quantizeEnabled = s.quantizeEnabled;
  appState.activeTrack = s.activeTrack;
  appState.currentScene = s.currentScene;
  appState.queuedScene = null;
  appState.currentStep = 0;
  appState.selectedSlot = 0;
  appState.transportMode = s.transportMode;

  if (appState.metronome) {
    appState.metronome.mode = s.metronome.mode;
    appState.metronome.countIn = s.metronome.countIn;
    appState.metronome.countInActive = false;
    appState.metronome.countInBeat = 0;
  }

  if (appState.chordmatik) {
    appState.chordmatik.rootIndex = s.chordmatik.rootIndex;
    appState.chordmatik.scaleMode = s.chordmatik.scaleMode;
    appState.chordmatik.octave = s.chordmatik.octave;
    appState.chordmatik.subMode = s.chordmatik.subMode;
    appState.chordmatik.strumMs = s.chordmatik.strumMs;
    appState.chordmatik.modifiers = { ...s.chordmatik.modifiers };
  }

  if (appState.joystick) {
    appState.joystick.springReturn = s.joystick.springReturn;
    appState.joystick.isDragging = false;
    appState.joystick.springReturning = false;
    appState.joystick.liveOverrideTrack = null;
    appState.joystick.trackLiveXY = s.joystick.trackLiveXY.map((xy) => ({ x: xy.x, y: xy.y }));
    const activeXY = appState.joystick.trackLiveXY[appState.activeTrack] || { x: 0, y: 0 };
    appState.joystick.x = s.joystick.springReturn ? 0 : activeXY.x;
    appState.joystick.y = s.joystick.springReturn ? 0 : activeXY.y;
  }

  if (appState.chain) {
    appState.chain.scenes = [...projectData.chain.scenes];
    appState.chain.overdubAuthorized = false;
    appState.chain.playingChainIndex = 0;
  }

  if (appState.song) {
    appState.song.blocks = projectData.song.blocks.map((b) => ({ id: b.id, sceneIndex: b.sceneIndex }));
    appState.song.loopSong = projectData.song.loopSong;
    appState.song.selectedBlockIndex = 0;
    appState.song.playingBlockIndex = 0;
  }

  // Clear bounded undo history on full project replacement
  if (appState.sceneUndo && Array.isArray(appState.sceneUndo.entries)) {
    appState.sceneUndo.entries.length = 0;
  }

  if (appState.project) {
    appState.project.id = localStorageId || projectData.meta.id;
    appState.project.name = projectData.meta.name;
    appState.project.createdAt = projectData.meta.createdAt;
    appState.project.updatedAt = projectData.meta.updatedAt;
    appState.project.lastSavedAt = localStorageId ? projectData.meta.updatedAt : null;
    appState.project.dirty = false;
  }

  return appState;
}

/**
 * Resets live `appState` to a genuinely empty New Project (00/19 empty slots,
 * 7 unassigned tracks, 64 empty scenes, empty song arrangement, default settings).
 */
export function resetStateToNewProject(appState, { name = 'Untitled Project' } = {}) {
  const now = Date.now();
  const emptyBank = createEmptySoundbank();
  const freshTracks = createInitialTracks();

  for (let i = 0; i < SLOT_COUNT; i++) {
    appState.soundbank[i] = emptyBank[i];
  }
  for (let t = 0; t < TRACK_COUNT; t++) {
    appState.tracks[t] = freshTracks[t];
  }

  appState.scenes = createInitialScenes();
  appState.sceneNames = createInitialSceneNames();
  appState.bpm = 120;
  appState.quantizeEnabled = true;
  appState.activeTrack = 0;
  appState.currentScene = 0;
  appState.queuedScene = null;
  appState.currentStep = 0;
  appState.selectedSlot = 0;
  appState.transportMode = 'LOOP';

  if (appState.metronome) {
    appState.metronome.mode = 'OFF';
    appState.metronome.countIn = false;
    appState.metronome.countInActive = false;
    appState.metronome.countInBeat = 0;
  }

  if (appState.chordmatik) {
    appState.chordmatik.rootIndex = 0;
    appState.chordmatik.scaleMode = 'MAJOR';
    appState.chordmatik.octave = 4;
    appState.chordmatik.subMode = 'CHORD';
    appState.chordmatik.strumMs = STRUM_DEFAULT_MS;
    appState.chordmatik.modifiers = { '7TH': false, 'SUS4': false, '9TH': false, 'STRUM': false };
    appState.chordmatik.lastVoicingName = 'C MAJ';
  }

  if (appState.joystick) {
    appState.joystick.x = 0;
    appState.joystick.y = 0;
    appState.joystick.isDragging = false;
    appState.joystick.springReturn = true;
    appState.joystick.springReturning = false;
    appState.joystick.liveOverrideTrack = null;
    appState.joystick.trackLiveXY = Array.from({ length: TRACK_COUNT }, () => ({ x: 0, y: 0 }));
  }

  if (appState.chain) {
    Object.assign(appState.chain, createInitialChainState());
  }
  if (appState.song) {
    Object.assign(appState.song, createInitialSongState());
  }
  if (appState.sceneUndo && Array.isArray(appState.sceneUndo.entries)) {
    appState.sceneUndo.entries.length = 0;
  }
  if (appState.project) {
    appState.project.id = null;
    appState.project.name = sanitizeProjectName(name, 'Untitled Project');
    appState.project.createdAt = now;
    appState.project.updatedAt = now;
    appState.project.lastSavedAt = null;
    appState.project.dirty = false;
  }

  return appState;
}
