/**
 * MiniMatik — Global HUD Synchronization, Left Contextual Display & PS1 Renderer
 *
 * Strictly read-only display engine for the LEFT DISPLAY (SEE & UNDERSTAND).
 * Renders passive HUD readouts, mode-reactive contextual panels (waveform,
 * scene overview, Note Detail event list, Copy Scene preview/warnings,
 * ChordMatiK status, Mutator 2D X/Y radar), and the Canvas 2D PS1 polyhedron.
 *
 * Performance architecture:
 * - Static HUD elements are cached and updated via change-guarded setters to
 *   prevent redundant style invalidation and Tailwind Play CDN observer churn.
 * - Each contextual left-panel view is mounted once per view key and updated
 *   incrementally through direct element references (zero innerHTML thrashing
 *   during playback, live recording, joystick movement, or slider drags).
 * - Sequencer visual steps use the lightweight updateVisualStepHUD() path that
 *   touches only the playhead badge and the changed playhead column/cells.
 * - Sample peak waveforms are cached and redrawn only when slot buffer, color,
 *   or preview state actually changes.
 * - PS1 Canvas 2D caches sky gradients, reuses pre-allocated vertex/face buffers,
 *   normalizes motion with delta time, and caps refresh at ~60fps for 120Hz iPads.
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
  SCENE_COUNT,
  STEP_COUNT,
  TRACK_COUNT,
  getBarDurationSec,
  migrateStep,
  getSubStepOffset,
  formatMidiNote,
  isSceneEmpty
} from './sequencer-model.js';
import {
  stepHasAutomation,
  getTrackAutomationPoints,
  countTrackAutoPoints
} from './mutate-automation.js';
import { formatDspReadout } from './track-dsp-engine.js';
import {
  getSceneReferences,
  getUndoSummary,
  formatSceneCode
} from './scene-song-model.js';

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

const TONE_COLORS = {
  neutral: 'text-zinc-300 border-zinc-700/80 bg-zinc-900/70',
  success: 'text-emerald-300 border-emerald-500/50 bg-emerald-950/50',
  warn: 'text-amber-300 border-amber-500/50 bg-amber-950/40',
  error: 'text-red-300 border-red-500/60 bg-red-950/60'
};

// Pre-allocated PS1 projection buffers (zero per-frame allocations)
const projectedVerts = POLY_VERTS.map(() => ({ x: 0, y: 0, z: 0 }));
const sortedFaces = POLY_FACES.map(f => ({ f, v0: null, v1: null, v2: null, z: 0 }));

let rotY = 0;
let ps1Canvas = null;
let ps1Ctx = null;
let skyNormalGrad = null;
let skyAlertGrad = null;
let skyGradHeight = 0;
let rafRunning = false;
let lastRafTimestamp = 0;
let cachedLoadedCount = 0;

// Cached static DOM elements by ID
const domCache = new Map();

// Persistent Left Context Panel view state
let activePanelKey = null;
let panelRefs = null;
let lastWaveformCanvas = null;
let lastWaveformBuffer = undefined;
let lastWaveformColor = null;
let lastWaveformPreviewing = null;
let lastOverviewPlayhead = -1;
let lastMutatePlayhead = -1;

// Passive PS1 Mutator 2D radar state (pre-allocated, zero per-frame heap churn)
const RADAR_TRAIL_LEN = 14;
const radarTrail = Array.from({ length: RADAR_TRAIL_LEN }, () => ({ x: 0, y: 0 }));
let radarTrailHead = 0;
let radarTrailTrack = -1;
let radarTrailScene = -1;
let radarCachedCanvas = null;
let radarCachedCtx = null;

// Optional read-only visual replay hooks wired from js/app.js
let getActiveTrackEffectiveXYCb = null;
let onReplayVisualXYCb = null;

function getEl(id) {
  let el = domCache.get(id);
  if (el && el.isConnected) return el;
  el = document.getElementById(id);
  if (el) {
    domCache.set(id, el);
  } else {
    domCache.delete(id);
  }
  return el;
}

function setText(el, text) {
  if (!el) return;
  const str = String(text);
  if (el.firstChild && el.firstChild.nodeType === 3 && el.childNodes.length === 1) {
    if (el.firstChild.nodeValue !== str) {
      el.firstChild.nodeValue = str;
    }
  } else if (el.textContent !== str) {
    el.textContent = str;
  }
}

function setTextById(id, text) {
  setText(getEl(id), text);
}

function setClass(el, cls) {
  if (!el) return;
  if (el.className !== cls) {
    el.className = cls;
  }
}

function setHidden(el, hidden) {
  if (!el) return;
  const hasHidden = el.classList.contains('hidden');
  if (hasHidden !== hidden) {
    el.classList.toggle('hidden', hidden);
  }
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
    const trackSteps = scene[t];
    for (let s = 0; s < STEP_COUNT; s++) {
      const step = migrateStep(trackSteps[s], s);
      if (step.events.length > 0) {
        totalEvents += step.events.length;
        trackHasData = true;
      }
      if (stepHasAutomation(step)) {
        autoSteps++;
        trackHasData = true;
      }
    }
    if (trackHasData) activeTracks++;
  }
  return { activeTracks, totalEvents, autoSteps };
}

function drawSampleWaveform(canvas, buffer, color = '#67e8f9', isPreviewing = false) {
  if (!canvas) return;
  if (
    canvas === lastWaveformCanvas &&
    buffer === lastWaveformBuffer &&
    color === lastWaveformColor &&
    isPreviewing === lastWaveformPreviewing
  ) {
    return;
  }

  const ctx = canvas.getContext('2d');
  if (!ctx) return;

  lastWaveformCanvas = canvas;
  lastWaveformBuffer = buffer;
  lastWaveformColor = color;
  lastWaveformPreviewing = isPreviewing;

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

function createSceneOverviewGridDom(container) {
  container.classList.add('overview-grid-host');
  container.dataset.playheadStep = '-1';
  const trkLabels = [];
  const cells = [];

  for (let t = 0; t < TRACK_COUNT; t++) {
    const row = document.createElement('div');
    row.className = 'flex items-center gap-1.5 leading-none';

    const lbl = document.createElement('span');
    lbl.className = 'text-[8px] w-4 shrink-0 text-zinc-500';
    lbl.textContent = `T${t + 1}`;
    row.appendChild(lbl);
    trkLabels.push(lbl);

    const grid = document.createElement('div');
    grid.className = 'grid grid-cols-16 gap-0.5 flex-1';
    grid.style.gridTemplateColumns = 'repeat(16, minmax(0, 1fr))';

    const rowCells = [];
    for (let s = 0; s < STEP_COUNT; s++) {
      const cell = document.createElement('span');
      cell.dataset.step = String(s);
      cell.className = 'overview-cell h-[7px] rounded-[2px] bg-zinc-800/80';
      grid.appendChild(cell);
      rowCells.push(cell);
    }
    cells.push(rowCells);

    row.appendChild(grid);
    container.appendChild(row);
  }

  return { container, trkLabels, cells };
}

function setGridPlayheadStep(gridRefs, stepIdx) {
  if (!gridRefs || !gridRefs.container) return;
  const val = (typeof stepIdx === 'number' && stepIdx >= 0) ? String(stepIdx) : '-1';
  if (gridRefs.container.dataset.playheadStep !== val) {
    gridRefs.container.dataset.playheadStep = val;
  }
}

function computeOverviewCellClass(scene, t, s, { compact }) {
  const step = migrateStep(scene[t][s], s);
  const count = step.events.length;
  const hasAuto = stepHasAutomation(step);
  const isActiveTrk = t === state.activeTrack;
  const isSelStep = !compact && isActiveTrk && state.sequencerUI.selectedStep === s;

  let bg = (s % 4 === 0) ? 'bg-zinc-700/80' : 'bg-zinc-800/80';
  if (count > 1) {
    bg = 'bg-amber-400';
  } else if (count === 1) {
    bg = isActiveTrk ? 'bg-[#d93829]' : 'bg-emerald-400/85';
  } else if (hasAuto) {
    bg = 'bg-cyan-500/50';
  }

  if (isSelStep) return `overview-cell h-[7px] rounded-[2px] ${bg} ring-1 ring-amber-300`;
  return `overview-cell h-[7px] rounded-[2px] ${bg}`;
}

function syncSceneOverviewGrid(gridRefs, sceneIndex, { compact = false, showPlayhead = false } = {}) {
  const scene = state.scenes[sceneIndex];
  if (!scene || !gridRefs) return;

  for (let t = 0; t < TRACK_COUNT; t++) {
    const isActiveTrk = t === state.activeTrack;
    const trk = state.tracks[t];
    const trkLabelColor = trk.muted
      ? 'text-[8px] w-4 shrink-0 text-red-400'
      : (isActiveTrk ? 'text-[8px] w-4 shrink-0 text-amber-300 font-extrabold' : 'text-[8px] w-4 shrink-0 text-zinc-500');
    setClass(gridRefs.trkLabels[t], trkLabelColor);

    const rowCells = gridRefs.cells[t];
    for (let s = 0; s < STEP_COUNT; s++) {
      setClass(rowCells[s], computeOverviewCellClass(scene, t, s, { compact }));
    }
  }
  setGridPlayheadStep(gridRefs, showPlayhead && state.isPlaying ? state.currentStep : -1);
}

function resetPanelMount(panel, key) {
  activePanelKey = key;
  lastWaveformCanvas = null;
  lastWaveformBuffer = undefined;
  lastWaveformColor = null;
  lastWaveformPreviewing = null;
  lastOverviewPlayhead = -1;
  lastMutatePlayhead = -1;
  radarCachedCanvas = null;
  radarCachedCtx = null;
  domCache.delete('leftXyReadout');
  domCache.delete('leftXyRadarCanvas');
  domCache.delete('leftRecordTimer');
  panel.textContent = '';
}

function mountSamplerRecordView(panel) {
  resetPanelMount(panel, 'sampler:record');
  panel.innerHTML = `
    <div class="flex items-center justify-between text-[10px] border-b border-zinc-800 pb-1">
      <span class="font-extrabold text-amber-300">SAMPLER // MIC CAPTURE</span>
      <span data-ref="slotLabel" class="text-zinc-400"></span>
    </div>
    <div class="my-auto bg-black/60 border border-red-500/40 rounded-lg p-3 flex flex-col gap-2">
      <div class="flex items-center justify-between">
        <div class="flex items-center gap-2">
          <span data-ref="dot" class="w-2.5 h-2.5 rounded-full"></span>
          <span data-ref="title" class="text-xs font-extrabold tracking-wider"></span>
        </div>
        <span id="leftRecordTimer" data-ref="timer" class="text-2xl font-extrabold text-amber-300 tabular-nums"></span>
      </div>
      <div data-ref="sub" class="text-[10px] text-zinc-300"></div>
    </div>
    <div data-ref="feedback" class="text-[9px] px-2 py-1 rounded border truncate"></div>
  `;
  panelRefs = {
    slotLabel: panel.querySelector('[data-ref="slotLabel"]'),
    dot: panel.querySelector('[data-ref="dot"]'),
    title: panel.querySelector('[data-ref="title"]'),
    timer: panel.querySelector('[data-ref="timer"]'),
    sub: panel.querySelector('[data-ref="sub"]'),
    feedback: panel.querySelector('[data-ref="feedback"]')
  };
}

function mountSamplerDecodingView(panel) {
  resetPanelMount(panel, 'sampler:decoding');
  panel.innerHTML = `
    <div class="flex items-center justify-between text-[10px] border-b border-zinc-800 pb-1">
      <span class="font-extrabold text-cyan-300">SAMPLER // PROCESSING</span>
      <span data-ref="slotLabel" class="text-zinc-400"></span>
    </div>
    <div class="my-auto bg-black/60 border border-cyan-500/40 rounded-lg p-3 text-center flex flex-col gap-1.5">
      <div class="text-xs font-extrabold text-cyan-300 tracking-wider animate-pulse">DECODING AUDIO BUFFER...</div>
      <div data-ref="fileNote" class="text-[10px] text-zinc-300 truncate"></div>
      <div data-ref="bankNote" class="text-[9px] text-zinc-500"></div>
    </div>
    <div data-ref="feedback" class="text-[9px] px-2 py-1 rounded border truncate"></div>
  `;
  panelRefs = {
    slotLabel: panel.querySelector('[data-ref="slotLabel"]'),
    fileNote: panel.querySelector('[data-ref="fileNote"]'),
    bankNote: panel.querySelector('[data-ref="bankNote"]'),
    feedback: panel.querySelector('[data-ref="feedback"]')
  };
}

function mountSamplerClearView(panel) {
  resetPanelMount(panel, 'sampler:clear');
  panel.innerHTML = `
    <div class="flex items-center justify-between text-[10px] border-b border-red-500/40 pb-1">
      <span data-ref="title" class="font-extrabold text-red-400"></span>
      <span class="text-zinc-400">CONFIRM ON RIGHT</span>
    </div>
    <div class="my-auto bg-red-950/55 border border-red-500/70 rounded-lg p-2.5 flex flex-col gap-1.5">
      <div data-ref="slotInfo" class="text-xs font-extrabold text-white truncate"></div>
      <div data-ref="affectedText" class="text-[10px] font-bold text-amber-300"></div>
      <div class="text-[9px] text-red-200/90">Other soundbank slots remain intact. Tap CONFIRM CLEAR or CANCEL on the right surface.</div>
    </div>
    <div data-ref="feedback" class="text-[9px] px-2 py-1 rounded border truncate"></div>
  `;
  panelRefs = {
    title: panel.querySelector('[data-ref="title"]'),
    slotInfo: panel.querySelector('[data-ref="slotInfo"]'),
    affectedText: panel.querySelector('[data-ref="affectedText"]'),
    feedback: panel.querySelector('[data-ref="feedback"]')
  };
}

function mountSamplerAssignView(panel) {
  resetPanelMount(panel, 'sampler:assign');
  let trackCells = '';
  for (let t = 0; t < TRACK_COUNT; t++) {
    trackCells += `
      <div data-ref="trkBox-${t}" class="rounded border px-1 py-1 text-center">
        <div class="text-[9px] font-extrabold">T${t + 1}</div>
        <div data-ref="trkCode-${t}" class="text-[8px]">--</div>
      </div>
    `;
  }
  panel.innerHTML = `
    <div class="flex items-center justify-between text-[10px] border-b border-blue-500/40 pb-1">
      <span data-ref="title" class="font-extrabold text-cyan-300"></span>
      <span class="text-zinc-400">T1–T7</span>
    </div>
    <div class="my-auto flex flex-col gap-2">
      <div data-ref="slotInfo" class="text-[11px] font-bold text-white truncate"></div>
      <div class="grid grid-cols-7 gap-1">${trackCells}</div>
      <div class="text-[9px] text-zinc-400">Green = already assigned · Amber = replaces existing track sample.</div>
    </div>
    <div data-ref="feedback" class="text-[9px] px-2 py-1 rounded border truncate"></div>
  `;
  const trackBoxes = [];
  for (let t = 0; t < TRACK_COUNT; t++) {
    trackBoxes.push({
      box: panel.querySelector(`[data-ref="trkBox-${t}"]`),
      code: panel.querySelector(`[data-ref="trkCode-${t}"]`)
    });
  }
  panelRefs = {
    title: panel.querySelector('[data-ref="title"]'),
    slotInfo: panel.querySelector('[data-ref="slotInfo"]'),
    trackBoxes,
    feedback: panel.querySelector('[data-ref="feedback"]')
  };
}

function mountSamplerLoadedView(panel) {
  resetPanelMount(panel, 'sampler:loaded');
  panel.innerHTML = `
    <div class="flex items-center justify-between text-[10px] border-b border-zinc-800 pb-1 gap-2">
      <span data-ref="title" class="font-extrabold text-emerald-300 truncate"></span>
      <span data-ref="badge" class="text-[9px] px-1.5 py-0.5 rounded shrink-0"></span>
    </div>
    <div class="flex flex-col gap-1.5 my-1">
      <canvas id="leftSampleWaveform" width="320" height="54"></canvas>
      <div class="grid grid-cols-3 gap-1.5 text-[9px]">
        <div class="bg-black/50 border border-zinc-800 rounded px-1.5 py-1">
          <div class="text-zinc-500">ASSIGNED</div>
          <div data-ref="assigned" class="font-bold text-amber-300 truncate"></div>
        </div>
        <div class="bg-black/50 border border-zinc-800 rounded px-1.5 py-1">
          <div class="text-zinc-500">FORMAT</div>
          <div data-ref="format" class="font-bold text-cyan-300 truncate"></div>
        </div>
        <div class="bg-black/50 border border-zinc-800 rounded px-1.5 py-1">
          <div class="text-zinc-500">BANK FILL</div>
          <div data-ref="bankFill" class="font-bold text-emerald-300"></div>
        </div>
      </div>
    </div>
    <div data-ref="feedback" class="text-[9px] px-2 py-1 rounded border truncate"></div>
  `;
  panelRefs = {
    title: panel.querySelector('[data-ref="title"]'),
    badge: panel.querySelector('[data-ref="badge"]'),
    canvas: panel.querySelector('#leftSampleWaveform'),
    assigned: panel.querySelector('[data-ref="assigned"]'),
    format: panel.querySelector('[data-ref="format"]'),
    bankFill: panel.querySelector('[data-ref="bankFill"]'),
    feedback: panel.querySelector('[data-ref="feedback"]')
  };
}

function mountSamplerEmptyView(panel) {
  resetPanelMount(panel, 'sampler:empty');
  panel.innerHTML = `
    <div class="flex items-center justify-between text-[10px] border-b border-zinc-800 pb-1 gap-2">
      <span data-ref="title" class="font-extrabold text-amber-300 truncate"></span>
      <span data-ref="bank" class="text-[9px] text-zinc-400 shrink-0"></span>
    </div>
    <div class="flex flex-col gap-1.5 my-1">
      <canvas id="leftSampleWaveform" width="320" height="54"></canvas>
      <div data-ref="bannerBox" class="bg-black/55 border rounded px-2 py-1.5 flex flex-col gap-0.5">
        <div data-ref="bannerText" class="text-[10px] font-bold text-white truncate"></div>
        <div data-ref="routingHint" class="text-[9px] text-cyan-300 truncate"></div>
      </div>
    </div>
    <div data-ref="feedback" class="text-[9px] px-2 py-1 rounded border truncate"></div>
  `;
  panelRefs = {
    title: panel.querySelector('[data-ref="title"]'),
    bank: panel.querySelector('[data-ref="bank"]'),
    canvas: panel.querySelector('#leftSampleWaveform'),
    bannerBox: panel.querySelector('[data-ref="bannerBox"]'),
    bannerText: panel.querySelector('[data-ref="bannerText"]'),
    routingHint: panel.querySelector('[data-ref="routingHint"]'),
    feedback: panel.querySelector('[data-ref="feedback"]')
  };
}

function renderLeftSamplerContext(panel) {
  const ui = state.samplerUI;
  const loadedCount = cachedLoadedCount;
  const loadedStr = String(loadedCount).padStart(2, '0');
  const slotIdx = ui.overlayMode ? ui.targetSlot : state.selectedSlot;
  const slot = state.soundbank[slotIdx];
  const slotNum = formatSlotNumber(slotIdx);
  const activeTrk = state.tracks[state.activeTrack];
  const fbClass = `text-[9px] px-2 py-1 rounded border ${TONE_COLORS[ui.feedbackTone] || TONE_COLORS.neutral} truncate`;

  if (ui.overlayMode === 'record') {
    if (activePanelKey !== 'sampler:record') mountSamplerRecordView(panel);
    const statusMap = {
      requesting: { title: 'REQUESTING MICROPHONE...', sub: 'Allow microphone permission on device', color: 'text-amber-300', dot: 'bg-amber-400 animate-pulse' },
      recording: { title: '● RECORDING LIVE', sub: 'Use RIGHT control: ■ STOP & SAVE or CANCEL', color: 'text-red-400', dot: 'bg-red-500 rec-blink' },
      stopping: { title: 'STOPPING CAPTURE...', sub: 'Releasing microphone & decoding audio', color: 'text-cyan-300', dot: 'bg-cyan-400 animate-pulse' }
    };
    const st = statusMap[ui.recordStatus] || statusMap.recording;
    setText(panelRefs.slotLabel, `TARGET SLOT ${slotNum}`);
    setClass(panelRefs.dot, `w-2.5 h-2.5 rounded-full ${st.dot}`);
    setText(panelRefs.title, st.title);
    setClass(panelRefs.title, `text-xs font-extrabold tracking-wider ${st.color}`);
    setText(panelRefs.timer, formatRecordTimer(ui.recordElapsedMs));
    setText(panelRefs.sub, st.sub);
    setClass(panelRefs.feedback, fbClass);
    setText(panelRefs.feedback, ui.feedbackText);
    return;
  }

  if (ui.overlayMode === 'decoding') {
    if (activePanelKey !== 'sampler:decoding') mountSamplerDecodingView(panel);
    setText(panelRefs.slotLabel, `SLOT ${slotNum}`);
    setText(panelRefs.fileNote, ui.decodingFileName ? `FILE: ${ui.decodingFileName}` : 'DECODING CAPTURED AUDIO');
    setText(panelRefs.bankNote, `Validating real audio buffer into bank (${loadedStr}/19)`);
    setClass(panelRefs.feedback, fbClass);
    setText(panelRefs.feedback, ui.feedbackText);
    return;
  }

  if (ui.overlayMode === 'clear' && slot && slot.loaded) {
    if (activePanelKey !== 'sampler:clear') mountSamplerClearView(panel);
    const refTracks = getTracksForSlot(state.tracks, slotIdx);
    const affectedText = refTracks.length > 0
      ? `UNASSIGNS TRACKS: ${refTracks.map(t => `T${t + 1}`).join(', ')}`
      : 'NO TRACKS CURRENTLY ASSIGNED TO THIS SLOT';
    setText(panelRefs.title, `⚠ DESTRUCTIVE WARNING // CLEAR SLOT ${slotNum}`);
    setText(panelRefs.slotInfo, `S${slotNum}: "${slot.name}" (${formatDuration(slot.duration)})`);
    setText(panelRefs.affectedText, affectedText);
    setClass(panelRefs.feedback, fbClass);
    setText(panelRefs.feedback, ui.feedbackText);
    return;
  }

  if (ui.overlayMode === 'assign' && slot && slot.loaded) {
    if (activePanelKey !== 'sampler:assign') mountSamplerAssignView(panel);
    setText(panelRefs.title, `ASSIGN S${slotNum} → SELECT TRACK ON RIGHT`);
    setText(panelRefs.slotInfo, `"${slot.name}" (${formatDuration(slot.duration)})`);
    for (let t = 0; t < TRACK_COUNT; t++) {
      const trk = state.tracks[t];
      const isSame = trk.assignedSlot === slotIdx;
      const hasOther = trk.assignedSlot !== null && trk.assignedSlot !== slotIdx;
      const code = trk.assignedSlot !== null ? `S${formatSlotNumber(trk.assignedSlot)}` : '--';
      const boxCls = isSame
        ? 'rounded border px-1 py-1 text-center bg-emerald-950/70 border-emerald-400 text-emerald-200'
        : (hasOther
          ? 'rounded border px-1 py-1 text-center bg-amber-950/50 border-amber-400/60 text-amber-200'
          : 'rounded border px-1 py-1 text-center bg-zinc-900 border-zinc-700 text-zinc-400');
      setClass(panelRefs.trackBoxes[t].box, boxCls);
      setText(panelRefs.trackBoxes[t].code, code);
    }
    setClass(panelRefs.feedback, fbClass);
    setText(panelRefs.feedback, ui.feedbackText);
    return;
  }

  // Acquire prompt OR Idle Slot Detail (Empty vs Loaded + Waveform)
  const isLoaded = Boolean(slot && slot.loaded && slot.buffer);
  const isPreviewing = ui.previewSlot === slotIdx;

  if (isLoaded) {
    if (activePanelKey !== 'sampler:loaded') mountSamplerLoadedView(panel);
    const assignedTracks = getTracksForSlot(state.tracks, slotIdx);
    const trackText = assignedTracks.length > 0
      ? assignedTracks.map(t => `T${t + 1}`).join(', ')
      : 'UNASSIGNED';
    const srcTag = slot.sourceType === 'record' ? 'MIC' : 'FILE';
    const srKhz = slot.sampleRate ? `${(slot.sampleRate / 1000).toFixed(1)}kHz` : 'PCM';
    const chTag = slot.channels === 2 ? 'STEREO' : 'MONO';

    setText(panelRefs.title, `SLOT ${slotNum} // ${slot.name}`);
    setText(panelRefs.badge, isPreviewing ? '▶ PREVIEWING' : `${formatDuration(slot.duration)} · ${srcTag}`);
    setClass(
      panelRefs.badge,
      `text-[9px] px-1.5 py-0.5 rounded ${isPreviewing ? 'bg-emerald-500 text-black font-extrabold' : 'bg-zinc-800 text-amber-300 font-bold'} shrink-0`
    );
    setText(panelRefs.assigned, trackText);
    setText(panelRefs.format, `${srKhz} · ${chTag}`);
    setText(panelRefs.bankFill, `${loadedStr}/19`);
    setClass(panelRefs.feedback, fbClass);
    setText(panelRefs.feedback, ui.feedbackText);
    drawSampleWaveform(panelRefs.canvas, slot.buffer, slot.color || '#67e8f9', isPreviewing);
  } else {
    if (activePanelKey !== 'sampler:empty') mountSamplerEmptyView(panel);
    const routingHint = activeTrk.assignedSlot === null
      ? `AUTO-ASSIGN: T${activeTrk.id} IS EMPTY → NEW SAMPLE ASSIGNS TO T${activeTrk.id}`
      : `HYBRID ROUTING: T${activeTrk.id} KEEPS S${formatSlotNumber(activeTrk.assignedSlot)} (USE ASSIGN TO ROUTE)`;
    const acquireTitle = ui.overlayMode === 'acquire'
      ? `SLOT ${slotNum} // READY FOR RECORD OR IMPORT`
      : `SLOT ${slotNum} // EMPTY (${loadedStr}/19)`;
    const acquireBanner = ui.overlayMode === 'acquire'
      ? 'TAP ● RECORD MIC OR ↑ IMPORT FILE ON RIGHT CONTROL SURFACE'
      : 'TAP SLOT OR + REC / IMPORT ON RIGHT TO ACQUIRE USER AUDIO';

    setText(panelRefs.title, acquireTitle);
    setText(panelRefs.bank, `BANK ${loadedStr}/19`);
    setClass(
      panelRefs.bannerBox,
      `bg-black/55 border ${ui.overlayMode === 'acquire' ? 'border-amber-400/60' : 'border-zinc-800'} rounded px-2 py-1.5 flex flex-col gap-0.5`
    );
    setText(panelRefs.bannerText, acquireBanner);
    setText(panelRefs.routingHint, routingHint);
    setClass(panelRefs.feedback, fbClass);
    setText(panelRefs.feedback, ui.feedbackText);
    drawSampleWaveform(panelRefs.canvas, null);
  }
}

function mountChordMatiKView(panel) {
  resetPanelMount(panel, 'chordmatik');
  let modPillsHtml = '';
  for (let i = 0; i < MODIFIER_IDS.length; i++) {
    const mod = MODIFIER_IDS[i];
    modPillsHtml += `
      <div data-ref="modBox-${i}" class="rounded border px-1.5 py-1 text-center">
        <div class="text-[9px] font-bold">${mod}</div>
        <div data-ref="modTag-${i}" class="text-[8px]">OFF</div>
      </div>
    `;
  }
  panel.innerHTML = `
    <div class="flex items-center justify-between text-[10px] border-b border-zinc-800 pb-1">
      <span class="font-extrabold text-cyan-300">CHORDMATIK // ENGINE READOUT</span>
      <span data-ref="subOct" class="text-amber-300 font-bold"></span>
    </div>

    <div class="grid grid-cols-3 gap-1.5 my-1">
      <div class="bg-black/55 border border-zinc-800 rounded px-2 py-1.5">
        <div class="text-[8px] text-zinc-500">KEY / SCALE</div>
        <div data-ref="keyScale" class="text-xs font-extrabold text-white truncate"></div>
      </div>
      <div class="bg-black/55 border border-zinc-800 rounded px-2 py-1.5">
        <div class="text-[8px] text-zinc-500">LAST VOICING</div>
        <div data-ref="lastVoicing" class="text-xs font-extrabold text-amber-300 truncate"></div>
      </div>
      <div class="bg-black/55 border border-zinc-800 rounded px-2 py-1.5">
        <div data-ref="rateLabel" class="text-[8px] text-zinc-500">STRUM RATE</div>
        <div data-ref="rateValue" class="text-xs font-extrabold text-orange-300"></div>
      </div>
    </div>

    <div class="flex flex-col gap-1">
      <div class="flex items-center justify-between text-[8px] text-zinc-400">
        <span>ACTIVE MODIFIERS</span>
        <span data-ref="trackSummary"></span>
      </div>
      <div class="grid grid-cols-4 gap-1.5">${modPillsHtml}</div>
    </div>

    <div data-ref="engineLine" class="text-[9px] px-2 py-1.5 rounded border truncate"></div>
  `;
  const modPills = [];
  for (let i = 0; i < MODIFIER_IDS.length; i++) {
    modPills.push({
      id: MODIFIER_IDS[i],
      box: panel.querySelector(`[data-ref="modBox-${i}"]`),
      tag: panel.querySelector(`[data-ref="modTag-${i}"]`)
    });
  }
  panelRefs = {
    subOct: panel.querySelector('[data-ref="subOct"]'),
    keyScale: panel.querySelector('[data-ref="keyScale"]'),
    lastVoicing: panel.querySelector('[data-ref="lastVoicing"]'),
    rateLabel: panel.querySelector('[data-ref="rateLabel"]'),
    rateValue: panel.querySelector('[data-ref="rateValue"]'),
    trackSummary: panel.querySelector('[data-ref="trackSummary"]'),
    modPills,
    engineLine: panel.querySelector('[data-ref="engineLine"]')
  };
}

function renderLeftChordMatiKContext(panel) {
  if (activePanelKey !== 'chordmatik') mountChordMatiKView(panel);

  const cm = state.chordmatik;
  const trk = state.tracks[state.activeTrack];
  const slot = trk && trk.assignedSlot !== null ? state.soundbank[trk.assignedSlot] : null;
  const hasSample = Boolean(slot && slot.loaded && slot.buffer);
  const scale = getScale(cm.scaleMode);
  const rootName = ROOT_NOTES[normalizeRootIndex(cm.rootIndex)].name;
  const isMono = trk && trk.voiceMode === 'MONO';

  setText(panelRefs.subOct, `${cm.subMode} · OCT ${cm.octave}`);
  setText(panelRefs.keyScale, `${rootName} ${scale.shortLabel}`);
  setText(panelRefs.lastVoicing, cm.lastVoicingName);
  setText(panelRefs.rateLabel, isMono ? 'MONO ARP' : 'STRUM RATE');
  setText(panelRefs.rateValue, isMono ? 'UP 1/8' : `${cm.strumMs}ms`);
  setClass(panelRefs.rateValue, `text-xs font-extrabold ${isMono ? 'text-cyan-300' : 'text-orange-300'}`);
  setText(panelRefs.trackSummary, `TRACK T${trk.id}: ${trk.playbackMode === 'GATE' ? 'GATE' : '1-SHOT'} / ${trk.voiceMode}`);

  for (let i = 0; i < panelRefs.modPills.length; i++) {
    const pill = panelRefs.modPills[i];
    const active = Boolean(cm.modifiers[pill.id]);
    const monoOverride = pill.id === 'STRUM' && isMono;
    const cls = monoOverride
      ? 'rounded border px-1.5 py-1 text-center bg-cyan-950/60 border-cyan-500/50 text-cyan-300'
      : (active
        ? 'rounded border px-1.5 py-1 text-center bg-amber-400/20 border-amber-300 text-amber-200 font-extrabold'
        : 'rounded border px-1.5 py-1 text-center bg-zinc-900/80 border-zinc-800 text-zinc-500');
    setClass(pill.box, cls);
    setText(pill.tag, monoOverride ? 'ARP' : (active ? 'ON' : 'OFF'));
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

  setClass(panelRefs.engineLine, `text-[9px] px-2 py-1.5 rounded border ${engineCls} truncate`);
  setText(panelRefs.engineLine, engineLine);
}

function mountSeqCopyView(panel) {
  resetPanelMount(panel, 'seq:copy');
  panel.innerHTML = `
    <div class="flex items-center justify-between text-[10px] border-b border-blue-500/50 pb-1">
      <span class="font-extrabold text-cyan-300">COPY ENTIRE SCENE // ALL 7 TRACKS</span>
      <span data-ref="headerPair" class="text-amber-300 font-bold"></span>
    </div>

    <div class="grid grid-cols-2 gap-2 my-1">
      <div class="bg-black/55 border border-zinc-800 rounded p-1.5">
        <div data-ref="srcLabel" class="text-[8px] text-amber-300 font-bold"></div>
        <div data-ref="srcStats" class="text-[9px] text-zinc-300 mt-0.5"></div>
      </div>
      <div data-ref="destBox" class="bg-black/55 border border-zinc-800 rounded p-1.5">
        <div data-ref="destLabel" class="text-[8px] text-cyan-300 font-bold"></div>
        <div data-ref="destStats" class="text-[9px] text-zinc-300 mt-0.5"></div>
      </div>
    </div>

    <div class="flex flex-col gap-0.5 bg-black/45 border border-zinc-800 rounded p-1.5">
      <div data-ref="previewHeader" class="text-[8px] text-zinc-400 mb-0.5"></div>
      <div data-ref="destGridHost" class="flex flex-col gap-0.5"></div>
    </div>

    <div data-ref="banner" class="text-[9px] px-2 py-1 rounded border font-extrabold truncate"></div>
  `;
  const gridHost = panel.querySelector('[data-ref="destGridHost"]');
  const gridRefs = createSceneOverviewGridDom(gridHost);
  panelRefs = {
    headerPair: panel.querySelector('[data-ref="headerPair"]'),
    srcLabel: panel.querySelector('[data-ref="srcLabel"]'),
    srcStats: panel.querySelector('[data-ref="srcStats"]'),
    destBox: panel.querySelector('[data-ref="destBox"]'),
    destLabel: panel.querySelector('[data-ref="destLabel"]'),
    destStats: panel.querySelector('[data-ref="destStats"]'),
    previewHeader: panel.querySelector('[data-ref="previewHeader"]'),
    gridRefs,
    banner: panel.querySelector('[data-ref="banner"]')
  };
}

function mountSeqOverviewView(panel) {
  resetPanelMount(panel, 'seq:overview');
  let eventRowsHtml = '';
  for (let i = 0; i < 3; i++) {
    eventRowsHtml += `
      <div data-ref="evRow-${i}" class="hidden flex items-center justify-between gap-1 text-[9px] px-1.5 py-0.5 rounded bg-black/45 border border-zinc-800 text-zinc-300">
        <span class="truncate"><span data-ref="evPrefix-${i}"></span><strong data-ref="evNotes-${i}" class="text-cyan-300"></strong></span>
        <span data-ref="evTiming-${i}" class="shrink-0 text-[8px] text-amber-300 tabular-nums"></span>
      </div>
    `;
  }
  panel.innerHTML = `
    <div class="flex items-center justify-between text-[9px] border-b border-zinc-800 pb-1 gap-1">
      <span data-ref="title" class="font-extrabold text-amber-300 truncate"></span>
      <span data-ref="quantize" class="text-zinc-400 shrink-0"></span>
    </div>

    <div data-ref="gridHost" class="flex flex-col gap-0.5 bg-black/45 border border-zinc-800 rounded p-1.5"></div>

    <div class="flex flex-col gap-1 min-h-0">
      <div class="flex items-center justify-between text-[9px]">
        <span data-ref="stepTitle" class="font-extrabold text-zinc-200"></span>
        <span data-ref="autoTag" class="text-[8px] text-emerald-400"></span>
      </div>
      <div class="flex flex-col gap-0.5">
        <div data-ref="emptyRow" class="text-[9px] text-zinc-500 py-1"></div>
        ${eventRowsHtml}
        <div data-ref="moreRow" class="hidden text-[8px] text-zinc-400 text-right"></div>
      </div>
    </div>
  `;
  const gridHost = panel.querySelector('[data-ref="gridHost"]');
  const gridRefs = createSceneOverviewGridDom(gridHost);
  const eventRows = [];
  for (let i = 0; i < 3; i++) {
    eventRows.push({
      row: panel.querySelector(`[data-ref="evRow-${i}"]`),
      prefix: panel.querySelector(`[data-ref="evPrefix-${i}"]`),
      notes: panel.querySelector(`[data-ref="evNotes-${i}"]`),
      timing: panel.querySelector(`[data-ref="evTiming-${i}"]`)
    });
  }
  panelRefs = {
    title: panel.querySelector('[data-ref="title"]'),
    quantize: panel.querySelector('[data-ref="quantize"]'),
    gridRefs,
    stepTitle: panel.querySelector('[data-ref="stepTitle"]'),
    autoTag: panel.querySelector('[data-ref="autoTag"]'),
    emptyRow: panel.querySelector('[data-ref="emptyRow"]'),
    eventRows,
    moreRow: panel.querySelector('[data-ref="moreRow"]')
  };
}

function renderLeftSequencerContext(panel) {
  const ui = state.sequencerUI;
  const curScn = state.currentScene;
  const curStr = String(curScn + 1).padStart(2, '0');

  // Contextual State A: Copy Entire Scene preview + Overwrite Warning on LEFT display
  if (ui.copyOverlayOpen) {
    if (activePanelKey !== 'seq:copy') mountSeqCopyView(panel);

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

    setText(panelRefs.headerPair, `SCN ${curStr} → SCN ${destStr}`);
    setText(panelRefs.srcLabel, `SOURCE: SCN ${curStr}`);
    setText(panelRefs.srcStats, `${srcInfo.activeTracks}/7 TRKS · ${srcInfo.totalEvents} EV · ${srcInfo.autoSteps} AUTO`);
    setClass(panelRefs.destBox, `bg-black/55 border ${!sameScene && !destEmpty ? 'border-red-500/60' : 'border-zinc-800'} rounded p-1.5`);
    setClass(panelRefs.destLabel, `text-[8px] ${!sameScene && !destEmpty ? 'text-red-400' : 'text-cyan-300'} font-bold`);
    setText(panelRefs.destLabel, `DEST: SCN ${destStr}`);
    setText(panelRefs.destStats, destEmpty ? 'EMPTY SCENE' : `${destInfo.activeTracks}/7 TRKS · ${destInfo.totalEvents} EV · ${destInfo.autoSteps} AUTO`);
    setText(panelRefs.previewHeader, `DESTINATION SCN ${destStr} PREVIEW (7 TRACKS × 16 STEPS)`);
    syncSceneOverviewGrid(panelRefs.gridRefs, dest, { compact: true, showPlayhead: false });
    setClass(panelRefs.banner, `text-[9px] px-2 py-1 rounded border font-extrabold ${bannerCls} truncate`);
    setText(panelRefs.banner, bannerMsg);
    return;
  }

  // Contextual State B: Scene Overview (Active or Prospective Queued Scene) + Selected Step / Note Detail
  if (activePanelKey !== 'seq:overview') mountSeqOverviewView(panel);

  const overviewSceneIdx = state.queuedScene !== null ? state.queuedScene : curScn;
  const overviewStr = String(overviewSceneIdx + 1).padStart(2, '0');
  const overviewInfo = summarizeScene(overviewSceneIdx);
  const overviewTitle = state.queuedScene !== null
    ? `QUEUED NEXT BAR → SCN ${overviewStr} (${overviewInfo.activeTracks}/7 TRKS)`
    : `SCENE ${curStr} OVERVIEW (${overviewInfo.activeTracks}/7 TRKS · ${overviewInfo.totalEvents} EV)`;

  setClass(panelRefs.title, `font-extrabold ${state.queuedScene !== null ? 'text-cyan-300' : 'text-amber-300'} truncate`);
  setText(panelRefs.title, overviewTitle);
  setText(panelRefs.quantize, state.quantizeEnabled ? 'Q:ON' : 'Q:OFF');

  const showPlayhead = state.queuedScene === null;
  syncSceneOverviewGrid(panelRefs.gridRefs, overviewSceneIdx, { compact: false, showPlayhead });
  lastOverviewPlayhead = (showPlayhead && state.isPlaying) ? state.currentStep : -1;

  const stepIdx = ui.selectedStep;
  const stepObj = migrateStep(state.scenes[curScn][state.activeTrack][stepIdx], stepIdx);
  const stepNum = String(stepIdx + 1).padStart(2, '0');

  setClass(panelRefs.stepTitle, `font-extrabold ${ui.detailOpen ? 'text-amber-300' : 'text-zinc-200'}`);
  setText(panelRefs.stepTitle, `STEP ${stepNum} · TRK ${state.activeTrack + 1} (${stepObj.events.length} EV)${ui.detailOpen ? ' [DETAIL]' : ''}`);
  setText(
    panelRefs.autoTag,
    (stepObj.autoX !== null || stepObj.autoY !== null)
      ? `XY(${stepObj.autoX?.toFixed(1) ?? '0'},${stepObj.autoY?.toFixed(1) ?? '0'})`
      : 'NO AUTO'
  );

  if (stepObj.events.length === 0) {
    setText(panelRefs.emptyRow, `STEP ${stepNum} EMPTY · TAP STEP OR + ADD EVENT ON RIGHT`);
    setHidden(panelRefs.emptyRow, false);
    for (let i = 0; i < 3; i++) {
      setHidden(panelRefs.eventRows[i].row, true);
    }
    setHidden(panelRefs.moreRow, true);
  } else {
    setHidden(panelRefs.emptyRow, true);
    const visibleCount = Math.min(3, stepObj.events.length);
    for (let i = 0; i < 3; i++) {
      const slotRow = panelRefs.eventRows[i];
      if (i < visibleCount) {
        const ev = stepObj.events[i];
        const isFocused = ui.detailOpen && (ui.selectedEventId === ev.id || (!ui.selectedEventId && i === 0));
        const notesStr = ev.midiNotes.map(formatMidiNote).join('+');
        const offPct = Math.round(getSubStepOffset(ev.onsetStep) * 100);
        const durStr = ev.durationSteps.toFixed(2);
        const rowCls = isFocused
          ? 'flex items-center justify-between gap-1 text-[9px] px-1.5 py-0.5 rounded bg-amber-400/20 border border-amber-300/80 text-white font-bold'
          : 'flex items-center justify-between gap-1 text-[9px] px-1.5 py-0.5 rounded bg-black/45 border border-zinc-800 text-zinc-300';
        setClass(slotRow.row, rowCls);
        setText(slotRow.prefix, `${isFocused ? '▶ ' : ''}#${i + 1} `);
        setText(slotRow.notes, notesStr);
        setText(slotRow.timing, `+${offPct}% · ${durStr}st`);
      } else {
        setHidden(slotRow.row, true);
      }
    }
    if (stepObj.events.length > 3) {
      setText(panelRefs.moreRow, `+${stepObj.events.length - 3} MORE EVENT(S) ON STEP ${stepNum}`);
      setHidden(panelRefs.moreRow, false);
    } else {
      setHidden(panelRefs.moreRow, true);
    }
  }
}

function resetRadarTrail(x = 0, y = 0) {
  for (let i = 0; i < RADAR_TRAIL_LEN; i++) {
    radarTrail[i].x = x;
    radarTrail[i].y = y;
  }
  radarTrailHead = 0;
}

function drawPS1MutateRadar(canvas, nx, ny, timeSec, sourceTag = 'neutral') {
  if (!canvas) return;
  if (canvas !== radarCachedCanvas) {
    radarCachedCanvas = canvas;
    radarCachedCtx = canvas.getContext('2d');
  }
  const ctx = radarCachedCtx;
  if (!ctx) return;

  const w = canvas.width;
  const h = canvas.height;
  const cx = w * 0.5;
  const cy = h * 0.5;
  const maxR = Math.min(cx, cy) - 15;

  if (radarTrailTrack !== state.activeTrack || radarTrailScene !== state.currentScene) {
    radarTrailTrack = state.activeTrack;
    radarTrailScene = state.currentScene;
    resetRadarTrail(nx, ny);
  }

  // Record cursor sample into pre-allocated ring buffer
  radarTrail[radarTrailHead].x = nx;
  radarTrail[radarTrailHead].y = ny;
  radarTrailHead = (radarTrailHead + 1) % RADAR_TRAIL_LEN;

  const isRecTouch = state.isPlaying && state.isRecording && (state.joystick.isDragging || state.joystick.springReturning);
  const isReplay = sourceTag === 'auto' && state.isPlaying && !state.joystick.isDragging;

  // 1. Deep CRT radar background
  ctx.fillStyle = isRecTouch ? '#1b080a' : '#060c18';
  ctx.fillRect(0, 0, w, h);

  // 2. Concentric polar rings & pixel crosshairs
  ctx.strokeStyle = isRecTouch ? 'rgba(239, 68, 68, 0.28)' : 'rgba(56, 189, 248, 0.22)';
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.arc(cx, cy, maxR, 0, Math.PI * 2);
  ctx.arc(cx, cy, maxR * 0.62, 0, Math.PI * 2);
  ctx.arc(cx, cy, maxR * 0.26, 0, Math.PI * 2);
  ctx.moveTo(cx - maxR, cy);
  ctx.lineTo(cx + maxR, cy);
  ctx.moveTo(cx, cy - maxR);
  ctx.lineTo(cx, cy + maxR);
  ctx.stroke();

  // 3. Subtle PS1 rotating radar sweep beam
  const sweepSpeed = state.isPlaying ? (state.bpm / 55) : 0.75;
  const sweepAngle = (timeSec * sweepSpeed) % (Math.PI * 2);
  ctx.fillStyle = isRecTouch
    ? 'rgba(239, 68, 68, 0.14)'
    : (isReplay ? 'rgba(52, 211, 153, 0.12)' : 'rgba(56, 189, 248, 0.11)');
  ctx.beginPath();
  ctx.moveTo(cx, cy);
  ctx.arc(cx, cy, maxR, sweepAngle - 0.42, sweepAngle);
  ctx.closePath();
  ctx.fill();

  // 4. Recorded continuous automation curve path for active track/scene
  const trackSteps = state.scenes[state.currentScene]?.[state.activeTrack];
  const autoPoints = trackSteps ? getTrackAutomationPoints(trackSteps) : [];
  if (autoPoints.length > 1) {
    ctx.strokeStyle = isRecTouch ? 'rgba(251, 191, 36, 0.55)' : 'rgba(52, 211, 153, 0.58)';
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    const stepStride = autoPoints.length > 96 ? Math.ceil(autoPoints.length / 96) : 1;
    for (let i = 0; i < autoPoints.length; i += stepStride) {
      const p = autoPoints[i];
      const px = cx + p.x * maxR;
      const py = cy - p.y * maxR;
      if (i === 0) ctx.moveTo(px, py);
      else ctx.lineTo(px, py);
    }
    const lastP = autoPoints[autoPoints.length - 1];
    ctx.lineTo(cx + lastP.x * maxR, cy - lastP.y * maxR);
    ctx.stroke();
  } else if (autoPoints.length === 1) {
    const p = autoPoints[0];
    ctx.fillStyle = 'rgba(52, 211, 153, 0.7)';
    ctx.fillRect(Math.round(cx + p.x * maxR) - 2, Math.round(cy - p.y * maxR) - 2, 4, 4);
  }

  // 5. Phosphor motion afterglow trail
  const trailRgb = isRecTouch
    ? '239, 68, 68'
    : (isReplay ? '52, 211, 153' : '242, 153, 74');
  for (let i = 1; i < RADAR_TRAIL_LEN; i++) {
    const idx = (radarTrailHead + i) % RADAR_TRAIL_LEN;
    const prevIdx = (radarTrailHead + i - 1) % RADAR_TRAIL_LEN;
    const alpha = (i / RADAR_TRAIL_LEN) * 0.65;
    ctx.strokeStyle = `rgba(${trailRgb}, ${alpha.toFixed(2)})`;
    ctx.lineWidth = 1 + (i / RADAR_TRAIL_LEN) * 1.5;
    ctx.beginPath();
    ctx.moveTo(cx + radarTrail[prevIdx].x * maxR, cy - radarTrail[prevIdx].y * maxR);
    ctx.lineTo(cx + radarTrail[idx].x * maxR, cy - radarTrail[idx].y * maxR);
    ctx.stroke();
  }

  // 6. Active vector line + live/replayed cursor blip
  const dotX = Math.round(cx + nx * maxR);
  const dotY = Math.round(cy - ny * maxR);
  ctx.strokeStyle = `rgba(${trailRgb}, 0.55)`;
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(cx, cy);
  ctx.lineTo(dotX, dotY);
  ctx.stroke();

  ctx.fillStyle = isRecTouch ? '#ef4444' : (isReplay ? '#34d399' : '#f2994a');
  ctx.beginPath();
  ctx.arc(dotX, dotY, 4.5, 0, Math.PI * 2);
  ctx.fill();
  ctx.strokeStyle = '#ffffff';
  ctx.lineWidth = 1.25;
  ctx.stroke();

  // 7. Compact cardinal axis labels (inset cleanly from rounded bezel)
  ctx.fillStyle = 'rgba(148, 163, 184, 0.85)';
  ctx.font = 'bold 8px monospace';
  ctx.textAlign = 'center';
  ctx.fillText('DRV', cx, 10);
  ctx.fillText('BIT', cx, h - 4);
  ctx.textAlign = 'left';
  ctx.fillText('LP', 3, cy - 3);
  ctx.textAlign = 'right';
  ctx.fillText('HP', w - 3, cy - 3);
}

function mountMutateView(panel) {
  resetPanelMount(panel, 'mutate');
  panel.innerHTML = `
    <div class="flex items-center justify-between text-[10px] border-b border-zinc-800 pb-1 gap-1">
      <span data-ref="panelTitle" class="font-extrabold text-amber-300 truncate">MUTATOR // RADAR</span>
      <span data-ref="modeBadge" class="text-cyan-300 font-bold shrink-0"></span>
    </div>

    <div class="flex items-center gap-2.5 my-auto">
      <div class="xy-radar-screen">
        <canvas id="leftXyRadarCanvas" data-ref="radarCanvas" width="128" height="128" class="xy-radar-canvas"></canvas>
      </div>

      <div class="flex-1 min-w-0 flex flex-col gap-1.5 text-[10px]">
        <div class="bg-black/55 border border-zinc-800 rounded px-2 py-1 flex items-center justify-between gap-1">
          <div id="leftXyReadout" data-ref="xyReadout" class="font-extrabold text-white tabular-nums text-[10px]"></div>
          <span data-ref="sourceBadge" class="text-[8px] px-1.5 py-0.5 rounded bg-zinc-800 text-zinc-300 font-extrabold shrink-0">CLEAN</span>
        </div>
        <div class="bg-black/55 border border-cyan-500/30 rounded px-2 py-1">
          <div class="flex items-center justify-between text-[8px]">
            <span class="text-cyan-400 font-bold">X · FILTER</span>
            <span data-ref="xValue" class="font-extrabold text-white truncate">OPEN</span>
          </div>
          <div class="h-1.5 bg-zinc-900 rounded-full overflow-hidden mt-1">
            <div data-ref="xBarFill" class="h-full bg-cyan-400 rounded-full" style="width: 0%;"></div>
          </div>
        </div>
        <div class="bg-black/55 border border-amber-500/30 rounded px-2 py-1">
          <div class="flex items-center justify-between text-[8px]">
            <span class="text-amber-300 font-bold">Y · DRV/BIT</span>
            <span data-ref="yValue" class="font-extrabold text-white truncate">CLEAN</span>
          </div>
          <div class="h-1.5 bg-zinc-900 rounded-full overflow-hidden mt-1">
            <div data-ref="yBarFill" class="h-full bg-amber-400 rounded-full" style="width: 0%;"></div>
          </div>
        </div>
      </div>
    </div>

    <div class="flex flex-col gap-1">
      <div class="flex items-center justify-between text-[8px] text-zinc-400">
        <span data-ref="autoHeader"></span>
        <span data-ref="autoCount" class="text-emerald-400 font-bold"></span>
      </div>
      <div data-ref="autoBar" class="grid gap-0.5" style="grid-template-columns: repeat(16, minmax(0, 1fr));"></div>
    </div>
  `;
  const autoBar = panel.querySelector('[data-ref="autoBar"]');
  autoBar.classList.add('mutate-auto-bar');
  autoBar.dataset.playheadStep = '-1';
  const autoCells = [];
  for (let i = 0; i < STEP_COUNT; i++) {
    const cell = document.createElement('span');
    cell.dataset.step = String(i);
    cell.dataset.hasAuto = '0';
    cell.className = 'mutate-auto-cell h-2.5 rounded-[2px]';
    autoBar.appendChild(cell);
    autoCells.push(cell);
  }
  panelRefs = {
    panelTitle: panel.querySelector('[data-ref="panelTitle"]'),
    modeBadge: panel.querySelector('[data-ref="modeBadge"]'),
    radarCanvas: panel.querySelector('[data-ref="radarCanvas"]'),
    xyReadout: panel.querySelector('[data-ref="xyReadout"]'),
    sourceBadge: panel.querySelector('[data-ref="sourceBadge"]'),
    xValue: panel.querySelector('[data-ref="xValue"]'),
    xBarFill: panel.querySelector('[data-ref="xBarFill"]'),
    yValue: panel.querySelector('[data-ref="yValue"]'),
    yBarFill: panel.querySelector('[data-ref="yBarFill"]'),
    autoHeader: panel.querySelector('[data-ref="autoHeader"]'),
    autoCount: panel.querySelector('[data-ref="autoCount"]'),
    autoBar,
    autoCells
  };
}

function setMutateAutoCellFlag(cell, stepData) {
  if (!cell) return;
  const val = stepHasAutomation(stepData) ? '1' : '0';
  if (cell.dataset.hasAuto !== val) {
    cell.dataset.hasAuto = val;
  }
}

function setMutatePlayheadStep(autoBar, stepIdx) {
  if (!autoBar) return;
  const val = (typeof stepIdx === 'number' && stepIdx >= 0) ? String(stepIdx) : '-1';
  if (autoBar.dataset.playheadStep !== val) {
    autoBar.dataset.playheadStep = val;
  }
}

function syncMutateTelemetryReadouts(nx, ny, sourceTag = null) {
  if (activePanelKey !== 'mutate' || !panelRefs) return;
  const xStr = (nx >= 0 ? '+' : '') + nx.toFixed(2);
  const yStr = (ny >= 0 ? '+' : '') + ny.toFixed(2);
  const info = formatDspReadout(nx, ny);

  setText(panelRefs.xyReadout, `X:${xStr} Y:${yStr}`);
  setText(panelRefs.xValue, info.filterLabel);
  setText(panelRefs.yValue, info.driveLabel);

  if (panelRefs.xBarFill) {
    const wStr = `${info.filterPct}%`;
    if (panelRefs.xBarFill.style.width !== wStr) {
      panelRefs.xBarFill.style.width = wStr;
    }
  }
  if (panelRefs.yBarFill) {
    const wStr = `${info.yPct}%`;
    if (panelRefs.yBarFill.style.width !== wStr) {
      panelRefs.yBarFill.style.width = wStr;
    }
  }

  let badgeText = 'CLEAN';
  let badgeData = 'clean';
  if (state.isPlaying && state.isRecording && (state.joystick.isDragging || state.joystick.springReturning)) {
    badgeText = 'REC ●';
    badgeData = 'rec';
  } else if (state.joystick.isDragging) {
    badgeText = 'LIVE';
    badgeData = 'live';
  } else if (sourceTag === 'auto' && state.isPlaying) {
    badgeText = 'AUTO';
    badgeData = 'auto';
  } else if (!state.joystick.springReturn && !info.isNeutral) {
    badgeText = 'HOLD';
    badgeData = 'hold';
  } else if (!info.isNeutral) {
    badgeText = 'ACTIVE';
    badgeData = 'live';
  }
  setText(panelRefs.sourceBadge, badgeText);
  if (panelRefs.sourceBadge && panelRefs.sourceBadge.dataset.state !== badgeData) {
    panelRefs.sourceBadge.dataset.state = badgeData;
  }
}

function renderLeftMutateContext(panel) {
  if (activePanelKey !== 'mutate') mountMutateView(panel);

  const j = state.joystick;
  const autoCount = countTrackAutoSteps(state.currentScene, state.activeTrack);
  const pointCount = countTrackAutoPoints(state.scenes[state.currentScene][state.activeTrack]);
  const steps = state.scenes[state.currentScene][state.activeTrack];
  const scnStr = String(state.currentScene + 1).padStart(2, '0');

  setText(panelRefs.panelTitle, `MUTATOR // TRK ${state.activeTrack + 1} · SCN ${scnStr}`);
  setText(panelRefs.modeBadge, j.springReturn ? 'SPRING' : 'HOLD');

  const sourceTag = (state.isPlaying && autoCount > 0 && !j.isDragging) ? 'auto' : (j.isDragging ? 'live' : 'neutral');
  syncMutateTelemetryReadouts(j.x, j.y, sourceTag);
  drawPS1MutateRadar(panelRefs.radarCanvas, j.x, j.y, performance.now() * 0.001, sourceTag);

  setText(panelRefs.autoHeader, `TRK ${state.activeTrack + 1} · SCN ${scnStr} CURVE`);
  setText(panelRefs.autoCount, `${autoCount}/16 ST · ${pointCount} PTS`);

  for (let i = 0; i < STEP_COUNT; i++) {
    setMutateAutoCellFlag(panelRefs.autoCells[i], steps[i]);
  }
  const curPlayhead = state.isPlaying ? state.currentStep : -1;
  setMutatePlayheadStep(panelRefs.autoBar, curPlayhead);
  lastMutatePlayhead = curPlayhead;
}

function formatByteSize(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 KB';
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function countPopulatedScenes() {
  let count = 0;
  for (let i = 0; i < SCENE_COUNT; i++) {
    if (!isSceneEmpty(state.scenes[i])) count++;
  }
  return count;
}

function mountSongView(panel) {
  resetPanelMount(panel, 'song');
  panel.innerHTML = `
    <div class="flex items-center justify-between text-[10px] border-b border-zinc-800 pb-1 gap-2">
      <span data-ref="title" class="font-extrabold text-cyan-300 truncate">SONG / SCENE // OVERVIEW</span>
      <span data-ref="modeBadge" class="text-[9px] px-1.5 py-0.5 rounded bg-zinc-800 text-amber-300 font-bold shrink-0">LOOP</span>
    </div>

    <div class="grid grid-cols-3 gap-1.5 my-1 text-[9px]">
      <div class="bg-black/55 border border-zinc-800 rounded px-1.5 py-1">
        <div class="text-[8px] text-zinc-500">PLAYING</div>
        <div data-ref="playingPos" class="font-extrabold text-emerald-300 truncate">SCN 01</div>
      </div>
      <div class="bg-black/55 border border-zinc-800 rounded px-1.5 py-1">
        <div class="text-[8px] text-zinc-500">SELECTED</div>
        <div data-ref="selectedPos" class="font-extrabold text-amber-300 truncate">SCN 01</div>
      </div>
      <div class="bg-black/55 border border-zinc-800 rounded px-1.5 py-1">
        <div class="text-[8px] text-zinc-500">SONG / CHAIN</div>
        <div data-ref="songSummary" class="font-extrabold text-cyan-300 truncate">0B · 0.0s</div>
      </div>
    </div>

    <div data-ref="opBanner" class="hidden rounded border px-2 py-1 text-[9px] font-bold truncate"></div>

    <div data-ref="gridHost" class="flex flex-col gap-1 my-auto"></div>

    <div class="flex items-center justify-between text-[8.5px] text-zinc-400">
      <span data-ref="refsLine" class="truncate">REFS: 0 SONG · 0 CHAIN</span>
      <span data-ref="undoLine" class="text-cyan-300 font-bold shrink-0">UNDO: 0</span>
    </div>

    <div data-ref="feedback" class="text-[9px] px-2 py-1 rounded border truncate"></div>
  `;
  const gridHost = panel.querySelector('[data-ref="gridHost"]');
  const gridRefs = createSceneOverviewGridDom(gridHost);
  panelRefs = {
    title: panel.querySelector('[data-ref="title"]'),
    modeBadge: panel.querySelector('[data-ref="modeBadge"]'),
    playingPos: panel.querySelector('[data-ref="playingPos"]'),
    selectedPos: panel.querySelector('[data-ref="selectedPos"]'),
    songSummary: panel.querySelector('[data-ref="songSummary"]'),
    opBanner: panel.querySelector('[data-ref="opBanner"]'),
    gridRefs,
    refsLine: panel.querySelector('[data-ref="refsLine"]'),
    undoLine: panel.querySelector('[data-ref="undoLine"]'),
    feedback: panel.querySelector('[data-ref="feedback"]')
  };
}

function renderLeftSongContext(panel) {
  if (activePanelKey !== 'song') mountSongView(panel);

  const ui = state.songUI;
  const selScene = ui.selectedScene;
  const playScene = state.currentScene;
  const blocks = state.song?.blocks || [];
  const chainScenes = state.chain?.scenes || [];
  const barDur = getBarDurationSec(state.bpm);
  const songDurSec = blocks.length * barDur;
  const refs = getSceneReferences(state, selScene);
  const undo = getUndoSummary(state.sceneUndo);

  setText(panelRefs.title, `SONG / SCENE // ${ui.subTab === 'SCENES' ? 'LIBRARY' : (ui.subTab === 'CHAIN' ? 'CHAIN REC' : 'ARRANGEMENT')}`);
  const modeLabel = state.transportMode === 'SONG'
    ? (state.song.loopSong ? 'SONG · LOOP' : 'SONG · STOP')
    : (state.transportMode === 'CHAIN' ? `CHAIN (${chainScenes.length}B)` : 'LOOP 1B');
  setText(panelRefs.modeBadge, modeLabel);

  if (state.transportMode === 'SONG' && blocks.length > 0) {
    const blkNum = (state.song.playingBlockIndex || 0) + 1;
    setText(panelRefs.playingPos, `B${blkNum}/${blocks.length} · ${formatSceneCode(playScene)}`);
  } else if (state.transportMode === 'CHAIN' && chainScenes.length > 0) {
    const chNum = (state.chain.playingChainIndex || 0) + 1;
    setText(panelRefs.playingPos, `C${chNum}/${chainScenes.length} · ${formatSceneCode(playScene)}`);
  } else {
    setText(panelRefs.playingPos, formatSceneCode(playScene));
  }

  const selStats = summarizeScene(selScene);
  setText(panelRefs.selectedPos, `${formatSceneCode(selScene)} (${selStats.totalEvents} EV)`);
  setText(panelRefs.songSummary, blocks.length > 0 ? `${blocks.length}B · ${formatDuration(songDurSec)}` : `SONG 0B · CH ${chainScenes.length}B`);

  // Contextual warning / source-vs-destination banner for Library or Arrangement operations
  if (ui.pendingOp) {
    const tgt = ui.targetScene;
    const tgtEmpty = isSceneEmpty(state.scenes[tgt]);
    const tgtRefs = getSceneReferences(state, tgt);
    let bannerMsg = '';
    let bannerCls = 'rounded border px-2 py-1 text-[9px] font-bold truncate border-amber-400/70 bg-amber-950/60 text-amber-200';

    if (ui.pendingOp === 'copy') {
      bannerMsg = tgtEmpty
        ? `COPY ${formatSceneCode(selScene)} → ${formatSceneCode(tgt)} (EMPTY)`
        : `⚠ OVERWRITE ${formatSceneCode(tgt)} (${tgtRefs.songCount}× SONG REFS)`;
      if (!tgtEmpty) bannerCls = 'rounded border px-2 py-1 text-[9px] font-bold truncate border-red-500/70 bg-red-950/65 text-red-200';
    } else if (ui.pendingOp === 'move') {
      bannerMsg = tgtEmpty
        ? `MOVE ${formatSceneCode(selScene)} → ${formatSceneCode(tgt)} (REFS FOLLOW)`
        : `⚠ MOVE OVERWRITES ${formatSceneCode(tgt)} (${tgtRefs.songCount}× REFS)`;
      if (!tgtEmpty) bannerCls = 'rounded border px-2 py-1 text-[9px] font-bold truncate border-red-500/70 bg-red-950/65 text-red-200';
    } else if (ui.pendingOp === 'swap') {
      bannerMsg = `SWAP ${formatSceneCode(selScene)} ↔ ${formatSceneCode(tgt)} (REFS STAY INTACT)`;
      bannerCls = 'rounded border px-2 py-1 text-[9px] font-bold truncate border-cyan-400/70 bg-cyan-950/60 text-cyan-200';
    } else if (ui.pendingOp === 'clear') {
      bannerMsg = refs.totalRefs > 0
        ? `⚠ CLEAR ${formatSceneCode(selScene)} · USED ${refs.songCount}× SONG, ${refs.chainCount}× CHAIN`
        : `⚠ CONFIRM CLEAR ${formatSceneCode(selScene)} (ALL 7 TRACKS)`;
      bannerCls = 'rounded border px-2 py-1 text-[9px] font-bold truncate border-red-500/70 bg-red-950/65 text-red-200';
    } else if (ui.pendingOp === 'clearSong') {
      bannerMsg = `⚠ CLEAR ALL ${blocks.length} SONG BLOCKS (LIBRARY SCENES KEPT)`;
      bannerCls = 'rounded border px-2 py-1 text-[9px] font-bold truncate border-red-500/70 bg-red-950/65 text-red-200';
    }

    setClass(panelRefs.opBanner, bannerCls);
    setText(panelRefs.opBanner, bannerMsg);
    setHidden(panelRefs.opBanner, false);
  } else {
    setHidden(panelRefs.opBanner, true);
  }

  // Show 7x16 overview of the selected scene (or destination preview when picking target)
  const previewScene = (ui.pendingOp === 'copy' || ui.pendingOp === 'move' || ui.pendingOp === 'swap')
    ? ui.targetScene
    : selScene;
  const showPlayhead = state.isPlaying && previewScene === state.currentScene;
  syncSceneOverviewGrid(panelRefs.gridRefs, previewScene, { compact: true, showPlayhead });

  setText(panelRefs.refsLine, `${formatSceneCode(selScene)} REFS: ${refs.songCount} SONG · ${refs.chainCount} CHAIN`);
  setText(panelRefs.undoLine, undo.canUndo ? `UNDO: ${undo.count} (${undo.lastLabel})` : 'UNDO: 0');
  setClass(panelRefs.feedback, `text-[9px] px-2 py-1 rounded border ${TONE_COLORS[ui.feedbackTone] || TONE_COLORS.neutral} truncate`);
  setText(panelRefs.feedback, ui.feedbackText);
}

function mountProjectView(panel) {
  resetPanelMount(panel, 'project');
  panel.innerHTML = `
    <div class="flex items-center justify-between text-[10px] border-b border-zinc-800 pb-1 gap-2">
      <span data-ref="title" class="font-extrabold text-amber-300 truncate">PROJECT // UNTITLED</span>
      <span data-ref="dirtyTag" class="text-[9px] px-1.5 py-0.5 rounded bg-zinc-800 text-zinc-300 font-bold shrink-0">CLEAN</span>
    </div>

    <div class="grid grid-cols-3 gap-1.5 my-1 text-[9px]">
      <div class="bg-black/55 border border-zinc-800 rounded px-1.5 py-1">
        <div class="text-[8px] text-zinc-500">SAMPLES</div>
        <div data-ref="bankInfo" class="font-extrabold text-emerald-300">00/19</div>
      </div>
      <div class="bg-black/55 border border-zinc-800 rounded px-1.5 py-1">
        <div class="text-[8px] text-zinc-500">SCENES USED</div>
        <div data-ref="sceneInfo" class="font-extrabold text-cyan-300">00/64</div>
      </div>
      <div class="bg-black/55 border border-zinc-800 rounded px-1.5 py-1">
        <div class="text-[8px] text-zinc-500">SONG EXPORT</div>
        <div data-ref="songInfo" class="font-extrabold text-amber-300 truncate">NO SONG</div>
      </div>
    </div>

    <div data-ref="statusCard" class="bg-black/55 border border-zinc-800 rounded-lg px-2 py-1.5 flex flex-col gap-1 my-auto">
      <div data-ref="statusTitle" class="text-[9.5px] font-extrabold text-white truncate">LOCAL STORAGE &amp; .MMT CONTAINER</div>
      <div data-ref="statusDetail" class="text-[8.5px] text-zinc-300 leading-snug"></div>
      <div data-ref="progressWrap" class="hidden w-full h-2 bg-zinc-900 rounded overflow-hidden border border-zinc-700">
        <div data-ref="progressBar" class="h-full bg-cyan-400" style="width: 0%"></div>
      </div>
    </div>

    <div data-ref="feedback" class="text-[9px] px-2 py-1 rounded border truncate"></div>
  `;
  panelRefs = {
    title: panel.querySelector('[data-ref="title"]'),
    dirtyTag: panel.querySelector('[data-ref="dirtyTag"]'),
    bankInfo: panel.querySelector('[data-ref="bankInfo"]'),
    sceneInfo: panel.querySelector('[data-ref="sceneInfo"]'),
    songInfo: panel.querySelector('[data-ref="songInfo"]'),
    statusCard: panel.querySelector('[data-ref="statusCard"]'),
    statusTitle: panel.querySelector('[data-ref="statusTitle"]'),
    statusDetail: panel.querySelector('[data-ref="statusDetail"]'),
    progressWrap: panel.querySelector('[data-ref="progressWrap"]'),
    progressBar: panel.querySelector('[data-ref="progressBar"]'),
    feedback: panel.querySelector('[data-ref="feedback"]')
  };
}

function renderLeftProjectContext(panel) {
  if (activePanelKey !== 'project') mountProjectView(panel);

  const proj = state.project;
  const ui = state.projectUI;
  const loaded = cachedLoadedCount;
  const popScenes = countPopulatedScenes();
  const blocks = state.song?.blocks || [];
  const songDurSec = blocks.length * getBarDurationSec(state.bpm);

  setText(panelRefs.title, `PROJECT // ${proj.name}`);
  setText(panelRefs.dirtyTag, proj.dirty ? '● UNSAVED' : (proj.lastSavedAt ? '✓ SAVED' : 'CLEAN'));
  setClass(
    panelRefs.dirtyTag,
    proj.dirty
      ? 'text-[9px] px-1.5 py-0.5 rounded bg-amber-500/25 border border-amber-400/70 text-amber-300 font-extrabold shrink-0'
      : 'text-[9px] px-1.5 py-0.5 rounded bg-emerald-950/70 border border-emerald-500/40 text-emerald-300 font-bold shrink-0'
  );

  setText(panelRefs.bankInfo, `${String(loaded).padStart(2, '0')}/19 USER`);
  setText(panelRefs.sceneInfo, `${String(popScenes).padStart(2, '0')}/64 USED`);
  setText(panelRefs.songInfo, blocks.length > 0 ? `${blocks.length}B · ${formatDuration(songDurSec)}` : 'NO SONG YET');

  if (ui.isBusy) {
    setClass(panelRefs.statusCard, 'bg-cyan-950/45 border border-cyan-400/60 rounded-lg px-2 py-1.5 flex flex-col gap-1 my-auto');
    setText(panelRefs.statusTitle, ui.busyLabel || 'PROCESSING...');
    setText(panelRefs.statusDetail, 'Deterministic 44.1kHz / 16-bit stereo PCM · Metronome excluded');
    setHidden(panelRefs.progressWrap, false);
    if (panelRefs.progressBar) {
      panelRefs.progressBar.style.width = `${Math.round(Math.max(5, Math.min(100, (ui.exportProgress || 0) * 100)))}%`;
    }
  } else if (ui.pendingAction) {
    setClass(panelRefs.statusCard, 'bg-red-950/55 border border-red-500/75 rounded-lg px-2 py-1.5 flex flex-col gap-1 my-auto');
    setHidden(panelRefs.progressWrap, true);
    const pa = ui.pendingAction;
    if (pa.type === 'new') {
      setText(panelRefs.statusTitle, '⚠ UNSAVED CHANGES — CONFIRM NEW PROJECT');
      setText(panelRefs.statusDetail, 'Starting NEW resets to 00/19 empty slots and 64 empty scenes. Tap CONFIRM or CANCEL on right.');
    } else if (pa.type === 'load') {
      setText(panelRefs.statusTitle, `⚠ UNSAVED CHANGES — LOAD "${pa.projectName}"?`);
      setText(panelRefs.statusDetail, 'Current unsaved session will be replaced transactionally after validation. Confirm on right.');
    } else if (pa.type === 'delete') {
      setText(panelRefs.statusTitle, `⚠ DELETE LOCAL PROJECT "${pa.projectName}"?`);
      setText(panelRefs.statusDetail, 'Removes local IndexedDB copy permanently. Exported .mmt files are unaffected.');
    } else if (pa.type === 'import') {
      setText(panelRefs.statusTitle, `⚠ UNSAVED CHANGES — IMPORT .MMT?`);
      setText(panelRefs.statusDetail, 'File is validated & decoded in staging first; invalid archives never overwrite current work.');
    }
  } else {
    setClass(panelRefs.statusCard, 'bg-black/55 border border-zinc-800 rounded-lg px-2 py-1.5 flex flex-col gap-1 my-auto');
    setHidden(panelRefs.progressWrap, true);
    const h = ui.storageHealth || {};
    const usageStr = Number.isFinite(h.usageBytes)
      ? `USED ${formatByteSize(h.usageBytes)}${Number.isFinite(h.quotaBytes) ? ` / ${formatByteSize(h.quotaBytes)}` : ''}`
      : `${ui.savedProjects.length} LOCAL PROJECT(S)`;
    setText(panelRefs.statusTitle, `STORAGE: ${usageStr} · .MMT v1 PORTABLE`);
    setText(panelRefs.statusDetail, h.evictionNotice || 'Safari may evict local storage · export .mmt files for safe backup.');
  }

  setClass(panelRefs.feedback, `text-[9px] px-2 py-1 rounded border ${TONE_COLORS[ui.feedbackTone] || TONE_COLORS.neutral} truncate`);
  setText(panelRefs.feedback, ui.feedbackText);
}

export function renderLeftContextPanel() {
  const panel = getEl('leftContextPanel');
  if (!panel) return;
  const modeName = DECK_MODES[state.modeIndex];

  if (modeName === 'SAMPLER') {
    renderLeftSamplerContext(panel);
  } else if (modeName === 'CHORDMATIK') {
    renderLeftChordMatiKContext(panel);
  } else if (modeName === 'SEQ') {
    renderLeftSequencerContext(panel);
  } else if (modeName === 'SONG') {
    renderLeftSongContext(panel);
  } else if (modeName === 'PROJECT') {
    renderLeftProjectContext(panel);
  } else {
    renderLeftMutateContext(panel);
  }
}

function updateStateBadge() {
  const stateBadge = getEl('hudStateBadge');
  if (!stateBadge) return;
  if (state.samplerUI.recordStatus === 'recording') {
    setText(stateBadge, `● MIC REC // S${formatSlotNumber(state.samplerUI.targetSlot)}`);
    setClass(stateBadge, 'bg-red-600 text-white px-2 py-0.5 rounded font-bold tracking-wide animate-pulse');
  } else if (state.samplerUI.recordStatus === 'requesting') {
    setText(stateBadge, 'MIC PERMISSION...');
    setClass(stateBadge, 'bg-amber-500 text-black px-2 py-0.5 rounded font-bold tracking-wide');
  } else if (state.samplerUI.previewSlot !== null) {
    setText(stateBadge, `▶ PREVIEW // S${formatSlotNumber(state.samplerUI.previewSlot)}`);
    setClass(stateBadge, 'bg-[#2f80ed] text-white px-2 py-0.5 rounded font-bold tracking-wide');
  } else if (state.isPlaying && state.metronome?.countInActive) {
    setText(stateBadge, `COUNT-IN ${(state.metronome.countInBeat || 0) + 1}/4`);
    setClass(stateBadge, 'bg-amber-400 text-black px-2 py-0.5 rounded font-extrabold tracking-wide animate-pulse');
  } else if (state.isRecording) {
    const prefix = state.transportMode === 'CHAIN'
      ? `● CHN ${(state.chain?.playingChainIndex || 0) + 1}/${state.chain?.scenes?.length || 1}`
      : '● LIVE REC';
    setText(stateBadge, `${prefix} // S${String(state.currentStep + 1).padStart(2, '0')}`);
    setClass(stateBadge, 'bg-red-600 text-white px-2 py-0.5 rounded font-bold tracking-wide animate-pulse');
  } else if (state.isPlaying) {
    const prefix = state.transportMode === 'SONG'
      ? `▶ B${(state.song?.playingBlockIndex || 0) + 1}/${state.song?.blocks?.length || 0}`
      : (state.transportMode === 'CHAIN'
        ? `▶ C${(state.chain?.playingChainIndex || 0) + 1}/${state.chain?.scenes?.length || 1}`
        : '▶');
    setText(stateBadge, `${prefix} S${String(state.currentStep + 1).padStart(2, '0')}/16 // ${state.bpm}`);
    setClass(stateBadge, 'bg-emerald-600 text-white px-2 py-0.5 rounded font-bold tracking-wide');
  } else {
    setText(stateBadge, `READY // ${state.bpm} BPM`);
    setClass(stateBadge, 'bg-[#d93829] text-white px-2 py-0.5 rounded font-bold tracking-wide');
  }
}

function updateAutoStatusBadges(autoCount) {
  setTextById('autoStepCountLabel', `AUTO STEPS: ${autoCount}/16`);
  if (DECK_MODES[state.modeIndex] === 'MUTATE') {
    setTextById('deckSubTag', `AUTO ${autoCount}/16`);
  }

  const hudAuto = getEl('hudAutoStatus');
  const joyRing = getEl('joystickRing');

  if (state.isPlaying && state.isRecording) {
    setText(hudAuto, 'AUTO: REC ●');
    setClass(hudAuto, 'px-2 py-0.5 rounded bg-red-950 border border-red-500 text-[9px] font-bold text-red-300 animate-pulse');
    setClass(joyRing, 'p-1 rounded-full border-2 border-red-500 shadow-[0_0_12px_rgba(239,68,68,0.6)]');
  } else if (state.isPlaying && autoCount > 0) {
    setText(hudAuto, `AUTO: PLAY (${autoCount})`);
    setClass(hudAuto, 'px-2 py-0.5 rounded bg-emerald-950 border border-emerald-500 text-[9px] font-bold text-emerald-300');
    setClass(joyRing, 'p-1 rounded-full border-2 border-emerald-400 shadow-[0_0_12px_rgba(52,211,153,0.5)]');
  } else if (autoCount > 0) {
    setText(hudAuto, `AUTO: ARMED (${autoCount})`);
    setClass(hudAuto, 'px-2 py-0.5 rounded bg-zinc-900 border border-emerald-500/50 text-[9px] font-bold text-emerald-400');
    setClass(joyRing, 'p-1 rounded-full border-2 border-emerald-500/60');
  } else {
    setText(hudAuto, 'AUTO: OFF');
    setClass(hudAuto, 'px-2 py-0.5 rounded bg-zinc-900 border border-zinc-700 text-[9px] font-bold text-zinc-400');
    setClass(joyRing, 'p-1 rounded-full border-2 border-zinc-600');
  }
}

/**
 * Ultra-lightweight playback tick HUD update called on every visual step.
 * Touches ONLY the step badge text node and a single container data-playhead-step
 * attribute (zero innerHTML, zero class churn, zero scene scans, zero waveform redraws).
 */
export function updateVisualStepHUD({ stepIndex, sceneIndex, autoChanged = false } = {}) {
  updateStateBadge();

  const curStep = typeof stepIndex === 'number' ? stepIndex : state.currentStep;
  const curScene = typeof sceneIndex === 'number' ? sceneIndex : state.currentScene;

  if (autoChanged) {
    const autoCount = countTrackAutoSteps(curScene, state.activeTrack);
    updateAutoStatusBadges(autoCount);
  }

  const modeName = DECK_MODES[state.modeIndex];

  if (modeName === 'SEQ' && activePanelKey === 'seq:overview' && panelRefs) {
    if (state.queuedScene === null) {
      const nextPlayhead = state.isPlaying ? curStep : -1;
      setGridPlayheadStep(panelRefs.gridRefs, nextPlayhead);
      lastOverviewPlayhead = nextPlayhead;

      if (autoChanged && curStep >= 0 && curStep < STEP_COUNT) {
        setClass(
          panelRefs.gridRefs.cells[state.activeTrack][curStep],
          computeOverviewCellClass(state.scenes[curScene], state.activeTrack, curStep, { compact: false })
        );
      }
    }

    if (autoChanged && curStep === state.sequencerUI.selectedStep) {
      const stepObj = state.scenes[curScene][state.activeTrack][curStep];
      setText(
        panelRefs.autoTag,
        (stepObj.autoX !== null || stepObj.autoY !== null)
          ? `XY(${stepObj.autoX?.toFixed(1) ?? '0'},${stepObj.autoY?.toFixed(1) ?? '0'})`
          : 'NO AUTO'
      );
    }
    return;
  }

  if (modeName === 'SONG' && activePanelKey === 'song' && panelRefs) {
    const previewScene = (state.songUI.pendingOp === 'copy' || state.songUI.pendingOp === 'move' || state.songUI.pendingOp === 'swap')
      ? state.songUI.targetScene
      : state.songUI.selectedScene;
    const nextPlayhead = (state.isPlaying && previewScene === curScene) ? curStep : -1;
    setGridPlayheadStep(panelRefs.gridRefs, nextPlayhead);
    return;
  }

  if (modeName === 'MUTATE' && activePanelKey === 'mutate' && panelRefs) {
    const nextPlayhead = state.isPlaying ? curStep : -1;
    setMutatePlayheadStep(panelRefs.autoBar, nextPlayhead);
    lastMutatePlayhead = nextPlayhead;

    if (autoChanged && curStep >= 0 && curStep < STEP_COUNT) {
      const steps = state.scenes[curScene][state.activeTrack];
      setMutateAutoCellFlag(panelRefs.autoCells[curStep], steps[curStep]);
      const autoCount = countTrackAutoSteps(curScene, state.activeTrack);
      const pointCount = countTrackAutoPoints(steps);
      setText(panelRefs.autoCount, `${autoCount}/16 ST · ${pointCount} PTS`);
    }
  }
}

/**
 * Lightweight 60fps X/Y visual update called during active joystick dragging
 * or audio-clock replay without rebuilding left-display DOM.
 */
export function syncLiveJoystickReadout(nx, ny, sourceTag = null) {
  const xStr = (nx >= 0 ? '+' : '') + nx.toFixed(2);
  const yStr = (ny >= 0 ? '+' : '') + ny.toFixed(2);

  setText(getEl('hudXyReadout'), `${xStr} / ${yStr}`);

  if (activePanelKey === 'mutate' && panelRefs) {
    syncMutateTelemetryReadouts(nx, ny, sourceTag);
  }
}

/**
 * Lightweight live automation recording sync during PLAY + REC joystick drag.
 * Updates only the recorded step cell and count via data attributes — never rebuilds DOM.
 */
export function syncLiveAutoStep(stepIndex, newlyRecorded = false) {
  const curScene = state.currentScene;
  const curTrack = state.activeTrack;
  if (stepIndex < 0 || stepIndex >= STEP_COUNT) return;

  const steps = state.scenes[curScene]?.[curTrack];
  if (!steps) return;

  if (newlyRecorded) {
    const autoCount = countTrackAutoSteps(curScene, curTrack);
    updateAutoStatusBadges(autoCount);
    if (activePanelKey === 'mutate' && panelRefs) {
      const pointCount = countTrackAutoPoints(steps);
      setText(panelRefs.autoCount, `${autoCount}/16 ST · ${pointCount} PTS`);
    }
  }

  if (activePanelKey === 'mutate' && panelRefs) {
    if (newlyRecorded) {
      setMutateAutoCellFlag(panelRefs.autoCells[stepIndex], steps[stepIndex]);
    }
  } else if (activePanelKey === 'seq:overview' && panelRefs) {
    if (newlyRecorded && state.queuedScene === null) {
      setClass(
        panelRefs.gridRefs.cells[curTrack][stepIndex],
        computeOverviewCellClass(state.scenes[curScene], curTrack, stepIndex, { compact: false })
      );
    }
    if (stepIndex === state.sequencerUI.selectedStep) {
      const stepObj = steps[stepIndex];
      setText(
        panelRefs.autoTag,
        stepHasAutomation(stepObj)
          ? `XY(${stepObj.autoX?.toFixed(1) ?? '0'},${stepObj.autoY?.toFixed(1) ?? '0'})`
          : 'NO AUTO'
      );
    }
  }
}

/**
 * Lightweight STRUM rate text sync while dragging the ChordMatiK STRUM slider.
 */
export function syncLiveStrumReadout(strumMs) {
  if (activePanelKey !== 'chordmatik' || !panelRefs) return;
  const trk = state.tracks[state.activeTrack];
  if (trk && trk.voiceMode === 'MONO') return;
  setText(panelRefs.rateValue, `${strumMs}ms`);
}

/**
 * Lightweight voicing name sync on rapid ChordMatiK pad strikes.
 */
export function syncLiveChordVoicing(voicingName) {
  if (activePanelKey !== 'chordmatik' || !panelRefs) return;
  setText(panelRefs.lastVoicing, voicingName);
}

/**
 * Lightweight recording timer tick update for Left Display.
 */
export function syncLeftRecordTimer(elapsedMs) {
  const el = (activePanelKey === 'sampler:record' && panelRefs)
    ? panelRefs.timer
    : getEl('leftRecordTimer');
  setText(el, formatRecordTimer(elapsedMs));
}

export function updateAllHUD() {
  const modeName = DECK_MODES[state.modeIndex];
  const loaded = getLoadedCount();
  cachedLoadedCount = loaded;
  const loadedStr = String(loaded).padStart(2, '0');
  const sceneStr = String(state.currentScene + 1).padStart(2, '0');
  const queuedStr = state.queuedScene !== null ? String(state.queuedScene + 1).padStart(2, '0') : null;
  const trk = state.tracks[state.activeTrack];
  const autoCount = countTrackAutoSteps(state.currentScene, state.activeTrack);

  setTextById('hudModeJp', JP_MODE_TITLES[modeName]);
  setTextById('hudModeLabel', MODE_DISPLAY_LABELS[modeName]);
  setTextById('deckJpTag', JP_MODE_TITLES[modeName]);

  if (modeName === 'SAMPLER') {
    setTextById('deckSubTag', loaded === 0 ? '00/19 EMPTY' : `${loadedStr}/19 SLOTS`);
  } else if (modeName === 'CHORDMATIK') {
    const scale = getScale(state.chordmatik.scaleMode);
    setTextById('deckSubTag', `${state.chordmatik.subMode} // ${ROOT_NOTES[state.chordmatik.rootIndex].name} ${scale.shortLabel}`);
  } else if (modeName === 'SEQ') {
    setTextById('deckSubTag', queuedStr ? `SCN ${sceneStr}→${queuedStr}` : `SCN ${sceneStr}/64`);
  } else if (modeName === 'SONG') {
    const blkCount = state.song?.blocks?.length || 0;
    setTextById('deckSubTag', `${state.transportMode} // ${blkCount}B SONG`);
  } else if (modeName === 'PROJECT') {
    setTextById('deckSubTag', state.project?.dirty ? 'UNSAVED ●' : 'CLEAN');
  } else {
    setTextById('deckSubTag', `AUTO ${autoCount}/16`);
  }

  setTextById('headerSceneDisplay', `${sceneStr}/64`);
  const queuedBadge = getEl('headerSceneQueued');
  if (queuedBadge) {
    if (queuedStr) {
      setText(queuedBadge, `→${queuedStr}`);
      setHidden(queuedBadge, false);
    } else {
      setHidden(queuedBadge, true);
    }
  }

  // Global Left Queued-Scene Banner (visible across all modes when next-bar switch is queued)
  const leftQueuedBanner = getEl('leftQueuedBanner');
  if (leftQueuedBanner) {
    if (queuedStr) {
      const qInfo = summarizeScene(state.queuedScene);
      setTextById('leftQueuedText', `QUEUED NEXT BAR: SCN ${sceneStr} → SCN ${queuedStr}`);
      setTextById('leftQueuedMeta', qInfo.totalEvents > 0 || qInfo.autoSteps > 0
        ? `${qInfo.activeTracks}/7 TRKS · ${qInfo.totalEvents} EV`
        : 'EMPTY SCENE');
      setHidden(leftQueuedBanner, false);
    } else {
      setHidden(leftQueuedBanner, true);
    }
  }

  const hudSceneText = queuedStr
    ? `SCN ${sceneStr} → ${queuedStr}`
    : (state.transportMode === 'SONG' && state.song?.blocks?.length
      ? `SONG ${(state.song.playingBlockIndex || 0) + 1}/${state.song.blocks.length} · S${sceneStr}`
      : (state.transportMode === 'CHAIN'
        ? `CHN ${(state.chain?.playingChainIndex || 0) + 1}/${state.chain?.scenes?.length || 1} · S${sceneStr}`
        : `SCN ${sceneStr}/64`));
  setTextById('hudSceneLabel', hudSceneText);
  setTextById('headerBpmDisplay', String(state.bpm));
  setTextById('headerBankPill', `BANK ${loadedStr}/19`);

  // Passive Left Audio Indicator
  const leftAudioLed = getEl('leftAudioLed');
  const leftAudioLabel = getEl('leftAudioLabel');
  if (leftAudioLed && leftAudioLabel) {
    setClass(
      leftAudioLed,
      state.audioEnabled ? 'w-1.5 h-1.5 rounded-full bg-emerald-400' : 'w-1.5 h-1.5 rounded-full bg-zinc-600'
    );
    setText(leftAudioLabel, state.audioEnabled ? 'ON' : 'OFF');
    setClass(
      leftAudioLabel,
      state.audioEnabled ? 'text-[9px] font-bold text-emerald-300' : 'text-[9px] font-bold text-zinc-500'
    );
  }

  const assignedSlotObj = trk.assignedSlot !== null ? state.soundbank[trk.assignedSlot] : null;
  const slotTag = assignedSlotObj && assignedSlotObj.loaded
    ? `S${formatSlotNumber(trk.assignedSlot)} ${assignedSlotObj.name}`
    : 'EMPTY';

  const hudTrackEl = getEl('hudTrackLabel');
  if (hudTrackEl) {
    setText(hudTrackEl, `TRK ${trk.id} [${trk.muted ? 'MUTE' : slotTag}]`);
    setClass(hudTrackEl, trk.muted ? 'text-[10px] font-bold text-red-400' : 'text-[10px] font-bold text-emerald-300');
  }

  setTextById('routingSummaryText', `BANK[${loadedStr}/19] → TRK ${trk.id} [${slotTag}]`);
  updateAutoStatusBadges(autoCount);
  updateStateBadge();
  renderLeftContextPanel();
}

export function showChordCallout(label) {
  const banner = getEl('hudCenterCallout');
  const txt = getEl('hudChordBigText');
  if (!banner || !txt) return;
  setText(txt, label);
  setHidden(banner, false);
  clearTimeout(state.chordCalloutTimer);
  state.chordCalloutTimer = setTimeout(() => setHidden(banner, true), 1000);
}

function ensureSkyGradients(h) {
  if (!ps1Ctx || (skyNormalGrad && skyAlertGrad && skyGradHeight === h)) return;
  skyGradHeight = h;

  skyNormalGrad = ps1Ctx.createLinearGradient(0, 0, 0, h);
  skyNormalGrad.addColorStop(0, '#070f1f');
  skyNormalGrad.addColorStop(0.55, '#122747');
  skyNormalGrad.addColorStop(1, '#070a12');

  skyAlertGrad = ps1Ctx.createLinearGradient(0, 0, 0, h);
  skyAlertGrad.addColorStop(0, '#290808');
  skyAlertGrad.addColorStop(0.55, '#471010');
  skyAlertGrad.addColorStop(1, '#08090c');
}

function compareFaceDepth(a, b) {
  return b.z - a.z;
}

function animatePS1Display(nowMs) {
  if (!ps1Canvas || !ps1Ctx) return;

  // Pace to <= ~60fps (prevents 120Hz iPad ProMotion from burning 2x CPU/GPU frames)
  const rawDtMs = lastRafTimestamp ? (nowMs - lastRafTimestamp) : 16.67;
  if (lastRafTimestamp && rawDtMs < 15.0) {
    requestAnimationFrame(animatePS1Display);
    return;
  }
  lastRafTimestamp = nowMs;
  const dtNorm = Math.min(2.5, Math.max(0.25, rawDtMs / 16.667));

  const w = ps1Canvas.width;
  const h = ps1Canvas.height;
  const halfW = w * 0.5;
  const halfH = h * 0.5;
  const t = nowMs * 0.001;

  state.visualPulse *= Math.pow(0.89, dtNorm);
  if (state.visualPulse < 0.001) state.visualPulse = 0;

  let jx = state.joystick.x;
  let jy = state.joystick.y;
  let xySource = state.joystick.isDragging ? 'live' : 'neutral';

  if (typeof getActiveTrackEffectiveXYCb === 'function') {
    const eff = getActiveTrackEffectiveXYCb(state.activeTrack);
    if (eff) {
      jx = eff.x;
      jy = eff.y;
      xySource = eff.source;
      if (state.isPlaying && !state.joystick.isDragging && !state.joystick.springReturning) {
        if (typeof onReplayVisualXYCb === 'function') {
          onReplayVisualXYCb(jx, jy);
        }
        syncLiveJoystickReadout(jx, jy, xySource);
      }
    }
  }

  const joyMag = Math.min(1, Math.hypot(jx, jy));

  // 1. 90s Japanese PS1 Horizon Gradient (cached)
  ensureSkyGradients(h);
  const alertMode = state.isRecording || state.samplerUI.recordStatus === 'recording' || joyMag > 0.72;
  ps1Ctx.fillStyle = alertMode ? skyAlertGrad : skyNormalGrad;
  ps1Ctx.fillRect(0, 0, w, h);

  // 2. Retro Perspective Floor Grid (batched single path stroke)
  ps1Ctx.strokeStyle = state.isPlaying ? 'rgba(56, 189, 248, 0.36)' : 'rgba(120, 155, 200, 0.22)';
  ps1Ctx.lineWidth = 1;
  const horizon = h * 0.56;
  const zScroll = (t * (state.isPlaying ? state.bpm / 45 : 0.35)) % 1;

  ps1Ctx.beginPath();
  for (let i = -6; i <= 6; i++) {
    ps1Ctx.moveTo(halfW + i * 11, horizon);
    ps1Ctx.lineTo(halfW + i * 52, h);
  }
  for (let r = 0; r < 6; r++) {
    const p = (r + zScroll) / 6;
    const y = Math.round(horizon + Math.pow(p, 1.7) * (h - horizon));
    ps1Ctx.moveTo(0, y);
    ps1Ctx.lineTo(w, y);
  }
  ps1Ctx.stroke();

  // 3. 19-Slot Soundbank Orbit Ring (Wireframe for 0/19 empty, solid for loaded)
  const loadedCount = cachedLoadedCount;
  for (let i = 0; i < 19; i++) {
    const theta = (i / 19) * Math.PI * 2 + t * 0.6;
    const ox = Math.round(halfW + Math.cos(theta) * 85);
    const oy = Math.round(halfH + Math.sin(theta) * 24);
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
  rotY += (0.018 * (state.isPlaying ? 1.8 : 0.75) + jx * 0.045) * dtNorm;
  const rotX = 0.35 + Math.sin(t * 1.2) * 0.16 + jy * 0.65;
  const meshScale = 34 + state.visualPulse * 11 + loadedCount * 0.35;

  const cosY = Math.cos(rotY);
  const sinY = Math.sin(rotY);
  const cosX = Math.cos(rotX);
  const sinX = Math.sin(rotX);
  const snap = joyMag > 0.6 ? 2.5 : 1.5;
  const fov = 4.2;

  for (let idx = 0; idx < POLY_VERTS.length; idx++) {
    const v = POLY_VERTS[idx];
    let x = v[0];
    let y = v[1];
    let z = v[2];

    if (joyMag > 0.04) {
      x += Math.sin(t * 7 + idx * 1.7) * jx * 0.52;
      y += Math.cos(t * 6 + idx * 1.3) * jy * 0.48;
      z += Math.sin(t * 5 + idx) * joyMag * 0.32;
    }

    const x1 = x * cosY - z * sinY;
    const z1 = z * cosY + x * sinY;
    const y2 = y * cosX - z1 * sinX;
    const z2 = z1 * cosX + y * sinX;
    const persp = fov / (fov + z2 + 2.2);

    const out = projectedVerts[idx];
    out.x = Math.round((halfW + x1 * meshScale * persp) / snap) * snap;
    out.y = Math.round((halfH - y2 * meshScale * persp) / snap) * snap;
    out.z = z2;
  }

  for (let i = 0; i < sortedFaces.length; i++) {
    const entry = sortedFaces[i];
    const fv = entry.f.v;
    const v0 = projectedVerts[fv[0]];
    const v1 = projectedVerts[fv[1]];
    const v2 = projectedVerts[fv[2]];
    entry.v0 = v0;
    entry.v1 = v1;
    entry.v2 = v2;
    entry.z = (v0.z + v1.z + v2.z) / 3;
  }
  sortedFaces.sort(compareFaceDepth);

  const isEmptySamplerWire = loadedCount === 0 && DECK_MODES[state.modeIndex] === 'SAMPLER';
  for (let i = 0; i < sortedFaces.length; i++) {
    const { f, v0, v1, v2, z } = sortedFaces[i];
    const cross = (v1.x - v0.x) * (v2.y - v0.y) - (v1.y - v0.y) * (v2.x - v0.x);
    if (cross < 0) continue;

    const shade = Math.max(0.35, Math.min(1.25, 0.95 - z * 0.25 + state.visualPulse * 0.3));
    const r = Math.min(255, Math.round(f.rgb[0] * shade));
    const g = Math.min(255, Math.round(f.rgb[1] * shade));
    const b = Math.min(255, Math.round(f.rgb[2] * shade));

    ps1Ctx.beginPath();
    ps1Ctx.moveTo(v0.x, v0.y);
    ps1Ctx.lineTo(v1.x, v1.y);
    ps1Ctx.lineTo(v2.x, v2.y);
    ps1Ctx.closePath();

    if (isEmptySamplerWire) {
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
  }

  // 5. Passive 2D PS1 Mutator Radar (rendered only when Mutate left panel is active)
  if (activePanelKey === 'mutate' && panelRefs && panelRefs.radarCanvas) {
    drawPS1MutateRadar(panelRefs.radarCanvas, jx, jy, t, xySource);
  }

  requestAnimationFrame(animatePS1Display);
}

export function startPS1Display({ getActiveTrackEffectiveXY, onReplayVisualXY } = {}) {
  if (typeof getActiveTrackEffectiveXY === 'function') {
    getActiveTrackEffectiveXYCb = getActiveTrackEffectiveXY;
  }
  if (typeof onReplayVisualXY === 'function') {
    onReplayVisualXYCb = onReplayVisualXY;
  }
  ps1Canvas = document.getElementById('ps1Canvas');
  if (!ps1Canvas) return;
  ps1Ctx = ps1Canvas.getContext('2d');
  if (!ps1Ctx || rafRunning) return;
  cachedLoadedCount = getLoadedCount();
  ensureSkyGradients(ps1Canvas.height);
  rafRunning = true;
  lastRafTimestamp = 0;
  requestAnimationFrame(animatePS1Display);
}
