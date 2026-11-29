/**
 * MiniMatik — Display & Control UX Retrofit Structural & Contract Tests
 *
 * Enforces the binding product UX rule:
 * - LEFT DISPLAY = SEE & UNDERSTAND (strictly non-interactive)
 * - RIGHT CONTROL SURFACE = TOUCH & PLAY (100% of all user interaction)
 * - No blocking modal overlays over right-side performance controls
 * - No regression to PR02–PR05 audio/sequencer boundaries
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

const indexHtml = fs.readFileSync(path.join(REPO_ROOT, 'index.html'), 'utf8');
const layoutCss = fs.readFileSync(path.join(REPO_ROOT, 'styles/layout.css'), 'utf8');
const displayJs = fs.readFileSync(path.join(REPO_ROOT, 'js/display.js'), 'utf8');

function extractBlock(html, startMarker, endMarker) {
  const start = html.indexOf(startMarker);
  assert.ok(start !== -1, `Missing start marker: ${startMarker}`);
  const end = html.indexOf(endMarker, start);
  assert.ok(end !== -1, `Missing end marker: ${endMarker}`);
  return html.slice(start, end + endMarker.length);
}

test('LEFT DISPLAY column exists and contains zero interactive controls or button affordances', () => {
  const leftBlock = extractBlock(indexHtml, '<aside id="leftDisplayColumn"', '</aside>');

  assert.match(leftBlock, /class="left-display-surface"/, 'Left display must apply .left-display-surface');
  assert.doesNotMatch(leftBlock, /<button\b/i, 'Left display must contain zero <button> elements');
  assert.doesNotMatch(leftBlock, /<input\b/i, 'Left display must contain zero <input> elements');
  assert.doesNotMatch(leftBlock, /<select\b/i, 'Left display must contain zero <select> elements');
  assert.doesNotMatch(leftBlock, /<textarea\b/i, 'Left display must contain zero <textarea> elements');
  assert.doesNotMatch(leftBlock, /<a\s+href=/i, 'Left display must contain zero links');
  assert.doesNotMatch(leftBlock, /role="(button|slider|tab)"/i, 'Left display must contain zero interactive ARIA roles');
  assert.doesNotMatch(leftBlock, /\bhw-btn\b/, 'Left display must not use tactile .hw-btn styling');
  assert.doesNotMatch(leftBlock, /\bcursor-pointer\b/, 'Left display must not visually imply tappability');
  assert.doesNotMatch(leftBlock, /\bonclick=/i, 'Left display must have no inline handlers');

  // Verify expected passive display regions exist on the left
  for (const id of ['ps1Canvas', 'leftContextPanel', 'leftQueuedBanner', 'routingSummaryText', 'headerBankPill']) {
    assert.match(leftBlock, new RegExp(`id="${id}"`), `Left display missing expected passive readout #${id}`);
  }
});

test('styles/layout.css enforces non-interactive left display and no-scroll two-column iPad split', () => {
  assert.match(layoutCss, /\.left-display-surface\s*\{[^}]*pointer-events:\s*none;/s);
  assert.match(layoutCss, /\.ipad-app-frame\s*\{[^}]*grid-template-columns:/s);
  assert.match(layoutCss, /\.ipad-app-frame\s*\{[^}]*overflow:\s*hidden;/s);
});

test('RIGHT CONTROL SURFACE owns all global, mode, track, transport, and joystick controls', () => {
  const rightBlock = extractBlock(indexHtml, '<main id="rightControlColumn"', '</main>');

  const requiredRightControlIds = [
    // Global controls (relocated from full-width header)
    'scenePrevBtn', 'sceneNextBtn', 'sceneJumpBtn',
    'bpmDownBtn', 'bpmUpBtn', 'audioToggleBtn',
    // Mode selector
    'modeRotaryDial',
    // Sampler controls & non-blocking contextual strips
    'sampleFileInput', 'soundbankGrid', 'samplerContextStrip',
    'samplerStripIdle', 'samplerStripAcquire', 'samplerStripRecord',
    'samplerStripAssign', 'samplerStripClear', 'samplerStripDecoding',
    'btnAcquireSlot', 'btnPreviewSample', 'btnAssignSlot', 'btnClearSlot',
    'btnOverlayRecord', 'btnOverlayImport', 'btnRecordStop', 'btnRecordCancel',
    'assignTrackGrid', 'btnClearConfirm', 'btnClearCancel',
    // ChordMatiK controls
    'cmKeyPrev', 'cmKeySelect', 'cmKeyNext', 'cmOctDown', 'cmOctUp', 'cmStrumSlider',
    // Sequencer controls & non-blocking contextual dock
    'btnSeqQuantize', 'btnStepDetail', 'btnRndSteps', 'btnCopyScene', 'btnClearSteps',
    'sequencerStepGrid', 'seqContextDock', 'seqDockDefault', 'seqDockDetail', 'seqDockCopy',
    'copyDestPrev', 'copyDestSelect', 'copyDestNext', 'copyDestPlus8',
    'btnCopySceneConfirm', 'btnCopySceneCancel',
    // Mutate controls & relocated X/Y Joystick
    'btnMutateCenter', 'btnMutateClearAuto', 'xTargetGroup', 'yTargetGroup',
    'joystickWell', 'joystickCap', 'btnJoyHoldToggle',
    // 7-Track bar & Transport
    'trackSelectorBar', 'btnTransportQuantize', 'btnFooterClrAuto',
    'btnPlay', 'btnStop', 'btnLiveRec'
  ];

  for (const id of requiredRightControlIds) {
    assert.match(rightBlock, new RegExp(`id="${id}"`), `Right control surface missing expected control #${id}`);
  }
});

test('blocking full-deck modal dialogs and stale bottom-left stick references are removed', () => {
  assert.doesNotMatch(indexHtml, /role="dialog"/i, 'Information-heavy blocking dialog modals must not cover right-side controls');
  assert.doesNotMatch(indexHtml, /id="samplerOverlay"/, 'Legacy blocking samplerOverlay modal must be removed');
  assert.doesNotMatch(indexHtml, /id="seqNoteDetailOverlay"/, 'Legacy blocking seqNoteDetailOverlay modal must be removed');
  assert.doesNotMatch(indexHtml, /id="seqCopySceneOverlay"/, 'Legacy blocking seqCopySceneOverlay modal must be removed');
  assert.doesNotMatch(indexHtml, /BOTTOM-LEFT STICK/i, 'Stale bottom-left joystick copy must be updated');
});

test('js/display.js remains strictly passive with zero DOM input event listeners', () => {
  assert.doesNotMatch(displayJs, /addEventListener\s*\(/, 'js/display.js must remain strictly passive with zero event listeners');
  assert.match(displayJs, /export function updateAllHUD\b/);
  assert.match(displayJs, /export function renderLeftContextPanel\b/);
  assert.match(displayJs, /export function updateVisualStepHUD\b/);
  assert.match(displayJs, /export function syncLiveJoystickReadout\b/);
  assert.match(displayJs, /export function syncLiveAutoStep\b/);
  assert.match(displayJs, /export function syncLiveStrumReadout\b/);
  assert.match(displayJs, /export function syncLiveChordVoicing\b/);
  assert.match(displayJs, /export function syncLeftRecordTimer\b/);
});

test('js/sequencer.js preserves persistent step buttons and avoids DOM rebuilds during playback ticks', () => {
  const sequencerJs = fs.readFileSync(path.join(REPO_ROOT, 'js/sequencer.js'), 'utf8');
  const handleVisualBlock = extractBlock(sequencerJs, 'function handleVisualStep(', '\n}');
  const renderGridBlock = extractBlock(sequencerJs, 'export function renderSequencerGrid()', '\n}');

  assert.doesNotMatch(handleVisualBlock, /\brenderSequencerGrid\s*\(/, 'handleVisualStep must not rebuild/re-render full step grid on every tick');
  assert.doesNotMatch(handleVisualBlock, /\bupdateAllHUD\s*\(/, 'handleVisualStep must use lightweight updateVisualStepHUD instead of full updateAllHUD');
  assert.match(handleVisualBlock, /\bupdateSequencerPlayhead\s*\(/, 'handleVisualStep must update playhead incrementally');
  assert.match(handleVisualBlock, /\bupdateVisualStepHUD\s*\(/, 'handleVisualStep must call lightweight updateVisualStepHUD');
  assert.doesNotMatch(renderGridBlock, /innerHTML\s*=/, 'renderSequencerGrid must not wipe/recreate step buttons via innerHTML');
  assert.match(sequencerJs, /function ensureSequencerGridBuilt\s*\(/, 'Step buttons must be created once via ensureSequencerGridBuilt');
});

test('js/mutate.js and js/chordmatik.js avoid full updateAllHUD() storms on continuous drag/input events', () => {
  const mutateJs = fs.readFileSync(path.join(REPO_ROOT, 'js/mutate.js'), 'utf8');
  const chordmatikJs = fs.readFileSync(path.join(REPO_ROOT, 'js/chordmatik.js'), 'utf8');
  const joyHandlerBlock = extractBlock(mutateJs, 'function handleJoystickPointer(', '\n}');

  assert.doesNotMatch(joyHandlerBlock, /\bupdateAllHUD\s*\(/, 'handleJoystickPointer must not call full updateAllHUD on pointermove');
  assert.match(joyHandlerBlock, /\bsyncLiveAutoStep\s*\(/, 'handleJoystickPointer must use lightweight syncLiveAutoStep during PLAY+REC');
  assert.match(chordmatikJs, /\bsyncLiveStrumReadout\s*\(/, 'STRUM slider input must use lightweight syncLiveStrumReadout');
  assert.match(chordmatikJs, /\bsyncLiveChordVoicing\s*\(/, 'ChordMatiK pad trigger must use lightweight syncLiveChordVoicing');
});

test('Six peer-level full pages exist in exact approved order on RIGHT CONTROL SURFACE with global transport & metronome', () => {
  const rightBlock = extractBlock(indexHtml, '<main id="rightControlColumn"', '</main>');

  // Verify exact tab order in DOM: SAMPLER, CHORDMATIK, SEQ, SONG, MUTATE, PROJECT
  const tabModes = [...rightBlock.matchAll(/role="tab"\s+data-mode="([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(tabModes, ['SAMPLER', 'CHORDMATIK', 'SEQ', 'SONG', 'MUTATE', 'PROJECT']);

  // Verify dedicated full deck panels exist for all 6 pages
  for (const mode of ['SAMPLER', 'CHORDMATIK', 'SEQ', 'SONG', 'MUTATE', 'PROJECT']) {
    assert.match(rightBlock, new RegExp(`id="deck-${mode}"`), `Missing dedicated deck panel #deck-${mode}`);
  }

  // Verify SONG / SCENE, PROJECT, Metronome/Count-In, and Transport mode controls reside strictly on the right
  for (const id of [
    'btnSongUndo', 'songSceneBankBar', 'songScenePadGrid', 'songArrangeGrid',
    'btnScnCopy', 'btnScnDuplicate', 'btnScnMove', 'btnScnSwap', 'btnScnInsert', 'btnScnClear',
    'btnChainPlayNow', 'btnChainRecNow', 'btnSongLoopToggle', 'btnSongPlayNow',
    'projectNameInput', 'btnProjNew', 'btnProjSave', 'btnProjSaveAs',
    'btnProjImportMmt', 'btnProjExportMmt', 'btnProjExportWav', 'projectSavedList',
    'btnTransportMetronome', 'btnTransportCountIn', 'transportChainAuthStrip'
  ]) {
    assert.match(rightBlock, new RegExp(`id="${id}"`), `Right control surface missing #${id}`);
  }
});


