/**
 * MiniMatik — Deterministic Full-Song Stereo WAV Exporter (44.1 kHz / 16-bit PCM)
 *
 * Pure, DOM-free offline rendering engine:
 * - Requires a real non-empty Song Arrangement (`state.song.blocks.length > 0`).
 *   Never invents export semantics when no song exists.
 * - Renders all 7 tracks through isolated per-track Web Audio DSP chains
 *   (Filter + Soft-Drive + Mid-Tread Bitcrush + Safety Limiter) matching PR06.
 * - Replays continuous cross-scene per-track X/Y automation curves and HOLD/SPRING baselines.
 * - Honors exact microtiming, extended multi-scene Gate durations, One-shot natural end,
 *   Poly STRUM (Low -> High), Mono 1/8-note ascending arpeggio, Smart Chord Priority
 *   crossfades, and 8-voice / 1-voice per-track caps.
 * - Computes exact final tail duration so ringing One-shots and Gate releases are never clipped.
 * - Excludes Metronome utility clicks 100% from rendered audio.
 */
import {
  STEP_COUNT,
  TRACK_COUNT,
  getStepDurationSec,
  migrateStep
} from './sequencer-model.js';
import {
  getAutomationScheduleWindow,
  trackHasAutomation
} from './mutate-automation.js';
import {
  SAMPLE_REFERENCE_MIDI,
  STRUM_MIN_MS,
  STRUM_MAX_MS,
  STRUM_DEFAULT_MS,
  midiToPlaybackRate,
  getEighthNoteDurationSec
} from './chordmatik-theory.js';
import {
  SOFT_DRIVE_CURVE,
  BITCRUSH_CURVE,
  SAFETY_CLIP_CURVE,
  computeMutateDspParams
} from './track-dsp-engine.js';
import {
  MAX_POLY_VOICES_PER_TRACK,
  MAX_MONO_VOICES_PER_TRACK,
  ATTACK_FADE_SEC,
  CHORD_CROSSFADE_SEC,
  GATE_RELEASE_SEC,
  STEAL_FADE_SEC
} from './sample-voice-engine.js';
import { encodeStereoPcmToWav16 } from './wav-codec.js';

export const EXPORT_SAMPLE_RATE = 44100;
export const EXPORT_CHANNELS = 2;
export const EXPORT_BIT_DEPTH = 16;
export const MAX_FINAL_TAIL_SEC = 12.0;
const TAIL_SAFETY_PAD_SEC = 0.06;
const MIN_GAIN = 0.0001;

export class SongExportError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'SongExportError';
    this.code = code;
  }
}

/**
 * Builds a deterministic, metronome-free song render plan from `appState`.
 * Rejects cleanly if no Song Arrangement exists.
 */
export function buildSongRenderPlan(appState) {
  const blocks = appState.song?.blocks;
  if (!Array.isArray(blocks) || blocks.length === 0) {
    return {
      ok: false,
      reason: 'EMPTY_SONG',
      message: 'No Song Arrangement yet. Add scenes in 04. SONG / SCENE before exporting audio.'
    };
  }

  const bpm = Math.max(60, Math.min(200, Math.round(Number(appState.bpm) || 120)));
  const stepDur = getStepDurationSec(bpm);
  const barDur = STEP_COUNT * stepDur;
  const songCoreDurationSec = blocks.length * barDur;
  const eighthDur = getEighthNoteDurationSec(bpm);

  const trackEvents = Array.from({ length: TRACK_COUNT }, () => []);
  const trackAutomation = Array.from({ length: TRACK_COUNT }, () => []);
  let maxEndTimeSec = songCoreDurationSec;
  let totalPerformanceEvents = 0;

  // 1. Collect all performance events & per-track cross-scene automation across every song block
  for (let bIdx = 0; bIdx < blocks.length; bIdx++) {
    const sceneIdx = blocks[bIdx].sceneIndex;
    const scene = appState.scenes?.[sceneIdx];
    const barStartSec = bIdx * barDur;

    const prevSceneIdx = bIdx > 0 ? blocks[bIdx - 1].sceneIndex : null;
    const nextSceneIdx = bIdx + 1 < blocks.length ? blocks[bIdx + 1].sceneIndex : null;

    for (let t = 0; t < TRACK_COUNT; t++) {
      const trk = appState.tracks?.[t];
      const trackSteps = scene?.[t];

      // Automation timeline (per track, cross-scene continuous)
      if (trackSteps) {
        const prevTrackSteps = prevSceneIdx !== null ? appState.scenes?.[prevSceneIdx]?.[t] || null : null;
        const nextTrackSteps = nextSceneIdx !== null ? appState.scenes?.[nextSceneIdx]?.[t] || null : null;
        const hasAuto = trackHasAutomation(trackSteps);
        if (hasAuto) {
          const win = getAutomationScheduleWindow(trackSteps, 0, STEP_COUNT, {
            prevTrackSteps,
            nextTrackSteps,
            crossScene: blocks.length > 1
          });
          if (win) {
            trackAutomation[t].push({
              timeSec: barStartSec,
              x: win.startValue.x,
              y: win.startValue.y,
              anchor: bIdx === 0 || trackAutomation[t].length === 0
            });
            for (const pt of win.points) {
              trackAutomation[t].push({
                timeSec: barStartSec + pt.pos * stepDur,
                x: pt.x,
                y: pt.y,
                anchor: false
              });
            }
          }
        } else {
          // Return smoothly to track baseline (HOLD or neutral SPRING) when entering unautomated block
          const base = appState.joystick?.springReturn === false
            ? (appState.joystick?.trackLiveXY?.[t] || { x: 0, y: 0 })
            : { x: 0, y: 0 };
          trackAutomation[t].push({
            timeSec: barStartSec,
            x: base.x || 0,
            y: base.y || 0,
            anchor: bIdx === 0
          });
        }
      }

      if (!trk || trk.muted) continue;
      const slot = trk.assignedSlot !== null ? appState.soundbank?.[trk.assignedSlot] : null;
      const buffer = (slot && slot.loaded && slot.buffer) ? slot.buffer : null;
      if (!buffer || !trackSteps) continue;

      for (let s = 0; s < STEP_COUNT; s++) {
        const stepObj = migrateStep(trackSteps[s], s);
        if (!stepObj.events || stepObj.events.length === 0) continue;

        for (const ev of stepObj.events) {
          const startTimeSec = barStartSec + ev.onsetStep * stepDur;
          const durationSec = ev.durationSteps * stepDur;
          const sortedNotes = [...ev.midiNotes].map(Number).filter(Number.isFinite).sort((a, b) => a - b);
          if (sortedNotes.length === 0) continue;

          const playbackMode = trk.playbackMode === 'GATE' ? 'GATE' : 'ONE_SHOT';
          const voiceMode = trk.voiceMode === 'MONO' ? 'MONO' : 'POLY';
          const isChordGroup = Boolean(ev.isChordGroup);

          trackEvents[t].push({
            blockIndex: bIdx,
            sceneIndex: sceneIdx,
            trackIndex: t,
            buffer,
            midiNotes: sortedNotes,
            isChordGroup,
            playbackMode,
            voiceMode,
            strumEnabled: Boolean(ev.strumEnabled),
            strumMs: ev.strumMs ?? STRUM_DEFAULT_MS,
            startTimeSec,
            durationSec
          });
          totalPerformanceEvents++;

          // Estimate maximum tail contribution for this performance event
          const isMonoChord = isChordGroup && voiceMode === 'MONO';
          const isPolyStrum = isChordGroup && voiceMode === 'POLY' && Boolean(ev.strumEnabled) && sortedNotes.length > 1;
          const strumSpacing = Math.max(STRUM_MIN_MS, Math.min(STRUM_MAX_MS, Number(ev.strumMs) || STRUM_DEFAULT_MS)) / 1000;

          let lastAttackOffset = 0;
          if (isMonoChord && playbackMode === 'ONE_SHOT') {
            lastAttackOffset = (sortedNotes.length - 1) * eighthDur;
          } else if (isPolyStrum) {
            lastAttackOffset = (sortedNotes.length - 1) * strumSpacing;
          }

          if (playbackMode === 'GATE') {
            maxEndTimeSec = Math.max(maxEndTimeSec, startTimeSec + durationSec + GATE_RELEASE_SEC);
          } else {
            const lowestMidi = sortedNotes[0];
            const slowestRate = midiToPlaybackRate(lowestMidi, SAMPLE_REFERENCE_MIDI);
            const bufDur = Number.isFinite(buffer.duration) && buffer.duration > 0 ? buffer.duration : 0.1;
            const naturalDur = bufDur / Math.max(0.05, slowestRate);
            maxEndTimeSec = Math.max(maxEndTimeSec, startTimeSec + lastAttackOffset + naturalDur);
          }
        }
      }
    }
  }

  for (let t = 0; t < TRACK_COUNT; t++) {
    trackEvents[t].sort((a, b) => a.startTimeSec - b.startTimeSec);
  }

  const tailSec = Math.min(
    MAX_FINAL_TAIL_SEC,
    Math.max(0, maxEndTimeSec - songCoreDurationSec)
  ) + TAIL_SAFETY_PAD_SEC;
  const totalDurationSec = songCoreDurationSec + tailSec;

  return {
    ok: true,
    bpm,
    sampleRate: EXPORT_SAMPLE_RATE,
    channels: EXPORT_CHANNELS,
    bitDepth: EXPORT_BIT_DEPTH,
    blockCount: blocks.length,
    barDur,
    stepDur,
    eighthDur,
    songCoreDurationSec,
    tailSec,
    totalDurationSec,
    totalFrames: Math.max(1, Math.ceil(totalDurationSec * EXPORT_SAMPLE_RATE)),
    totalPerformanceEvents,
    includesMetronome: false,
    trackEvents,
    trackAutomation
  };
}

/**
 * Expands a single track's performance events into exact offline scheduled voices,
 * faithfully applying:
 * - Smart Chord Priority (Option A): new CHORD group crossfades outgoing CHORD group
 *   even in One-shot and cancels pending STRUM / Mono arp attacks
 * - Poly STRUM (Low -> High) & Mono Up 1/8-note arpeggio
 * - Gate release timing vs One-shot natural buffer end
 * - 8-voice Poly / 1-voice Mono per-track cap with oldest-voice stealing
 */
export function expandTrackVoicesOffline(perfEvents, eighthDur) {
  const voices = [];
  let nextVoiceId = 1;
  let nextGroupId = 1;
  let activeChordGroupId = null;

  // Build chronological trigger actions (expanded upfront so OfflineAudioContext renders deterministically)
  const rawAttacks = [];

  for (const perf of perfEvents) {
    const groupId = nextGroupId++;
    const notes = perf.midiNotes;
    const simultaneousScale = (perf.voiceMode === 'MONO' || !perf.isChordGroup) ? 1 : notes.length;
    const noteGain = 0.85 / Math.sqrt(Math.max(1, simultaneousScale));
    const gateReleaseTime = perf.playbackMode === 'GATE'
      ? perf.startTimeSec + perf.durationSec
      : null;

    const isMonoChord = perf.isChordGroup && perf.voiceMode === 'MONO';
    const isPolyStrum = perf.isChordGroup && perf.voiceMode === 'POLY' && perf.strumEnabled && notes.length > 1;

    const groupAttacks = [];
    if (isMonoChord) {
      if (perf.playbackMode === 'GATE') {
        let idx = 0;
        let t = perf.startTimeSec;
        let safety = 0;
        while (t < gateReleaseTime - 1e-5 && safety++ < 256) {
          groupAttacks.push({ time: t, midi: notes[idx] });
          idx = (idx + 1) % notes.length;
          t += eighthDur;
        }
      } else {
        for (let i = 0; i < notes.length; i++) {
          groupAttacks.push({ time: perf.startTimeSec + i * eighthDur, midi: notes[i] });
        }
      }
    } else if (isPolyStrum) {
      const clampedMs = Math.max(STRUM_MIN_MS, Math.min(STRUM_MAX_MS, Number(perf.strumMs) || STRUM_DEFAULT_MS));
      const spacing = clampedMs / 1000;
      for (let i = 0; i < notes.length; i++) {
        const at = perf.startTimeSec + i * spacing;
        if (gateReleaseTime !== null && at >= gateReleaseTime) break;
        groupAttacks.push({ time: at, midi: notes[i] });
      }
    } else {
      for (let i = 0; i < notes.length; i++) {
        groupAttacks.push({ time: perf.startTimeSec, midi: notes[i] });
      }
    }

    rawAttacks.push({
      groupId,
      perf,
      noteGain,
      gateReleaseTime,
      groupStartTime: perf.startTimeSec,
      attacks: groupAttacks
    });
  }

  // Apply Smart Chord Priority cancellation of future pending attacks across groups first
  for (let i = 0; i < rawAttacks.length; i++) {
    const curr = rawAttacks[i];
    if (!curr.perf.isChordGroup && curr.perf.voiceMode !== 'MONO') continue;
    // Truncate attacks of any earlier active chord/mono group at/after curr.groupStartTime
    for (let j = i - 1; j >= 0; j--) {
      const prev = rawAttacks[j];
      if (curr.perf.isChordGroup && prev.perf.isChordGroup) {
        prev.attacks = prev.attacks.filter((a) => a.time < curr.groupStartTime - 1e-6);
        prev.supersededAt = prev.supersededAt !== undefined
          ? Math.min(prev.supersededAt, curr.groupStartTime)
          : curr.groupStartTime;
        break;
      }
      if (curr.perf.voiceMode === 'MONO' && prev.perf.voiceMode === 'MONO') {
        prev.attacks = prev.attacks.filter((a) => a.time < curr.groupStartTime - 1e-6);
      }
    }
  }

  // Flatten all surviving note attacks chronologically
  const flatAttacks = [];
  for (const g of rawAttacks) {
    for (let k = 0; k < g.attacks.length; k++) {
      flatAttacks.push({
        groupId: g.groupId,
        isFirstInGroup: k === 0,
        isChordGroup: g.perf.isChordGroup,
        voiceMode: g.perf.voiceMode,
        playbackMode: g.perf.playbackMode,
        buffer: g.perf.buffer,
        noteGain: g.noteGain,
        gateReleaseTime: g.gateReleaseTime,
        supersededAt: g.supersededAt ?? null,
        startTime: g.attacks[k].time,
        midi: g.attacks[k].midi
      });
    }
  }
  flatAttacks.sort((a, b) => a.startTime - b.startTime);

  for (const atk of flatAttacks) {
    // Smart Chord Priority crossfade on already-started voices of previous CHORD group
    if (atk.isFirstInGroup && atk.isChordGroup && activeChordGroupId !== null && activeChordGroupId !== atk.groupId) {
      for (const v of voices) {
        if (v.groupId === activeChordGroupId && v.endTime > atk.startTime) {
          const fadeSec = atk.voiceMode === 'MONO' ? STEAL_FADE_SEC : CHORD_CROSSFADE_SEC;
          const fadeStart = Math.max(v.startTime, atk.startTime);
          const fadeEnd = Math.min(v.naturalEndTime, fadeStart + fadeSec);
          if (fadeEnd < v.endTime) {
            v.fadeOutStart = fadeStart;
            v.endTime = Math.max(fadeStart + 0.001, fadeEnd);
          }
        }
      }
    }
    if (atk.isChordGroup) {
      activeChordGroupId = atk.groupId;
    }

    const cap = atk.voiceMode === 'MONO' ? MAX_MONO_VOICES_PER_TRACK : MAX_POLY_VOICES_PER_TRACK;
    let startTime = atk.startTime;

    // Enforce voice cap (8 Poly / 1 Mono) by stealing oldest overlapping voice
    let guard = 0;
    while (guard++ < 32) {
      const overlapping = voices.filter((v) => v.endTime > startTime && v.startTime <= startTime + 1e-6);
      if (overlapping.length < cap) break;
      const victim = overlapping[0];
      const fadeStart = Math.max(victim.startTime, startTime - STEAL_FADE_SEC);
      const fadeEnd = Math.min(victim.naturalEndTime, fadeStart + STEAL_FADE_SEC);
      victim.fadeOutStart = victim.fadeOutStart !== null ? Math.min(victim.fadeOutStart, fadeStart) : fadeStart;
      victim.endTime = Math.max(fadeStart + 0.001, Math.min(victim.endTime, fadeEnd));
      startTime = Math.max(startTime, victim.endTime);
    }

    const playbackRate = midiToPlaybackRate(atk.midi, SAMPLE_REFERENCE_MIDI);
    const bufDur = Number.isFinite(atk.buffer.duration) && atk.buffer.duration > 0 ? atk.buffer.duration : 0.05;
    const effDur = Math.max(0.005, bufDur / playbackRate);
    const naturalEndTime = startTime + effDur;

    let endTime = naturalEndTime;
    let fadeOutStart = null;
    if (atk.gateReleaseTime !== null) {
      const relStart = Math.max(startTime + 0.002, atk.gateReleaseTime);
      if (relStart < naturalEndTime) {
        fadeOutStart = relStart;
        endTime = Math.min(naturalEndTime, relStart + GATE_RELEASE_SEC);
      }
    }

    voices.push({
      id: nextVoiceId++,
      groupId: atk.groupId,
      buffer: atk.buffer,
      midi: atk.midi,
      playbackRate,
      targetGain: atk.noteGain,
      startTime,
      naturalEndTime,
      fadeOutStart,
      endTime
    });
  }

  return voices;
}

function scheduleOfflineParam(param, value, time, { exponential = false, ramp = true } = {}) {
  if (!param) return;
  const safeVal = exponential ? Math.max(10, value) : value;
  try {
    if (ramp) {
      if (exponential && typeof param.exponentialRampToValueAtTime === 'function') {
        param.exponentialRampToValueAtTime(safeVal, time);
        return;
      }
      if (typeof param.linearRampToValueAtTime === 'function') {
        param.linearRampToValueAtTime(safeVal, time);
        return;
      }
    }
    if (typeof param.setValueAtTime === 'function') {
      param.setValueAtTime(safeVal, time);
    } else {
      param.value = safeVal;
    }
  } catch (_) {
    try { param.setValueAtTime(safeVal, time); } catch (__) {}
  }
}

function buildOfflineTrackDspBus(offlineCtx, sampleRate, initialXY) {
  const inputGain = offlineCtx.createGain();
  const lpFilter = offlineCtx.createBiquadFilter();
  lpFilter.type = 'lowpass';
  const hpFilter = offlineCtx.createBiquadFilter();
  hpFilter.type = 'highpass';

  const dryGain = offlineCtx.createGain();
  const drivePreGain = offlineCtx.createGain();
  const driveShaper = offlineCtx.createWaveShaper();
  driveShaper.curve = SOFT_DRIVE_CURVE;
  driveShaper.oversample = '2x';
  const driveWetGain = offlineCtx.createGain();

  const crushPreGain = offlineCtx.createGain();
  const crushShaper = offlineCtx.createWaveShaper();
  crushShaper.curve = BITCRUSH_CURVE;
  crushShaper.oversample = 'none';
  const crushWetGain = offlineCtx.createGain();

  const outputGain = offlineCtx.createGain();
  const safetyShaper = offlineCtx.createWaveShaper();
  safetyShaper.curve = SAFETY_CLIP_CURVE;
  safetyShaper.oversample = 'none';

  inputGain.connect(lpFilter);
  lpFilter.connect(hpFilter);

  hpFilter.connect(dryGain);
  dryGain.connect(outputGain);

  hpFilter.connect(drivePreGain);
  drivePreGain.connect(driveShaper);
  driveShaper.connect(driveWetGain);
  driveWetGain.connect(outputGain);

  hpFilter.connect(crushPreGain);
  crushPreGain.connect(crushShaper);
  crushShaper.connect(crushWetGain);
  crushWetGain.connect(outputGain);

  outputGain.connect(safetyShaper);
  safetyShaper.connect(offlineCtx.destination);

  const initParams = computeMutateDspParams(initialXY.x, initialXY.y, sampleRate);
  applyBusParams(
    { lpFilter, hpFilter, dryGain, drivePreGain, driveWetGain, crushPreGain, crushWetGain, outputGain },
    initParams,
    0,
    false
  );

  return {
    inputGain,
    lpFilter,
    hpFilter,
    dryGain,
    drivePreGain,
    driveWetGain,
    crushPreGain,
    crushWetGain,
    outputGain
  };
}

function applyBusParams(bus, p, atTime, ramp) {
  scheduleOfflineParam(bus.lpFilter.frequency, p.lpFreq, atTime, { exponential: true, ramp });
  scheduleOfflineParam(bus.lpFilter.Q, p.lpQ, atTime, { exponential: false, ramp });
  scheduleOfflineParam(bus.hpFilter.frequency, p.hpFreq, atTime, { exponential: true, ramp });
  scheduleOfflineParam(bus.hpFilter.Q, p.hpQ, atTime, { exponential: false, ramp });
  scheduleOfflineParam(bus.dryGain.gain, p.dryGain, atTime, { exponential: false, ramp });
  scheduleOfflineParam(bus.drivePreGain.gain, p.drivePreGain, atTime, { exponential: false, ramp });
  scheduleOfflineParam(bus.driveWetGain.gain, p.driveWetGain, atTime, { exponential: false, ramp });
  scheduleOfflineParam(bus.crushPreGain.gain, p.crushPreGain, atTime, { exponential: false, ramp });
  scheduleOfflineParam(bus.crushWetGain.gain, p.crushWetGain, atTime, { exponential: false, ramp });
  scheduleOfflineParam(bus.outputGain.gain, p.outputGain, atTime, { exponential: false, ramp });
}

/**
 * Renders the full Song Arrangement deterministically to a 44.1 kHz / 16-bit stereo WAV Uint8Array.
 * Metronome is strictly excluded.
 */
export async function renderSongToWav(appState, { OfflineAudioContextCtor = null, onProgress = () => {} } = {}) {
  const plan = buildSongRenderPlan(appState);
  if (!plan.ok) {
    throw new SongExportError(plan.reason, plan.message);
  }

  const Ctor = OfflineAudioContextCtor
    || (typeof window !== 'undefined' ? (window.OfflineAudioContext || window.webkitOfflineAudioContext) : null)
    || (typeof globalThis !== 'undefined' ? globalThis.OfflineAudioContext : null);

  if (typeof Ctor !== 'function') {
    throw new SongExportError(
      'OFFLINE_AUDIO_UNSUPPORTED',
      'OfflineAudioContext is not supported in this browser.'
    );
  }

  onProgress(0.1, 'BUILDING OFFLINE MIX GRAPH...');

  const offlineCtx = new Ctor(EXPORT_CHANNELS, plan.totalFrames, EXPORT_SAMPLE_RATE);
  let totalScheduledVoices = 0;
  let totalDspPoints = 0;

  for (let t = 0; t < TRACK_COUNT; t++) {
    const perfEvents = plan.trackEvents[t];
    if (perfEvents.length === 0) continue;

    const autoTimeline = plan.trackAutomation[t];
    const baseXY = appState.joystick?.springReturn === false
      ? (appState.joystick?.trackLiveXY?.[t] || { x: 0, y: 0 })
      : { x: 0, y: 0 };
    const initXY = autoTimeline.length > 0 ? autoTimeline[0] : baseXY;

    const bus = buildOfflineTrackDspBus(offlineCtx, EXPORT_SAMPLE_RATE, initXY);

    // Schedule continuous per-track X/Y automation on the OfflineAudioContext timeline
    let lastAutoTime = 0;
    for (let i = 0; i < autoTimeline.length; i++) {
      const pt = autoTimeline[i];
      const safeTime = Math.max(0, Math.min(plan.totalDurationSec, pt.timeSec));
      const params = computeMutateDspParams(pt.x, pt.y, EXPORT_SAMPLE_RATE);
      const canRamp = !pt.anchor && safeTime > lastAutoTime + 0.001;
      applyBusParams(bus, params, safeTime, canRamp);
      lastAutoTime = safeTime;
      totalDspPoints++;
    }

    // Expand and schedule every voice for track `t`
    const voices = expandTrackVoicesOffline(perfEvents, plan.eighthDur);
    for (const v of voices) {
      const src = offlineCtx.createBufferSource();
      const gain = offlineCtx.createGain();
      src.buffer = v.buffer;
      if (src.playbackRate && typeof src.playbackRate.setValueAtTime === 'function') {
        src.playbackRate.setValueAtTime(v.playbackRate, v.startTime);
      } else if (src.playbackRate) {
        src.playbackRate.value = v.playbackRate;
      }

      const fadeIn = Math.min(ATTACK_FADE_SEC, Math.max(0.001, (v.endTime - v.startTime) * 0.25));
      gain.gain.setValueAtTime(MIN_GAIN, v.startTime);
      gain.gain.linearRampToValueAtTime(v.targetGain, v.startTime + fadeIn);

      if (v.fadeOutStart !== null && v.fadeOutStart < v.endTime) {
        const fs = Math.max(v.startTime + fadeIn, v.fadeOutStart);
        gain.gain.setValueAtTime(v.targetGain, fs);
        gain.gain.linearRampToValueAtTime(MIN_GAIN, v.endTime);
        gain.gain.setValueAtTime(0, v.endTime);
      }

      src.connect(gain);
      gain.connect(bus.inputGain);
      src.start(v.startTime);
      if (v.endTime < v.naturalEndTime - 1e-4) {
        try { src.stop(v.endTime); } catch (_) {}
      }
      totalScheduledVoices++;
    }
  }

  onProgress(0.45, 'RENDERING STEREO AUDIO...');
  const renderedBuffer = await offlineCtx.startRendering();

  onProgress(0.85, 'ENCODING 44.1KHZ 16-BIT WAV...');
  const left = renderedBuffer.getChannelData(0);
  const right = renderedBuffer.numberOfChannels > 1 ? renderedBuffer.getChannelData(1) : left;
  const wavBytes = encodeStereoPcmToWav16(left, right, renderedBuffer.sampleRate || EXPORT_SAMPLE_RATE);

  onProgress(1.0, 'WAV EXPORT COMPLETE');

  return {
    wavBytes,
    plan,
    totalScheduledVoices,
    totalDspPoints,
    sampleRate: renderedBuffer.sampleRate || EXPORT_SAMPLE_RATE,
    durationSec: renderedBuffer.duration || plan.totalDurationSec
  };
}
