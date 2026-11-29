/**
 * MiniMatik — Checkpoint 1 Automated Tests:
 * Portable .mmt Persistence, Local Storage, WAV/ZIP Codecs,
 * Scene Library Manager, Reference-Based Song Arrangement & Bounded Undo
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { createInitialState, getLoadedCount, DECK_MODES } from '../js/state.js';
import { storeSampleInSlot, assignSlotToTrack } from '../js/soundbank-state.js';
import { addEventToStep, isSceneEmpty } from '../js/sequencer-model.js';
import { setTrackAutomationPoints, getTrackAutomationPoints } from '../js/mutate-automation.js';
import {
  encodeStereoPcmToWav16,
  encodeAudioBufferToWav16,
  parseWavHeader,
  decodeWav16ToPcm
} from '../js/wav-codec.js';
import { buildZipArchive, parseZipArchive, ZipCodecError } from '../js/zip-codec.js';
import {
  MMT_FORMAT_ID,
  MMT_SCHEMA_VERSION,
  ProjectFormatError,
  exportProjectToMmtBytes,
  parseAndStageMmtArchive,
  applyStagedProjectToState,
  resetStateToNewProject,
  migrateProjectSchema
} from '../js/project-format.js';
import {
  createProjectStorage,
  createMemoryStorageAdapter,
  ProjectStorageError
} from '../js/project-storage.js';
import {
  MAX_UNDO_HISTORY,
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
  setChainScenes,
  evaluateChainRecordingSafety
} from '../js/scene-song-model.js';

function makeSineAudioBuffer(freq = 440, durationSec = 0.25, sampleRate = 44100, channels = 2) {
  const length = Math.round(durationSec * sampleRate);
  const chData = Array.from({ length: channels }, (_, ch) => {
    const arr = new Float32Array(length);
    for (let i = 0; i < length; i++) {
      const phase = 2 * Math.PI * freq * (i / sampleRate) + (ch === 1 ? 0.3 : 0);
      arr[i] = Math.sin(phase) * 0.5;
    }
    return arr;
  });
  return {
    sampleRate,
    numberOfChannels: channels,
    length,
    duration: length / sampleRate,
    getChannelData(c) {
      return chData[c];
    }
  };
}

test('WAV codec encodes and decodes 44.1kHz / 16-bit stereo PCM accurately', () => {
  const buf = makeSineAudioBuffer(220, 0.1, 44100, 2);
  const wav = encodeStereoPcmToWav16(buf.getChannelData(0), buf.getChannelData(1), 44100);

  const header = parseWavHeader(wav);
  assert.equal(header.audioFormat, 1);
  assert.equal(header.numChannels, 2);
  assert.equal(header.sampleRate, 44100);
  assert.equal(header.bitsPerSample, 16);
  assert.equal(header.numFrames, buf.length);

  const decoded = decodeWav16ToPcm(wav);
  assert.equal(decoded.length, buf.length);
  assert.equal(decoded.numberOfChannels, 2);
  let maxErr = 0;
  for (let i = 0; i < decoded.length; i++) {
    maxErr = Math.max(maxErr, Math.abs(decoded.getChannelData(0)[i] - buf.getChannelData(0)[i]));
  }
  assert.ok(maxErr < 0.0001, `Expected 16-bit quantization error < 1e-4, got ${maxErr}`);
});

test('ZIP codec builds valid archives and rejects corruption, CRC mismatches, and path traversal', async () => {
  const payload = new Uint8Array([1, 2, 3, 4, 5, 42, 99, 255]);
  const zip = buildZipArchive([
    { name: 'manifest.json', data: '{"ok":true}' },
    { name: 'samples/slot-01.wav', data: payload }
  ]);

  const parsed = await parseZipArchive(zip);
  assert.equal(parsed.size, 2);
  assert.deepEqual(parsed.get('samples/slot-01.wav'), payload);

  // Flip a bit in the payload -> CRC mismatch MUST reject
  const corrupted = zip.slice();
  corrupted[zip.indexOf(42)] ^= 0x01;
  await assert.rejects(
    () => parseZipArchive(corrupted),
    (err) => err instanceof ZipCodecError && err.code === 'CRC_MISMATCH'
  );

  // Path traversal rejected on write
  assert.throws(
    () => buildZipArchive([{ name: '../evil.json', data: 'bad' }]),
    (err) => err instanceof ZipCodecError && err.code === 'UNSAFE_ENTRY_NAME'
  );

  // Truncated bytes rejected on read
  await assert.rejects(
    () => parseZipArchive(new Uint8Array([0x50, 0x4b, 0x03, 0x04])),
    (err) => err instanceof ZipCodecError
  );
});

test('.mmt export -> import round-trip preserves samples, tracks, 64 scenes, extended durations, automation, chain, song & settings', async () => {
  assert.deepEqual(DECK_MODES, ['SAMPLER', 'CHORDMATIK', 'SEQ', 'SONG', 'MUTATE', 'PROJECT']);

  const src = createInitialState();
  src.project.name = 'Neon Tokyo Groove';
  src.bpm = 134;
  src.quantizeEnabled = false;
  src.transportMode = 'SONG';
  src.metronome.mode = 'REC';
  src.metronome.countIn = true;
  src.chordmatik.rootIndex = 9; // A
  src.chordmatik.scaleMode = 'HARMONIC_MINOR';
  src.chordmatik.octave = 3;
  src.chordmatik.strumMs = 88;
  src.chordmatik.modifiers['7TH'] = true;
  src.joystick.springReturn = false;
  src.joystick.trackLiveXY[1] = { x: -0.4, y: 0.65 };

  // Slot 0 with original rawBytes (WAV), Slot 4 with AudioBuffer only (lossless WAV fallback)
  const buf0 = makeSineAudioBuffer(110, 0.2, 44100, 1);
  const rawWav0 = encodeAudioBufferToWav16(buf0);
  storeSampleInSlot(src.soundbank, src.tracks, 0, 0, {
    buffer: buf0,
    rawBytes: rawWav0,
    name: 'Sub Bass',
    fileName: 'sub_bass.wav',
    mimeType: 'audio/wav',
    sourceType: 'import'
  });
  const buf4 = makeSineAudioBuffer(523.25, 0.15, 44100, 2);
  storeSampleInSlot(src.soundbank, src.tracks, 1, 4, {
    buffer: buf4,
    name: 'Mic Lead',
    sourceType: 'record'
  });
  assignSlotToTrack(src.soundbank, src.tracks, 4, 1);
  src.tracks[0].playbackMode = 'GATE';
  src.tracks[1].voiceMode = 'MONO';
  src.tracks[2].muted = true;

  // Multi-scene extended duration (>16 steps!) + microtiming + continuous X/Y automation
  addEventToStep(src.scenes[0], 0, 2, {
    midiNotes: [48, 55, 60],
    onsetStep: 2.35,
    durationSteps: 28.5, // Spans across Scene 0 -> Scene 1 -> Scene 2!
    isChordGroup: true,
    strumEnabled: true,
    strumMs: 72
  });
  setTrackAutomationPoints(src.scenes[0][0], [
    { pos: 0.5, x: -0.6, y: 0.3 },
    { pos: 12.25, x: 0.75, y: -0.45 }
  ]);
  addEventToStep(src.scenes[2], 1, 10, {
    midiNotes: [69],
    onsetStep: 10.1,
    durationSteps: 4.0
  });
  src.sceneNames[0] = 'INTRO';
  src.sceneNames[2] = 'HOOK';

  setChainScenes(src, [0, 1, 2, 3]);
  songAddBlockOp(src, src.sceneUndo, 0);
  songAddBlockOp(src, src.sceneUndo, 0);
  songAddBlockOp(src, src.sceneUndo, 2);
  src.song.loopSong = false;

  const { bytes, manifest } = exportProjectToMmtBytes(src);
  assert.equal(manifest.format, MMT_FORMAT_ID);
  assert.equal(manifest.schemaVersion, MMT_SCHEMA_VERSION);
  assert.equal(manifest.loadedSampleCount, 2);
  assert.equal(manifest.songBlockCount, 3);

  // Import into a brand new empty state
  const dst = createInitialState();
  const staged = await parseAndStageMmtArchive(bytes, {
    decodeAudioBytes: async (rawBytes) => decodeWav16ToPcm(rawBytes)
  });
  applyStagedProjectToState(dst, staged);

  assert.equal(dst.project.name, 'Neon Tokyo Groove');
  assert.equal(dst.project.dirty, false);
  assert.equal(dst.bpm, 134);
  assert.equal(dst.quantizeEnabled, false);
  assert.equal(dst.transportMode, 'SONG');
  assert.equal(dst.metronome.mode, 'REC');
  assert.equal(dst.metronome.countIn, true);
  assert.equal(dst.chordmatik.rootIndex, 9);
  assert.equal(dst.chordmatik.scaleMode, 'HARMONIC_MINOR');
  assert.equal(dst.chordmatik.modifiers['7TH'], true);
  assert.equal(dst.joystick.springReturn, false);
  assert.ok(Math.abs(dst.joystick.trackLiveXY[1].x - (-0.4)) < 1e-4);

  assert.equal(getLoadedCount(dst), 2);
  assert.equal(dst.soundbank[0].name, 'Sub Bass');
  assert.deepEqual(dst.soundbank[0].rawBytes, rawWav0);
  assert.equal(dst.soundbank[4].name, 'Mic Lead');
  assert.equal(dst.soundbank[4].sourceType, 'record');
  assert.equal(dst.tracks[0].assignedSlot, 0);
  assert.equal(dst.tracks[0].playbackMode, 'GATE');
  assert.equal(dst.tracks[1].assignedSlot, 4);
  assert.equal(dst.tracks[1].voiceMode, 'MONO');
  assert.equal(dst.tracks[2].muted, true);

  // Verify extended duration, microtiming, automation, scene names, chain & song
  const restoredEv = dst.scenes[0][0][2].events[0];
  assert.deepEqual(restoredEv.midiNotes, [48, 55, 60]);
  assert.ok(Math.abs(restoredEv.onsetStep - 2.35) < 1e-4);
  assert.equal(restoredEv.durationSteps, 28.5);
  assert.equal(restoredEv.strumEnabled, true);
  assert.equal(restoredEv.strumMs, 72);

  const restoredAuto = getTrackAutomationPoints(dst.scenes[0][0]);
  assert.equal(restoredAuto.length, 2);
  assert.ok(Math.abs(restoredAuto[1].x - 0.75) < 1e-4);
  assert.equal(dst.sceneNames[0], 'INTRO');
  assert.equal(dst.sceneNames[2], 'HOOK');
  assert.deepEqual(dst.chain.scenes, [0, 1, 2, 3]);
  assert.deepEqual(dst.song.blocks.map((b) => b.sceneIndex), [0, 0, 2]);
  assert.equal(dst.song.loopSong, false);
});

test('Invalid/corrupted .mmt import fails transactionally and NEVER destroys current session', async () => {
  const live = createInitialState();
  live.project.name = 'Precious Session';
  live.bpm = 128;
  const buf = makeSineAudioBuffer(330, 0.1);
  storeSampleInSlot(live.soundbank, live.tracks, 0, 0, {
    buffer: buf,
    rawBytes: encodeAudioBufferToWav16(buf),
    name: 'Keep Me'
  });

  // 1. Corrupt random bytes
  await assert.rejects(
    () => parseAndStageMmtArchive(new Uint8Array([9, 8, 7, 6, 5, 4, 3, 2, 1]), {
      decodeAudioBytes: async (b) => decodeWav16ToPcm(b)
    }),
    (err) => err instanceof ProjectFormatError
  );

  // 2. Missing referenced sample asset inside otherwise valid ZIP
  const { projectData, manifest } = exportProjectToMmtBytes(live);
  const brokenZip = buildZipArchive([
    { name: 'manifest.json', data: JSON.stringify(manifest) },
    { name: 'project.json', data: JSON.stringify(projectData) }
    // intentionally omitted samples/slot-01.wav!
  ]);
  await assert.rejects(
    () => parseAndStageMmtArchive(brokenZip, {
      decodeAudioBytes: async (b) => decodeWav16ToPcm(b)
    }),
    (err) => err instanceof ProjectFormatError && err.code === 'VALIDATION_FAILED'
  );

  // 3. Failing audio decoder on sample asset
  const { bytes: validBytes } = exportProjectToMmtBytes(live);
  await assert.rejects(
    () => parseAndStageMmtArchive(validBytes, {
      decodeAudioBytes: async () => { throw new Error('corrupt codec'); }
    }),
    (err) => err instanceof ProjectFormatError && err.code === 'SAMPLE_DECODE_FAILED'
  );

  // 4. Unsupported future schema version rejected cleanly
  assert.throws(
    () => migrateProjectSchema({ format: MMT_FORMAT_ID, schemaVersion: 99 }),
    (err) => err instanceof ProjectFormatError && err.code === 'UNSUPPORTED_SCHEMA_VERSION'
  );

  // Live session MUST remain 100% untouched
  assert.equal(live.project.name, 'Precious Session');
  assert.equal(live.bpm, 128);
  assert.equal(getLoadedCount(live), 1);
  assert.equal(live.soundbank[0].name, 'Keep Me');
});

test('Local project storage handles save/load/delete, quota errors, unavailable storage, and NEW project reset', async () => {
  const adapter = createMemoryStorageAdapter({ maxBytes: 120_000 });
  const storage = createProjectStorage({ adapter });

  const s = createInitialState();
  s.project.name = 'Beat Alpha';
  const buf = makeSineAudioBuffer(440, 0.15);
  storeSampleInSlot(s.soundbank, s.tracks, 0, 0, {
    buffer: buf,
    rawBytes: encodeAudioBufferToWav16(buf),
    name: 'Kick'
  });

  const { bytes, manifest } = exportProjectToMmtBytes(s);
  const saved = await storage.saveProject({ name: s.project.name, mmtBytes: bytes, manifest });
  assert.ok(saved.id);
  assert.equal(saved.name, 'Beat Alpha');

  const list = await storage.listProjects();
  assert.equal(list.length, 1);
  assert.equal(list[0].id, saved.id);

  const loadedRec = await storage.loadProject(saved.id);
  assert.deepEqual(loadedRec.mmtBytes, bytes);

  // Quota exceeded surfaces clean ProjectStorageError('QUOTA_EXCEEDED') without deleting existing save
  adapter.setFailMode('QUOTA');
  await assert.rejects(
    () => storage.saveProject({ name: 'Too Big', mmtBytes: bytes, manifest }),
    (err) => err instanceof ProjectStorageError && err.code === 'QUOTA_EXCEEDED'
  );

  // Storage unavailable (e.g. Safari Private Mode) surfaces clean STORAGE_UNAVAILABLE
  adapter.setFailMode('UNAVAILABLE');
  await assert.rejects(
    () => storage.listProjects(),
    (err) => err instanceof ProjectStorageError && err.code === 'STORAGE_UNAVAILABLE'
  );

  adapter.setFailMode(null);
  const stillThere = await storage.listProjects();
  assert.equal(stillThere.length, 1);

  const health = await storage.getStorageHealth();
  assert.match(health.evictionNotice, /evict|\.mmt/i);

  await storage.deleteProject(saved.id);
  assert.equal((await storage.listProjects()).length, 0);

  // NEW project resets to genuinely empty 00/19 bank & empty scenes/song
  resetStateToNewProject(s);
  assert.equal(getLoadedCount(s), 0);
  assert.equal(s.tracks.every((t) => t.assignedSlot === null), true);
  assert.equal(s.song.blocks.length, 0);
  assert.equal(s.project.dirty, false);
});

test('Scene Library Copy/Clear/Duplicate/Move/Swap/Insert preserve reference integrity and bounded Undo never duplicates AudioBuffers', () => {
  const s = createInitialState();
  const buf = makeSineAudioBuffer(261.63, 0.1);
  storeSampleInSlot(s.soundbank, s.tracks, 0, 0, { buffer: buf, name: 'Piano' });

  // Populate SCN 01 (index 0) and SCN 02 (index 1)
  addEventToStep(s.scenes[0], 0, 0, { midiNotes: [60], onsetStep: 0 });
  addEventToStep(s.scenes[1], 0, 4, { midiNotes: [67], onsetStep: 4 });
  s.sceneNames[0] = 'VERSE';
  s.sceneNames[1] = 'CHORUS';

  // Song references [SCN 01, SCN 01, SCN 02]
  songAddBlockOp(s, s.sceneUndo, 0);
  songAddBlockOp(s, s.sceneUndo, 0);
  songAddBlockOp(s, s.sceneUndo, 1);
  setChainScenes(s, [0, 1]);

  // 1. SWAP SCN 01 <-> SCN 02: Song references MUST remap [1, 1, 0] so musical playback is identical!
  const swapRes = sceneSwapOp(s, s.sceneUndo, 0, 1);
  assert.equal(swapRes.ok, true);
  assert.equal(s.scenes[0][0][4].events[0].midiNotes[0], 67);
  assert.equal(s.scenes[1][0][0].events[0].midiNotes[0], 60);
  assert.deepEqual(s.song.blocks.map((b) => b.sceneIndex), [1, 1, 0]);
  assert.deepEqual(s.chain.scenes, [1, 0]);

  // Undo SWAP -> restores original positions & refs
  const u1 = undoLastSceneSongOp(s, s.sceneUndo);
  assert.equal(u1.undone, true);
  assert.equal(s.scenes[0][0][0].events[0].midiNotes[0], 60);
  assert.deepEqual(s.song.blocks.map((b) => b.sceneIndex), [0, 0, 1]);

  // 2. MOVE SCN 02 (idx 1) -> SCN 05 (idx 4): Song refs to 1 follow to 4, slot 1 becomes empty
  const moveRes = sceneMoveOp(s, s.sceneUndo, 1, 4);
  assert.equal(moveRes.ok, true);
  assert.equal(isSceneEmpty(s.scenes[1]), true);
  assert.equal(s.scenes[4][0][4].events[0].midiNotes[0], 67);
  assert.deepEqual(s.song.blocks.map((b) => b.sceneIndex), [0, 0, 4]);

  // 3. INSERT empty scene at index 0 -> shifts scenes right and increments Song refs [1, 1, 5]!
  const insRes = sceneInsertOp(s, s.sceneUndo, 0);
  assert.equal(insRes.ok, true);
  assert.equal(isSceneEmpty(s.scenes[0]), true);
  assert.equal(s.scenes[1][0][0].events[0].midiNotes[0], 60);
  assert.equal(s.scenes[5][0][4].events[0].midiNotes[0], 67);
  assert.deepEqual(s.song.blocks.map((b) => b.sceneIndex), [1, 1, 5]);

  // Undo INSERT -> restores [0, 0, 4]
  undoLastSceneSongOp(s, s.sceneUndo);
  assert.deepEqual(s.song.blocks.map((b) => b.sceneIndex), [0, 0, 4]);

  // 4. DUPLICATE SCN 01 -> picks next empty slot (index 1!)
  const dupRes = sceneDuplicateOp(s, s.sceneUndo, 0);
  assert.equal(dupRes.ok, true);
  assert.equal(dupRes.dest, 1);
  assert.equal(s.scenes[1][0][0].events[0].midiNotes[0], 60);

  // 5. COPY SCN 01 -> SCN 10
  const copyRes = sceneCopyOp(s, s.sceneUndo, 0, 9);
  assert.equal(copyRes.ok, true);
  assert.equal(s.scenes[9][0][0].events[0].midiNotes[0], 60);

  // 6. CLEAR SCN 01 reports exact Song reference count and Undo restores it
  const refsBeforeClear = getSceneReferences(s, 0);
  assert.equal(refsBeforeClear.songCount, 2);
  const clrRes = sceneClearOp(s, s.sceneUndo, 0);
  assert.equal(clrRes.ok, true);
  assert.equal(clrRes.refs.songCount, 2);
  assert.equal(isSceneEmpty(s.scenes[0]), true);
  undoLastSceneSongOp(s, s.sceneUndo);
  assert.equal(isSceneEmpty(s.scenes[0]), false);
  assert.equal(s.scenes[0][0][0].events[0].midiNotes[0], 60);

  // 7. Song Arrangement edits (Duplicate, Insert, Move, Remove, Clear) never mutate Scene Library
  songDuplicateBlockOp(s, s.sceneUndo, 0);
  assert.deepEqual(s.song.blocks.map((b) => b.sceneIndex), [0, 0, 0, 4]);
  songInsertBlockOp(s, s.sceneUndo, 1, 9);
  assert.deepEqual(s.song.blocks.map((b) => b.sceneIndex), [0, 9, 0, 0, 4]);
  songMoveBlockOp(s, s.sceneUndo, 1, 4);
  assert.deepEqual(s.song.blocks.map((b) => b.sceneIndex), [0, 0, 0, 4, 9]);
  songRemoveBlockOp(s, s.sceneUndo, 4);
  assert.deepEqual(s.song.blocks.map((b) => b.sceneIndex), [0, 0, 0, 4]);
  assert.equal(isSceneEmpty(s.scenes[9]), false, 'Removing song block must never clear library scene');

  songClearOp(s, s.sceneUndo);
  assert.equal(s.song.blocks.length, 0);
  assert.equal(isSceneEmpty(s.scenes[0]), false, 'Clearing song must never clear library scenes');
  undoLastSceneSongOp(s, s.sceneUndo);
  assert.equal(s.song.blocks.length, 4);

  // 8. Bounded Undo cap (MAX_UNDO_HISTORY = 25) and zero AudioBuffer references in history
  for (let i = 0; i < 40; i++) {
    songAddBlockOp(s, s.sceneUndo, 0);
  }
  const summary = getUndoSummary(s.sceneUndo);
  assert.equal(summary.count, MAX_UNDO_HISTORY);
  for (const entry of s.sceneUndo.entries) {
    assert.equal('soundbank' in entry, false, 'Undo history must never store soundbank or AudioBuffers');
    assert.equal('buffer' in entry, false);
  }

  // 9. Chain safety guard: T1 has notes in SCN 01 -> needs explicit auth; T2 is empty -> safe to overdub!
  setChainScenes(s, [0, 2, 3]);
  const t1Safety = evaluateChainRecordingSafety(s, 0);
  assert.equal(t1Safety.needsAuth, true);
  assert.deepEqual(t1Safety.trackConflictScenes, [0]);

  const t2Safety = evaluateChainRecordingSafety(s, 1);
  assert.equal(t2Safety.safe, true);
  assert.equal(t2Safety.needsAuth, false);
  assert.deepEqual(t2Safety.otherTrackOnlyScenes, [0]);

  s.chain.overdubAuthorized = true;
  assert.equal(evaluateChainRecordingSafety(s, 0).safe, true);
});
