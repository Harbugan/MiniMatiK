/**
 * MiniMatik — Global HUD Synchronization, Left Contextual Display & PS1 Renderer
 *
 * Strictly read-only display engine for the LEFT DISPLAY (SEE & UNDERSTAND).
 * Renders passive HUD readouts, mode-reactive contextual panels (waveform,
 * scene overview, Note Detail event list, Copy Scene preview/warnings,
 * ChordMatiK status, Mutator 2D X/Y radar), and the Canvas 2D PS1 polyhedron.
 */
import {
  state,
  DECK_MODES,
  JP_MODE_TITLES,
  MODE_DISPLAY_LABELS,
  ROOT_NOTES,
  getLoadedCount,
  countTrackAutoSteps
} from './state.js';
import { formatSlotNumber, formatDuration, getTracksForSlot } from './soundbank-state.js';
import { getScale, normalizeRootIndex, MODIFIER_IDS } from './chordmatik-theory.js';
import {
  STEP_COUNT,
  TRACK_COUNT,
  migrateStep,
  getSubStepOffset,
  formatMidiNote,
  isSceneEmpty
} from './sequencer-model.js';

const POLY_VERTS = [
  [0, 1.4, 0],
  [1.15, 0.25, 0],
  [0, 0.25, 1.15],
  [-1.15, 0.25, 0],
  [0, 0.25, -1.15],
  [0.85, -0.55, 0.85],
  [-0.85, -0.55, 0.85],
  [-0.85, -0.55, -0.85],
  [0.85, -0.55, -0.85],
  [0, -1.4, 0]
];

const POLY_FACES = [
  { v: [0, 1, 2], rgb: [217, 56, 41] },   // Vermilion
  { v: [0, 2, 3], rgb: [47, 128, 237] },  // Blue
  { v: [0, 3, 4], rgb: [232, 227, 213] }, // Cream
  { v: [0, 4, 1], rgb: [39, 174, 96] },   // Green
  { v: [1, 5, 2], rgb: [242, 153, 74] },  // Orange
  { v: [2, 5, 6], rgb: [56, 189, 248] },
  { v: [2, 6, 3], rgb: [217, 56, 41] },
  { v: [3, 6, 7], rgb: [168, 85, 247] },
  { v: [3, 7, 4], rgb: [39, 174, 96] },
  { v: [4, 7, 8], rgb: [250, 204, 21] },
  { v: [4, 8, 1], rgb: [47, 128, 237] },
  { v: [1, 8, 5], rgb: [232, 227, 213] },
  { v: [9, 6, 5], rgb: [217, 56, 41] },
  { v: [9, 7, 6], rgb: [47, 128, 237] },
  { v: [9, 8, 7], rgb: [39, 174, 96] },
  { v: [9, 5, 8], rgb: [242, 153, 74] }
];

let rotY = 0;
let ps1Canvas = null;
let ps1Ctx = null;
let rafRunning = false;

function escHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function formatRecordTimer(ms) {
  const clamped = Math.max(0, Number(ms) || 0);
  const totalSec = clamped / 1000;
  const mins = Math.floor(totalSec / 60);
  const secs = Math.floor(totalSec % 60);
  const tenths = Math.floor((clamped % 1000) / 100);
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}.${tenths}`;
}

function summarizeScene(sceneIndex) {
  const scene = state.scenes[sceneIndex];
  if (!scene) return { activeTracks: 0, totalEvents: 0, autoSteps: 0 };
  let activeTracks = 0;
  let totalEvents = 0;
  let autoSteps = 0;
  for (let t = 0; t < TRACK_COUNT; t++) {
    let trackHasData = false;
    for (let s = 0; s < STEP_COUNT; s++) {
      const step = migrateStep(scene[t][s], s);
      if (step.events.length > 0) {
        totalEvents += step.events.length;
        trackHasData = true;
      }
      if (step.autoX !== null || step.autoY !== null) {
        autoSteps++;
        trackHasData = true;
      }
    }
    if (trackHasData) activeTracks++;
  }
  return { activeTracks, totalEvents, autoSteps };
}

function drawSampleWaveform(buffer, color = '#67e8f9', isPreviewing = false) {
  const canvas = document.getElementById('leftSampleWaveform');
  if (!canvas) return;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;

  const w = canvas.width;
  const h = canvas.height;
  const mid = h / 2;

  ctx.fillStyle = '#060911';
  ctx.fillRect(0, 0, w, h);

  // Subtle horizontal center reference line
  ctx.strokeStyle = 'rgba(148, 163, 184, 0.22)';
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(0, mid);
  ctx.lineTo(w, mid);
  ctx.stroke();

  if (!buffer || typeof buffer.getChannelData !== 'function' || !buffer.length) {
    ctx.setLineDash([4, 4]);
    ctx.strokeStyle = 'rgba(148, 163, 184, 0.35)';
    ctx.beginPath();
    ctx.moveTo(8, mid);
    ctx.lineTo(w - 8, mid);
    ctx.stroke();
    ctx.setLineDash([]);
    return;
  }

  const data = buffer.getChannelData(0);
  const bars = Math.min(140, Math.floor(w / 2));
  const samplesPerBar = Math.max(1, Math.floor(data.length / bars));
  const barWidth = w / bars;

  ctx.fillStyle = isPreviewing ? '#34d399' : color;
  for (let i = 0; i < bars; i++) {
    const start = i * samplesPerBar;
    const end = Math.min(data.length, start + samplesPerBar);
    let peak = 0;
    const step = Math.max(1, Math.floor((end - start) / 24));
    for (let j = start; j < end; j += step) {
      const v = Math.abs(data[j]);
      if (v > peak) peak = v;
    }
    const barH = Math.max(2, Math.round(peak * (h - 8)));
    const x = Math.floor(i * barWidth);
    ctx.fillRect(x, Math.round(mid - barH / 2), Math.max(1, Math.floor(barWidth - 1)), barH);
  }
}

function buildSceneOverviewHtml(sceneIndex, { compact = false, showPlayhead = false } = {}) {
  const scene = state.scenes[sceneIndex];
  if (!scene) return '';
  let rowsHtml = '';
  for (let t = 0; t < TRACK_COUNT; t++) {
    const isActiveTrk = t === state.activeTrack;
    const trk = state.tracks[t];
    let cells = '';
    for (let s = 0; s < STEP_COUNT; s++) {
      const step = migrateStep(scene[t][s], s);
      const count = step.events.length;
      const hasAuto = step.autoX !== null || step.autoY !== null;
      const isPlayhead = showPlayhead && state.isPlaying && state.currentStep === s;
      const isSelStep = !compact && isActiveTrk && state.sequencerUI.selectedStep === s;

      let bg = (s % 4 === 0) ? 'bg-zinc-700/80' : 'bg-zinc-800/80';
      if (count > 1) {
        bg = 'bg-amber-400';
      } else if (count === 1) {
        bg = isActiveTrk ? 'bg-[#d93829]' : 'bg-emerald-400/85';
      } else if (hasAuto) {
        bg = 'bg-cyan-500/50';
      }

      const ring = isPlayhead
        ? 'ring-1 ring-cyan-300'
        : (isSelStep ? 'ring-1 ring-amber-300' : '');

      cells += `<span class="h-[7px] rounded-[2px] ${bg} ${ring}"></span>`;
    }
    const trkLabelColor = trk.muted
      ? 'text-red-400'
      : (isActiveTrk ? 'text-amber-300 font-extrabold' : 'text-zinc-500');
    rowsHtml += `
      <div class="flex items-center gap-1.5 leading-none">
        <span class="text-[8px] w-4 shrink-0 ${trkLabelColor}">T${t + 1}</span>
        <div class="grid grid-cols-16 gap-0.5 flex-1" style="grid-template-columns: repeat(16, minmax(0, 1fr));">${cells}</div>
      </div>
    `;
  }
  return rowsHtml;
}

function renderLeftSamplerContext(panel) {
  const ui = state.samplerUI;
  const loadedCount = getLoadedCount();
  const loadedStr = String(loadedCount).padStart(2, '0');
  const slotIdx = ui.overlayMode ? ui.targetSlot : state.selectedSlot;
  const slot = state.soundbank[slotIdx];
  const slotNum = formatSlotNumber(slotIdx);
  const activeTrk = state.tracks[state.activeTrack];
  const toneColors = {
    neutral: 'text-zinc-300 border-zinc-700/80 bg-zinc-900/70',
    success: 'text-emerald-300 border-emerald-500/50 bg-emerald-950/50',
    warn: 'text-amber-300 border-amber-500/50 bg-amber-950/40',
    error: 'text-red-300 border-red-500/60 bg-red-950/60'
  };
  const fbClass = toneColors[ui.feedbackTone] || toneColors.neutral;

  if (ui.overlayMode === 'record') {
    const statusMap = {
      requesting: { title: 'REQUESTING MICROPHONE...', sub: 'Allow microphone permission on device', color: 'text-amber-300', dot: 'bg-amber-400 animate-pulse' },
      recording: { title: '● RECORDING LIVE', sub: 'Use RIGHT control: ■ STOP & SAVE or CANCEL', color: 'text-red-400', dot: 'bg-red-500 rec-blink' },
      stopping: { title: 'STOPPING CAPTURE...', sub: 'Releasing microphone & decoding audio', color: 'text-cyan-300', dot: 'bg-cyan-400 animate-pulse' }
    };
    const st = statusMap[ui.recordStatus] || statusMap.recording;
    panel.innerHTML = `
      <div class="flex items-center justify-between text-[10px] border-b border-zinc-800 pb-1">
        <span class="font-extrabold text-amber-300">SAMPLER // MIC CAPTURE</span>
        <span class="text-zinc-400">TARGET SLOT ${slotNum}</span>
      </div>
      <div class="my-auto bg-black/60 border border-red-500/40 rounded-lg p-3 flex flex-col gap-2">
        <div class="flex items-center justify-between">
          <div class="flex items-center gap-2">
            <span class="w-2.5 h-2.5 rounded-full ${st.dot}"></span>
            <span class="text-xs font-extrabold tracking-wider ${st.color}">${st.title}</span>
          </div>
          <span id="leftRecordTimer" class="text-2xl font-extrabold text-amber-300 tabular-nums">${formatRecordTimer(ui.recordElapsedMs)}</span>
        </div>
        <div class="text-[10px] text-zinc-300">${st.sub}</div>
      </div>
      <div class="text-[9px] px-2 py-1 rounded border ${fbClass} truncate">${escHtml(ui.feedbackText)}</div>
    `;
    return;
  }

  if (ui.overlayMode === 'decoding') {
    const fileNote = ui.decodingFileName ? `FILE: ${escHtml(ui.decodingFileName)}` : 'DECODING CAPTURED AUDIO';
    panel.innerHTML = `
      <div class="flex items-center justify-between text-[10px] border-b border-zinc-800 pb-1">
        <span class="font-extrabold text-cyan-300">SAMPLER // PROCESSING</span>
        <span class="text-zinc-400">SLOT ${slotNum}</span>
      </div>
      <div class="my-auto bg-black/60 border border-cyan-500/40 rounded-lg p-3 text-center flex flex-col gap-1.5">
        <div class="text-xs font-extrabold text-cyan-300 tracking-wider animate-pulse">DECODING AUDIO BUFFER...</div>
        <div class="text-[10px] text-zinc-300 truncate">${fileNote}</div>
        <div class="text-[9px] text-zinc-500">Validating real audio buffer into bank (${loadedStr}/19)</div>
      </div>
      <div class="text-[9px] px-2 py-1 rounded border ${fbClass} truncate">${escHtml(ui.feedbackText)}</div>
    `;
    return;
  }

  if (ui.overlayMode === 'clear' && slot && slot.loaded) {
    const refTracks = getTracksForSlot(state.tracks, slotIdx);
    const affectedText = refTracks.length > 0
      ? `UNASSIGNS TRACKS: ${refTracks.map(t => `T${t + 1}`).join(', ')}`
      : 'NO TRACKS CURRENTLY ASSIGNED TO THIS SLOT';
    panel.innerHTML = `
      <div class="flex items-center justify-between text-[10px] border-b border-red-500/40 pb-1">
        <span class="font-extrabold text-red-400">⚠ DESTRUCTIVE WARNING // CLEAR SLOT ${slotNum}</span>
        <span class="text-zinc-400">CONFIRM ON RIGHT</span>
      </div>
      <div class="my-auto bg-red-950/55 border border-red-500/70 rounded-lg p-2.5 flex flex-col gap-1.5">
        <div class="text-xs font-extrabold text-white truncate">S${slotNum}: "${escHtml(slot.name)}" (${formatDuration(slot.duration)})</div>
        <div class="text-[10px] font-bold text-amber-300">${affectedText}</div>
        <div class="text-[9px] text-red-200/90">Other soundbank slots remain intact. Tap CONFIRM CLEAR or CANCEL on the right surface.</div>
      </div>
      <div class="text-[9px] px-2 py-1 rounded border ${fbClass} truncate">${escHtml(ui.feedbackText)}</div>
    `;
    return;
  }

  if (ui.overlayMode === 'assign' && slot && slot.loaded) {
    let trackCells = '';
    state.tracks.forEach((trk, idx) => {
      const isSame = trk.assignedSlot === slotIdx;
      const hasOther = trk.assignedSlot !== null && trk.assignedSlot !== slotIdx;
      const code = trk.assignedSlot !== null ? `S${formatSlotNumber(trk.assignedSlot)}` : '--';
      const boxCls = isSame
        ? 'bg-emerald-950/70 border-emerald-400 text-emerald-200'
        : (hasOther ? 'bg-amber-950/50 border-amber-400/60 text-amber-200' : 'bg-zinc-900 border-zinc-700 text-zinc-400');
      trackCells += `
        <div class="rounded border px-1 py-1 text-center ${boxCls}">
          <div class="text-[9px] font-extrabold">T${trk.id}</div>
          <div class="text-[8px]">${code}</div>
        </div>
      `;
    });
    panel.innerHTML = `
      <div class="flex items-center justify-between text-[10px] border-b border-blue-500/40 pb-1">
        <span class="font-extrabold text-cyan-300">ASSIGN S${slotNum} → SELECT TRACK ON RIGHT</span>
        <span class="text-zinc-400">T1–T7</span>
      </div>
      <div class="my-auto flex flex-col gap-2">
        <div class="text-[11px] font-bold text-white truncate">"${escHtml(slot.name)}" (${formatDuration(slot.duration)})</div>
        <div class="grid grid-cols-7 gap-1">${trackCells}</div>
        <div class="text-[9px] text-zinc-400">Green = already assigned · Amber = replaces existing track sample.</div>
      </div>
      <div class="text-[9px] px-2 py-1 rounded border ${fbClass} truncate">${escHtml(ui.feedbackText)}</div>
    `;
    return;
  }

  // Acquire prompt OR Idle Slot Detail (Empty vs Loaded + Waveform)
  const isLoaded = Boolean(slot && slot.loaded && slot.buffer);
  const isPreviewing = ui.previewSlot === slotIdx;
  const routingHint = activeTrk.assignedSlot === null
    ? `AUTO-ASSIGN: T${activeTrk.id} IS EMPTY → NEW SAMPLE ASSIGNS TO T${activeTrk.id}`
    : `HYBRID ROUTING: T${activeTrk.id} KEEPS S${formatSlotNumber(activeTrk.assignedSlot)} (USE ASSIGN TO ROUTE)`;

  if (isLoaded) {
    const assignedTracks = getTracksForSlot(state.tracks, slotIdx);
    const trackText = assignedTracks.length > 0
      ? assignedTracks.map(t => `T${t + 1}`).join(', ')
      : 'UNASSIGNED';
    const srcTag = slot.sourceType === 'record' ? 'MIC' : 'FILE';
    const srKhz = slot.sampleRate ? `${(slot.sampleRate / 1000).toFixed(1)}kHz` : 'PCM';
    const chTag = slot.channels === 2 ? 'STEREO' : 'MONO';

    panel.innerHTML = `
      <div class="flex items-center justify-between text-[10px] border-b border-zinc-800 pb-1 gap-2">
        <span class="font-extrabold text-emerald-300 truncate">SLOT ${slotNum} // ${escHtml(slot.name)}</span>
        <span class="text-[9px] px-1.5 py-0.5 rounded ${isPreviewing ? 'bg-emerald-500 text-black font-extrabold' : 'bg-zinc-800 text-amber-300 font-bold'} shrink-0">
          ${isPreviewing ? '▶ PREVIEWING' : `${formatDuration(slot.duration)} · ${srcTag}`}
        </span>
      </div>
      <div class="flex flex-col gap-1.5 my-1">
        <canvas id="leftSampleWaveform" width="320" height="54"></canvas>
        <div class="grid grid-cols-3 gap-1.5 text-[9px]">
          <div class="bg-black/50 border border-zinc-800 rounded px-1.5 py-1">
            <div class="text-zinc-500">ASSIGNED</div>
            <div class="font-bold text-amber-300 truncate">${trackText}</div>
          </div>
          <div class="bg-black/50 border border-zinc-800 rounded px-1.5 py-1">
            <div class="text-zinc-500">FORMAT</div>
            <div class="font-bold text-cyan-300 truncate">${srKhz} · ${chTag}</div>
          </div>
          <div class="bg-black/50 border border-zinc-800 rounded px-1.5 py-1">
            <div class="text-zinc-500">BANK FILL</div>
            <div class="font-bold text-emerald-300">${loadedStr}/19</div>
          </div>
        </div>
      </div>
      <div class="text-[9px] px-2 py-1 rounded border ${fbClass} truncate">${escHtml(ui.feedbackText)}</div>
    `;
    drawSampleWaveform(slot.buffer, slot.color || '#67e8f9', isPreviewing);
  } else {
    const acquireTitle = ui.overlayMode === 'acquire'
      ? `SLOT ${slotNum} // READY FOR RECORD OR IMPORT`
      : `SLOT ${slotNum} // EMPTY (${loadedStr}/19)`;
    const acquireBanner = ui.overlayMode === 'acquire'
      ? 'TAP ● RECORD MIC OR ↑ IMPORT FILE ON RIGHT CONTROL SURFACE'
      : 'TAP SLOT OR + REC / IMPORT ON RIGHT TO ACQUIRE USER AUDIO';

    panel.innerHTML = `
      <div class="flex items-center justify-between text-[10px] border-b border-zinc-800 pb-1 gap-2">
        <span class="font-extrabold text-amber-300 truncate">${acquireTitle}</span>
        <span class="text-[9px] text-zinc-400 shrink-0">BANK ${loadedStr}/19</span>
      </div>
      <div class="flex flex-col gap-1.5 my-1">
        <canvas id="leftSampleWaveform" width="320" height="54"></canvas>
        <div class="bg-black/55 border ${ui.overlayMode === 'acquire' ? 'border-amber-400/60' : 'border-zinc-800'} rounded px-2 py-1.5 flex flex-col gap-0.5">
          <div class="text-[10px] font-bold text-white truncate">${acquireBanner}</div>
          <div class="text-[9px] text-cyan-300 truncate">${routingHint}</div>
        </div>
      </div>
      <div class="text-[9px] px-2 py-1 rounded border ${fbClass} truncate">${escHtml(ui.feedbackText)}</div>
    `;
    drawSampleWaveform(null);
  }
}

function renderLeftChordMatiKContext(panel) {
  const cm = state.chordmatik;
  const trk = state.tracks[state.activeTrack];
  const slot = trk && trk.assignedSlot !== null ? state.soundbank[trk.assignedSlot] : null;
  const hasSample = Boolean(slot && slot.loaded && slot.buffer);
  const scale = getScale(cm.scaleMode);
  const rootName = ROOT_NOTES[normalizeRootIndex(cm.rootIndex)].name;
  const isMono = trk && trk.voiceMode === 'MONO';

  let modPills = '';
  for (const mod of MODIFIER_IDS) {
    const active = Boolean(cm.modifiers[mod]);
    const monoOverride = mod === 'STRUM' && isMono;
    const cls = monoOverride
      ? 'bg-cyan-950/60 border-cyan-500/50 text-cyan-300'
      : (active ? 'bg-amber-400/20 border-amber-300 text-amber-200 font-extrabold' : 'bg-zinc-900/80 border-zinc-800 text-zinc-500');
    const tag = monoOverride ? 'ARP' : (active ? 'ON' : 'OFF');
    modPills += `
      <div class="rounded border px-1.5 py-1 text-center ${cls}">
        <div class="text-[9px] font-bold">${mod}</div>
        <div class="text-[8px]">${tag}</div>
      </div>
    `;
  }

  let engineLine = '';
  let engineCls = 'border-zinc-700 bg-zinc-900/70 text-zinc-300';
  if (!state.audioEnabled) {
    engineLine = `MASTER AUDIO OFF · TRK ${trk.id} SILENT`;
    engineCls = 'border-zinc-700 bg-zinc-900/80 text-zinc-400';
  } else if (trk.muted) {
    engineLine = `TRK ${trk.id} MUTED (SILENT) · TAP T${trk.id} ON RIGHT TO UNMUTE`;
    engineCls = 'border-red-500/60 bg-red-950/60 text-red-300 font-bold';
  } else if (!hasSample) {
    engineLine = `TRK ${trk.id} UNASSIGNED (SILENT) · ASSIGN USER SAMPLE IN 01.SAMPLER`;
    engineCls = 'border-amber-500/50 bg-amber-950/45 text-amber-300 font-bold';
  } else {
    const modeSummary = `${isMono ? 'MONO 1/8 ARP' : 'POLY (8-V)'} · ${trk.playbackMode === 'GATE' ? 'GATE' : '1-SHOT'} · TAPE C4`;
    engineLine = `S${formatSlotNumber(trk.assignedSlot)} "${slot.name}" · ${modeSummary}`;
    engineCls = 'border-emerald-500/50 bg-emerald-950/45 text-emerald-300 font-bold';
  }

  panel.innerHTML = `
    <div class="flex items-center justify-between text-[10px] border-b border-zinc-800 pb-1">
      <span class="font-extrabold text-cyan-300">CHORDMATIK // ENGINE READOUT</span>
      <span class="text-amber-300 font-bold">${cm.subMode} · OCT ${cm.octave}</span>
    </div>

    <div class="grid grid-cols-3 gap-1.5 my-1">
      <div class="bg-black/55 border border-zinc-800 rounded px-2 py-1.5">
        <div class="text-[8px] text-zinc-500">KEY / SCALE</div>
        <div class="text-xs font-extrabold text-white truncate">${rootName} ${scale.shortLabel}</div>
      </div>
      <div class="bg-black/55 border border-zinc-800 rounded px-2 py-1.5">
        <div class="text-[8px] text-zinc-500">LAST VOICING</div>
        <div class="text-xs font-extrabold text-amber-300 truncate">${escHtml(cm.lastVoicingName)}</div>
      </div>
      <div class="bg-black/55 border border-zinc-800 rounded px-2 py-1.5">
        <div class="text-[8px] text-zinc-500">${isMono ? 'MONO ARP' : 'STRUM RATE'}</div>
        <div class="text-xs font-extrabold ${isMono ? 'text-cyan-300' : 'text-orange-300'}">${isMono ? 'UP 1/8' : `${cm.strumMs}ms`}</div>
      </div>
    </div>

    <div class="flex flex-col gap-1">
      <div class="flex items-center justify-between text-[8px] text-zinc-400">
        <span>ACTIVE MODIFIERS</span>
        <span>TRACK T${trk.id}: ${trk.playbackMode === 'GATE' ? 'GATE' : '1-SHOT'} / ${trk.voiceMode}</span>
      </div>
      <div class="grid grid-cols-4 gap-1.5">${modPills}</div>
    </div>

    <div class="text-[9px] px-2 py-1.5 rounded border ${engineCls} truncate">${escHtml(engineLine)}</div>
  `;
}

function renderLeftSequencerContext(panel) {
  const ui = state.sequencerUI;
  const curScn = state.currentScene;
  const curStr = String(curScn + 1).padStart(2, '0');

  // Contextual State A: Copy Entire Scene preview + Overwrite Warning on LEFT display
  if (ui.copyOverlayOpen) {
    const dest = ((ui.copyDestScene % 64) + 64) % 64;
    const destStr = String(dest + 1).padStart(2, '0');
    const srcInfo = summarizeScene(curScn);
    const destInfo = summarizeScene(dest);
    const sameScene = dest === curScn;
    const destEmpty = isSceneEmpty(state.scenes[dest]);

    let bannerCls = 'bg-emerald-950/60 border-emerald-500/60 text-emerald-300';
    let bannerMsg = `SAFE TO COPY · SCN ${destStr} IS EMPTY`;
    if (sameScene) {
      bannerCls = 'bg-zinc-900 border-zinc-700 text-zinc-400';
      bannerMsg = `SELECT A DESTINATION DIFFERENT FROM SOURCE SCN ${curStr}`;
    } else if (!destEmpty) {
      bannerCls = 'bg-red-950/75 border-red-500/80 text-red-300';
      bannerMsg = `⚠ OVERWRITE WARNING: SCN ${destStr} HAS ${destInfo.totalEvents} EVENTS / ${destInfo.autoSteps} AUTO`;
    }

    panel.innerHTML = `
      <div class="flex items-center justify-between text-[10px] border-b border-blue-500/50 pb-1">
        <span class="font-extrabold text-cyan-300">COPY ENTIRE SCENE // ALL 7 TRACKS</span>
        <span class="text-amber-300 font-bold">SCN ${curStr} → SCN ${destStr}</span>
      </div>

      <div class="grid grid-cols-2 gap-2 my-1">
        <div class="bg-black/55 border border-zinc-800 rounded p-1.5">
          <div class="text-[8px] text-amber-300 font-bold">SOURCE: SCN ${curStr}</div>
          <div class="text-[9px] text-zinc-300 mt-0.5">${srcInfo.activeTracks}/7 TRKS · ${srcInfo.totalEvents} EV · ${srcInfo.autoSteps} AUTO</div>
        </div>
        <div class="bg-black/55 border ${!sameScene && !destEmpty ? 'border-red-500/60' : 'border-zinc-800'} rounded p-1.5">
          <div class="text-[8px] ${!sameScene && !destEmpty ? 'text-red-400' : 'text-cyan-300'} font-bold">DEST: SCN ${destStr}</div>
          <div class="text-[9px] text-zinc-300 mt-0.5">${destEmpty ? 'EMPTY SCENE' : `${destInfo.activeTracks}/7 TRKS · ${destInfo.totalEvents} EV · ${destInfo.autoSteps} AUTO`}</div>
        </div>
      </div>

      <div class="flex flex-col gap-0.5 bg-black/45 border border-zinc-800 rounded p-1.5">
        <div class="text-[8px] text-zinc-400 mb-0.5">DESTINATION SCN ${destStr} PREVIEW (7 TRACKS × 16 STEPS)</div>
        ${buildSceneOverviewHtml(dest, { compact: true, showPlayhead: false })}
      </div>

      <div class="text-[9px] px-2 py-1 rounded border font-extrabold ${bannerCls} truncate">${bannerMsg}</div>
    `;
    return;
  }

  // Contextual State B: Scene Overview (Active or Prospective Queued Scene) + Selected Step / Note Detail
  const overviewSceneIdx = state.queuedScene !== null ? state.queuedScene : curScn;
  const overviewStr = String(overviewSceneIdx + 1).padStart(2, '0');
  const overviewInfo = summarizeScene(overviewSceneIdx);
  const overviewTitle = state.queuedScene !== null
    ? `QUEUED NEXT BAR → SCN ${overviewStr} (${overviewInfo.activeTracks}/7 TRKS)`
    : `SCENE ${curStr} OVERVIEW (${overviewInfo.activeTracks}/7 TRKS · ${overviewInfo.totalEvents} EV)`;

  const stepIdx = ui.selectedStep;
  const stepObj = migrateStep(state.scenes[curScn][state.activeTrack][stepIdx], stepIdx);
  const stepNum = String(stepIdx + 1).padStart(2, '0');

  let eventsHtml = '';
  if (stepObj.events.length === 0) {
    eventsHtml = `<div class="text-[9px] text-zinc-500 py-1">STEP ${stepNum} EMPTY · TAP STEP OR + ADD EVENT ON RIGHT</div>`;
  } else {
    const visibleEvents = stepObj.events.slice(0, 3);
    eventsHtml = visibleEvents.map((ev, idx) => {
      const isFocused = ui.detailOpen && (ui.selectedEventId === ev.id || (!ui.selectedEventId && idx === 0));
      const notesStr = ev.midiNotes.map(formatMidiNote).join('+');
      const offPct = Math.round(getSubStepOffset(ev.onsetStep) * 100);
      const durStr = ev.durationSteps.toFixed(2);
      return `
        <div class="flex items-center justify-between gap-1 text-[9px] px-1.5 py-0.5 rounded ${
          isFocused
            ? 'bg-amber-400/20 border border-amber-300/80 text-white font-bold'
            : 'bg-black/45 border border-zinc-800 text-zinc-300'
        }">
          <span class="truncate">${isFocused ? '▶ ' : ''}#${idx + 1} <strong class="text-cyan-300">${notesStr}</strong></span>
          <span class="shrink-0 text-[8px] text-amber-300 tabular-nums">+${offPct}% · ${durStr}st</span>
        </div>
      `;
    }).join('');
    if (stepObj.events.length > 3) {
      eventsHtml += `<div class="text-[8px] text-zinc-400 text-right">+${stepObj.events.length - 3} MORE EVENT(S) ON STEP ${stepNum}</div>`;
    }
  }

  const autoTag = (stepObj.autoX !== null || stepObj.autoY !== null)
    ? `XY(${stepObj.autoX?.toFixed(1) ?? '0'},${stepObj.autoY?.toFixed(1) ?? '0'})`
    : 'NO AUTO';

  panel.innerHTML = `
    <div class="flex items-center justify-between text-[9px] border-b border-zinc-800 pb-1 gap-1">
      <span class="font-extrabold ${state.queuedScene !== null ? 'text-cyan-300' : 'text-amber-300'} truncate">${overviewTitle}</span>
      <span class="text-zinc-400 shrink-0">${state.quantizeEnabled ? 'Q:ON' : 'Q:OFF'}</span>
    </div>

    <div class="flex flex-col gap-0.5 bg-black/45 border border-zinc-800 rounded p-1.5">
      ${buildSceneOverviewHtml(overviewSceneIdx, { compact: false, showPlayhead: state.queuedScene === null })}
    </div>

    <div class="flex flex-col gap-1 min-h-0">
      <div class="flex items-center justify-between text-[9px]">
        <span class="font-extrabold ${ui.detailOpen ? 'text-amber-300' : 'text-zinc-200'}">
          STEP ${stepNum} · TRK ${state.activeTrack + 1} (${stepObj.events.length} EV)${ui.detailOpen ? ' [DETAIL]' : ''}
        </span>
        <span class="text-[8px] text-emerald-400">${autoTag}</span>
      </div>
      <div class="flex flex-col gap-0.5">${eventsHtml}</div>
    </div>
  `;
}

function renderLeftMutateContext(panel) {
  const j = state.joystick;
  const autoCount = countTrackAutoSteps(state.currentScene, state.activeTrack);
  const steps = state.scenes[state.currentScene][state.activeTrack];
  const xStr = (j.x >= 0 ? '+' : '') + j.x.toFixed(2);
  const yStr = (j.y >= 0 ? '+' : '') + j.y.toFixed(2);

  let autoCells = '';
  for (let i = 0; i < STEP_COUNT; i++) {
    const hasAuto = steps[i].autoX !== null || steps[i].autoY !== null;
    const isPlayhead = state.isPlaying && state.currentStep === i;
    autoCells += `<span class="h-2.5 rounded-[2px] ${hasAuto ? 'bg-emerald-400' : 'bg-zinc-800'} ${isPlayhead ? 'ring-1 ring-cyan-300' : ''}"></span>`;
  }

  const maxRadarPx = 36;
  const dotX = (j.x * maxRadarPx).toFixed(1);
  const dotY = (-j.y * maxRadarPx).toFixed(1);

  panel.innerHTML = `
    <div class="flex items-center justify-between text-[10px] border-b border-zinc-800 pb-1">
      <span class="font-extrabold text-amber-300">MUTATOR // LIVE X/Y MONITOR</span>
      <span class="text-cyan-300 font-bold">${j.springReturn ? 'SPRING RETURN' : 'HOLD POSITION'}</span>
    </div>

    <div class="flex items-center gap-3 my-auto">
      <div class="xy-radar-screen">
        <div class="absolute inset-x-1 top-1/2 h-[1px] bg-cyan-400/25"></div>
        <div class="absolute inset-y-1 left-1/2 w-[1px] bg-cyan-400/25"></div>
        <div id="leftXyRadarDot" class="xy-radar-dot" style="transform: translate(${dotX}px, ${dotY}px);"></div>
      </div>

      <div class="flex-1 min-w-0 flex flex-col gap-1.5 text-[10px]">
        <div class="bg-black/55 border border-zinc-800 rounded px-2 py-1">
          <div class="text-[8px] text-zinc-500">COORDINATES</div>
          <div id="leftXyReadout" class="font-extrabold text-white tabular-nums">X:${xStr} Y:${yStr}</div>
        </div>
        <div class="bg-black/55 border border-cyan-500/30 rounded px-2 py-1">
          <div class="text-[8px] text-cyan-400">X-AXIS TARGET</div>
          <div class="font-bold text-white truncate">${escHtml(j.xTarget)}</div>
        </div>
        <div class="bg-black/55 border border-amber-500/30 rounded px-2 py-1">
          <div class="text-[8px] text-amber-300">Y-AXIS TARGET</div>
          <div class="font-bold text-white truncate">${escHtml(j.yTarget)}</div>
        </div>
      </div>
    </div>

    <div class="flex flex-col gap-1">
      <div class="flex items-center justify-between text-[8px] text-zinc-400">
        <span>TRK ${state.activeTrack + 1} · SCN ${String(state.currentScene + 1).padStart(2, '0')} AUTOMATION</span>
        <span class="text-emerald-400 font-bold">${autoCount}/16 STEPS</span>
      </div>
      <div class="grid gap-0.5" style="grid-template-columns: repeat(16, minmax(0, 1fr));">${autoCells}</div>
    </div>
  `;
}

export function renderLeftContextPanel() {
  const panel = document.getElementById('leftContextPanel');
  if (!panel) return;
  const modeName = DECK_MODES[state.modeIndex];

  if (modeName === 'SAMPLER') {
    renderLeftSamplerContext(panel);
  } else if (modeName === 'CHORDMATIK') {
    renderLeftChordMatiKContext(panel);
  } else if (modeName === 'SEQ') {
    renderLeftSequencerContext(panel);
  } else {
    renderLeftMutateContext(panel);
  }
}

/**
 * Lightweight 60fps X/Y visual update called during active joystick dragging
 * without rebuilding left-display DOM.
 */
export function syncLiveJoystickReadout(nx, ny) {
  const xStr = (nx >= 0 ? '+' : '') + nx.toFixed(2);
  const yStr = (ny >= 0 ? '+' : '') + ny.toFixed(2);

  const hudXy = document.getElementById('hudXyReadout');
  if (hudXy) hudXy.textContent = `${xStr} / ${yStr}`;

  const leftXy = document.getElementById('leftXyReadout');
  if (leftXy) leftXy.textContent = `X:${xStr} Y:${yStr}`;

  const radarDot = document.getElementById('leftXyRadarDot');
  if (radarDot) {
    const maxRadarPx = 36;
    radarDot.style.transform = `translate(${(nx * maxRadarPx).toFixed(1)}px, ${(-ny * maxRadarPx).toFixed(1)}px)`;
  }
}

/**
 * Lightweight recording timer tick update for Left Display.
 */
export function syncLeftRecordTimer(elapsedMs) {
  const el = document.getElementById('leftRecordTimer');
  if (el) {
    el.textContent = formatRecordTimer(elapsedMs);
  }
}

export function updateAllHUD() {
  const modeName = DECK_MODES[state.modeIndex];
  const loaded = getLoadedCount();
  const loadedStr = String(loaded).padStart(2, '0');
  const sceneStr = String(state.currentScene + 1).padStart(2, '0');
  const queuedStr = state.queuedScene !== null ? String(state.queuedScene + 1).padStart(2, '0') : null;
  const trk = state.tracks[state.activeTrack];
  const autoCount = countTrackAutoSteps(state.currentScene, state.activeTrack);

  const setText = (id, text) => {
    const el = document.getElementById(id);
    if (el) el.textContent = text;
  };

  setText('hudModeJp', JP_MODE_TITLES[modeName]);
  setText('hudModeLabel', MODE_DISPLAY_LABELS[modeName]);
  setText('deckJpTag', JP_MODE_TITLES[modeName]);

  if (modeName === 'SAMPLER') {
    setText('deckSubTag', loaded === 0 ? '00/19 EMPTY' : `${loadedStr}/19 SLOTS`);
  } else if (modeName === 'CHORDMATIK') {
    const scale = getScale(state.chordmatik.scaleMode);
    setText('deckSubTag', `${state.chordmatik.subMode} // ${ROOT_NOTES[state.chordmatik.rootIndex].name} ${scale.shortLabel}`);
  } else if (modeName === 'SEQ') {
    setText('deckSubTag', queuedStr ? `SCN ${sceneStr}→${queuedStr}` : `SCN ${sceneStr}/64`);
  } else {
    setText('deckSubTag', `AUTO ${autoCount}/16`);
  }

  setText('headerSceneDisplay', `${sceneStr}/64`);
  const queuedBadge = document.getElementById('headerSceneQueued');
  if (queuedBadge) {
    if (queuedStr) {
      queuedBadge.textContent = `→${queuedStr}`;
      queuedBadge.classList.remove('hidden');
    } else {
      queuedBadge.classList.add('hidden');
    }
  }

  // Global Left Queued-Scene Banner (visible across all modes when next-bar switch is queued)
  const leftQueuedBanner = document.getElementById('leftQueuedBanner');
  if (leftQueuedBanner) {
    if (queuedStr) {
      const qInfo = summarizeScene(state.queuedScene);
      setText('leftQueuedText', `QUEUED NEXT BAR: SCN ${sceneStr} → SCN ${queuedStr}`);
      setText('leftQueuedMeta', qInfo.totalEvents > 0 || qInfo.autoSteps > 0
        ? `${qInfo.activeTracks}/7 TRKS · ${qInfo.totalEvents} EV`
        : 'EMPTY SCENE');
      leftQueuedBanner.classList.remove('hidden');
    } else {
      leftQueuedBanner.classList.add('hidden');
    }
  }

  setText('hudSceneLabel', queuedStr ? `SCN ${sceneStr} → ${queuedStr}` : `SCN ${sceneStr}/64`);
  setText('headerBpmDisplay', String(state.bpm));
  setText('headerBankPill', `BANK ${loadedStr}/19`);

  // Passive Left Audio Indicator
  const leftAudioLed = document.getElementById('leftAudioLed');
  const leftAudioLabel = document.getElementById('leftAudioLabel');
  if (leftAudioLed && leftAudioLabel) {
    leftAudioLed.className = state.audioEnabled
      ? 'w-1.5 h-1.5 rounded-full bg-emerald-400'
      : 'w-1.5 h-1.5 rounded-full bg-zinc-600';
    leftAudioLabel.textContent = state.audioEnabled ? 'ON' : 'OFF';
    leftAudioLabel.className = state.audioEnabled
      ? 'text-[9px] font-bold text-emerald-300'
      : 'text-[9px] font-bold text-zinc-500';
  }

  const assignedSlotObj = trk.assignedSlot !== null ? state.soundbank[trk.assignedSlot] : null;
  const slotTag = assignedSlotObj && assignedSlotObj.loaded
    ? `S${formatSlotNumber(trk.assignedSlot)} ${assignedSlotObj.name}`
    : 'EMPTY';

  const hudTrackEl = document.getElementById('hudTrackLabel');
  if (hudTrackEl) {
    hudTrackEl.textContent = `TRK ${trk.id} [${trk.muted ? 'MUTE' : slotTag}]`;
    hudTrackEl.className = trk.muted
      ? 'text-[10px] font-bold text-red-400'
      : 'text-[10px] font-bold text-emerald-300';
  }

  setText('routingSummaryText', `BANK[${loadedStr}/19] → TRK ${trk.id} [${slotTag}]`);
  setText('autoStepCountLabel', `AUTO STEPS: ${autoCount}/16`);

  // Automation status badge on PS1 bezel + Right Joystick ring glow
  const hudAuto = document.getElementById('hudAutoStatus');
  const joyRing = document.getElementById('joystickRing');

  if (state.isPlaying && state.isRecording) {
    if (hudAuto) {
      hudAuto.textContent = 'AUTO: REC ●';
      hudAuto.className = 'px-2 py-0.5 rounded bg-red-950 border border-red-500 text-[9px] font-bold text-red-300 animate-pulse';
    }
    if (joyRing) joyRing.className = 'p-1 rounded-full border-2 border-red-500 shadow-[0_0_12px_rgba(239,68,68,0.6)]';
  } else if (state.isPlaying && autoCount > 0) {
    if (hudAuto) {
      hudAuto.textContent = `AUTO: PLAY (${autoCount})`;
      hudAuto.className = 'px-2 py-0.5 rounded bg-emerald-950 border border-emerald-500 text-[9px] font-bold text-emerald-300';
    }
    if (joyRing) joyRing.className = 'p-1 rounded-full border-2 border-emerald-400 shadow-[0_0_12px_rgba(52,211,153,0.5)]';
  } else if (autoCount > 0) {
    if (hudAuto) {
      hudAuto.textContent = `AUTO: ARMED (${autoCount})`;
      hudAuto.className = 'px-2 py-0.5 rounded bg-zinc-900 border border-emerald-500/50 text-[9px] font-bold text-emerald-400';
    }
    if (joyRing) joyRing.className = 'p-1 rounded-full border-2 border-emerald-500/60';
  } else {
    if (hudAuto) {
      hudAuto.textContent = 'AUTO: OFF';
      hudAuto.className = 'px-2 py-0.5 rounded bg-zinc-900 border border-zinc-700 text-[9px] font-bold text-zinc-400';
    }
    if (joyRing) joyRing.className = 'p-1 rounded-full border-2 border-zinc-600';
  }

  // Transport / Mic Capture / Sample Preview badge on PS1 screen
  const stateBadge = document.getElementById('hudStateBadge');
  if (stateBadge) {
    if (state.samplerUI.recordStatus === 'recording') {
      stateBadge.textContent = `● MIC REC // S${formatSlotNumber(state.samplerUI.targetSlot)}`;
      stateBadge.className = 'bg-red-600 text-white px-2 py-0.5 rounded font-bold tracking-wide animate-pulse';
    } else if (state.samplerUI.recordStatus === 'requesting') {
      stateBadge.textContent = 'MIC PERMISSION...';
      stateBadge.className = 'bg-amber-500 text-black px-2 py-0.5 rounded font-bold tracking-wide';
    } else if (state.samplerUI.previewSlot !== null) {
      stateBadge.textContent = `▶ PREVIEW // S${formatSlotNumber(state.samplerUI.previewSlot)}`;
      stateBadge.className = 'bg-[#2f80ed] text-white px-2 py-0.5 rounded font-bold tracking-wide';
    } else if (state.isRecording) {
      stateBadge.textContent = `● LIVE REC // STEP ${String(state.currentStep + 1).padStart(2, '0')}`;
      stateBadge.className = 'bg-red-600 text-white px-2 py-0.5 rounded font-bold tracking-wide animate-pulse';
    } else if (state.isPlaying) {
      stateBadge.textContent = `▶ STEP ${String(state.currentStep + 1).padStart(2, '0')}/16 // ${state.bpm}`;
      stateBadge.className = 'bg-emerald-600 text-white px-2 py-0.5 rounded font-bold tracking-wide';
    } else {
      stateBadge.textContent = `READY // ${state.bpm} BPM`;
      stateBadge.className = 'bg-[#d93829] text-white px-2 py-0.5 rounded font-bold tracking-wide';
    }
  }

  renderLeftContextPanel();
}

export function showChordCallout(label) {
  const banner = document.getElementById('hudCenterCallout');
  const txt = document.getElementById('hudChordBigText');
  if (!banner || !txt) return;
  txt.textContent = label;
  banner.classList.remove('hidden');
  clearTimeout(state.chordCalloutTimer);
  state.chordCalloutTimer = setTimeout(() => banner.classList.add('hidden'), 1000);
}

function animatePS1Display(nowMs) {
  if (!ps1Canvas || !ps1Ctx) return;

  const w = ps1Canvas.width;
  const h = ps1Canvas.height;
  const t = nowMs * 0.001;

  state.visualPulse *= 0.89;
  const jx = state.joystick.x;
  const jy = state.joystick.y;
  const joyMag = Math.min(1, Math.hypot(jx, jy));

  // 1. 90s Japanese PS1 Horizon Gradient
  const sky = ps1Ctx.createLinearGradient(0, 0, 0, h);
  if (state.isRecording || state.samplerUI.recordStatus === 'recording' || joyMag > 0.72) {
    sky.addColorStop(0, '#290808');
    sky.addColorStop(0.55, '#471010');
    sky.addColorStop(1, '#08090c');
  } else {
    sky.addColorStop(0, '#070f1f');
    sky.addColorStop(0.55, '#122747');
    sky.addColorStop(1, '#070a12');
  }
  ps1Ctx.fillStyle = sky;
  ps1Ctx.fillRect(0, 0, w, h);

  // 2. Retro Perspective Floor Grid
  ps1Ctx.strokeStyle = state.isPlaying ? 'rgba(56, 189, 248, 0.36)' : 'rgba(120, 155, 200, 0.22)';
  ps1Ctx.lineWidth = 1;
  const horizon = h * 0.56;
  const zScroll = (t * (state.isPlaying ? state.bpm / 45 : 0.35)) % 1;

  for (let i = -6; i <= 6; i++) {
    ps1Ctx.beginPath();
    ps1Ctx.moveTo(w / 2 + i * 11, horizon);
    ps1Ctx.lineTo(w / 2 + i * 52, h);
    ps1Ctx.stroke();
  }
  for (let r = 0; r < 6; r++) {
    const p = (r + zScroll) / 6;
    const y = Math.round(horizon + Math.pow(p, 1.7) * (h - horizon));
    ps1Ctx.beginPath();
    ps1Ctx.moveTo(0, y);
    ps1Ctx.lineTo(w, y);
    ps1Ctx.stroke();
  }

  // 3. 19-Slot Soundbank Orbit Ring (Wireframe for 0/19 empty, solid for loaded)
  const loadedCount = getLoadedCount();
  for (let i = 0; i < 19; i++) {
    const theta = (i / 19) * Math.PI * 2 + t * 0.6;
    const ox = Math.round(w / 2 + Math.cos(theta) * 85);
    const oy = Math.round(h / 2 + Math.sin(theta) * 24);
    const slot = state.soundbank[i];

    if (slot.loaded) {
      ps1Ctx.fillStyle = slot.color;
      ps1Ctx.fillRect(ox - 3, oy - 3, 6, 6);
      ps1Ctx.strokeStyle = '#ffffff';
      ps1Ctx.strokeRect(ox - 3, oy - 3, 6, 6);
    } else {
      ps1Ctx.strokeStyle = 'rgba(148, 163, 184, 0.36)';
      ps1Ctx.strokeRect(ox - 2, oy - 2, 4, 4);
    }
  }

  // 4. Low-Poly 3D Polyhedron warped in real time by X/Y Joystick & Automation
  rotY += 0.018 * (state.isPlaying ? 1.8 : 0.75) + jx * 0.045;
  const rotX = 0.35 + Math.sin(t * 1.2) * 0.16 + jy * 0.65;
  const meshScale = 34 + state.visualPulse * 11 + loadedCount * 0.35;

  const projected = POLY_VERTS.map((v, idx) => {
    let [x, y, z] = v;

    if (joyMag > 0.04) {
      x += Math.sin(t * 7 + idx * 1.7) * jx * 0.52;
      y += Math.cos(t * 6 + idx * 1.3) * jy * 0.48;
      z += Math.sin(t * 5 + idx) * joyMag * 0.32;
    }

    const cosY = Math.cos(rotY);
    const sinY = Math.sin(rotY);
    const x1 = x * cosY - z * sinY;
    const z1 = z * cosY + x * sinY;

    const cosX = Math.cos(rotX);
    const sinX = Math.sin(rotX);
    const y2 = y * cosX - z1 * sinX;
    const z2 = z1 * cosX + y * sinX;

    const fov = 4.2;
    const persp = fov / (fov + z2 + 2.2);
    const snap = joyMag > 0.6 ? 2.5 : 1.5;

    return {
      x: Math.round((w / 2 + x1 * meshScale * persp) / snap) * snap,
      y: Math.round((h / 2 - y2 * meshScale * persp) / snap) * snap,
      z: z2
    };
  });

  const sortedFaces = POLY_FACES.map(f => {
    const v0 = projected[f.v[0]];
    const v1 = projected[f.v[1]];
    const v2 = projected[f.v[2]];
    return { f, v0, v1, v2, z: (v0.z + v1.z + v2.z) / 3 };
  }).sort((a, b) => b.z - a.z);

  sortedFaces.forEach(({ f, v0, v1, v2, z }) => {
    const cross = (v1.x - v0.x) * (v2.y - v0.y) - (v1.y - v0.y) * (v2.x - v0.x);
    if (cross < 0) return;

    const shade = Math.max(0.35, Math.min(1.25, 0.95 - z * 0.25 + state.visualPulse * 0.3));
    const r = Math.min(255, Math.round(f.rgb[0] * shade));
    const g = Math.min(255, Math.round(f.rgb[1] * shade));
    const b = Math.min(255, Math.round(f.rgb[2] * shade));

    ps1Ctx.beginPath();
    ps1Ctx.moveTo(v0.x, v0.y);
    ps1Ctx.lineTo(v1.x, v1.y);
    ps1Ctx.lineTo(v2.x, v2.y);
    ps1Ctx.closePath();

    if (loadedCount === 0 && DECK_MODES[state.modeIndex] === 'SAMPLER') {
      ps1Ctx.fillStyle = `rgba(${r}, ${g}, ${b}, 0.22)`;
      ps1Ctx.fill();
      ps1Ctx.strokeStyle = `rgb(${r}, ${g}, ${b})`;
      ps1Ctx.lineWidth = 1;
      ps1Ctx.stroke();
    } else {
      ps1Ctx.fillStyle = `rgb(${r}, ${g}, ${b})`;
      ps1Ctx.fill();
      ps1Ctx.strokeStyle = 'rgba(10, 15, 28, 0.65)';
      ps1Ctx.lineWidth = 1;
      ps1Ctx.stroke();
    }
  });

  requestAnimationFrame(animatePS1Display);
}

export function startPS1Display() {
  ps1Canvas = document.getElementById('ps1Canvas');
  if (!ps1Canvas) return;
  ps1Ctx = ps1Canvas.getContext('2d');
  if (!ps1Ctx || rafRunning) return;
  rafRunning = true;
  requestAnimationFrame(animatePS1Display);
}
