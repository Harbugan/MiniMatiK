# Task Contract — Display & Control UX Retrofit

Status: READY FOR ANTIGRAVITY IMPLEMENTATION, pending explicit owner go-ahead.
Repository: Harbugan/MiniMatiK. Base: current main, including merged PR05 (#8).
Priority: NEXT, before PR06. Do not rename PR06 or PR07.
Scope: UI interaction/layout refactor only. No new audio features.

## Non-negotiable product rule
**LEFT DISPLAY = SEE & UNDERSTAND. RIGHT CONTROL SURFACE = TOUCH & PLAY.**

- The entire LEFT display is **non-interactive**. It is NOT a touch screen. It must not contain functional buttons, inputs, hit targets, drag handles, or gestures. It shows context, status, feedback, settings and parameter values, waveform/scene/note information, warnings and animations.
- ALL interaction must be on the RIGHT: navigation, track and scene changes, transport, soundbank actions, recording, editing, note changes, confirmations, cancellations, Mutator X/Y joystick, automation and settings controls.
- No global header, bottom bar, or overlay may quietly violate the rule. Static branding and passive indicators may remain outside the split, but interactive controls belong to the right control surface.
- Left-side UI must not visually imply it can be tapped. Left readouts should react immediately to right-hand controls.

## Source audit (verified from current main)
- `index.html`: split monitor/deck; scene buttons `scenePrevBtn`, `sceneNextBtn`, `sceneJumpBtn` in global header; `samplerOverlay`, `seqNoteDetailOverlay`, `seqCopySceneOverlay` are currently in-deck overlays; persistent bottom bar includes Mutator/track/transport.
- `js/app.js`: global control binding, scene selection, mode switches, overlay cleanup.
- `js/display.js`: PS1 HUD, queued-scene indicators, monitor animation.
- `js/sampler.js`: acquisition/record/assign/clear overlays.
- `js/sequencer.js`: Note Detail, Scene Copy, scene queue, step editing.
- `js/chordmatik.js`: pad/modifier gestures and musical settings.
- Inspect `js/mutate.js`, all CSS and the rest of the bottom-bar markup before moving joystick or controls. This is a code audit, not a claim that every flow has been physically tested.

## Implementation requirements

### 1. Global layout and navigation
- Preserve the recognizable MiniMatiK 1990s Japan / PS1 low-poly / Teenage Engineering visual identity, iPad 11-inch landscape, full viewport and no scrolling.
- Keep left display clearly separated from right interactive area; reorganize header and bottom-bar interaction as needed so ALL controls are physically on the right. Do not leave the joystick on the left as an exception.
- The right-hand control surface must remain playable with fingers and support simultaneous touch. Avoid shrinking pads to unusable sizes just to fit everything.
- If all controls cannot fit simultaneously, use clear, shallow mode/context-specific right-side control states, not scrolling, nested modal stacks, or hidden essential actions. Keep the transport reachable and status visible.
- Retain 7-track selection and 64-scene navigation. Scene change while playing queues for next bar; while stopped it is immediate. Left display shows current and queued/prospective scene.
- Avoid duplicating editable settings on both sides: right = adjustment, left = display.

### 2. Sampler
- Left: selected slot, empty/loaded status, sample name, assignment, record timer/status, decoding/progress, preview feedback and relevant waveform/context (do not implement new sample editing).
- Right: select 19 slots, Record/Stop, Import, Preview/Stop, Assign T1–T7, Clear and all confirm/cancel actions.
- Keep the 00/19 empty-bank behavior, user-only audio, existing permissions/error handling, and explicit destructive confirmation.

### 3. ChordMatiK
- Left: current key, scale, chord name, track/sample status, modifier states, playback modes and reactive musical visuals.
- Right: existing staggered 3+4 chord pads, 7TH/SUS4/9TH/STRUM, key/scale, mode/octave, STRUM speed and other playable controls.
- Preserve PR04 audio engine, Hold+Toggle, multi-touch, Gate/One-shot, Mono/Poly, voice limits, chord priority and live REC.

### 4. Sequencer
- Left: active/queued scene and useful scene-content preview, selected step, Note Detail event information, copy source/destination, overwrite warning and feedback.
- Right: 16-step grid, Q ON/OFF, note/event selection and editing, scene navigation, Copy actions, overwrite confirmation/cancel and transport.
- Existing multi-event Note Detail edits must remain possible from right without making left clickable. Prefer compact right-side controls + left-side detail preview rather than a full-screen overlay obscuring the step grid.
- Preserve PR05 Web Audio scheduling, microtiming, duration, overdub, safe multi-event editing, scene copy and queued next-bar transitions. No Song Mode in this PR.

### 5. Mutator
- Left: X/Y readout, effect/automation state, reactive animation and contextual feedback.
- Right: actual X/Y touch joystick and existing automation actions. **Relocate the joystick from the bottom-left** while preserving pointer handling and multi-touch. Do not introduce new DSP/continuous automation (PR06).

### 6. Shared interaction model
- Right-side controls should drive predictable left-side contextual states for selection, editing, confirmation, error and completion. Avoid ambiguous dual-control affordances.
- Any destructive flow shows clear warning/info on the left but requires explicit action on the right.
- Mode switching and dismiss/cancel should not leave stale display states, stuck gestures, stuck voices or blocked controls.
- Make accessibility labels and touch targets clear; don't rely on color alone.

## Acceptance criteria / QA
1. At iPad 11-inch landscape, there are **zero actionable controls or gesture handlers on the left display**; tapping or dragging it changes nothing.
2. Every existing action (including scene controls, transport, tracks and joystick) can be completed from the right surface, with no touch required outside it.
3. All four modes give immediate, legible left-display feedback for their essential actions; settings are shown on left, adjusted on right.
4. Sampler record/import/assign/clear/preview, ChordMatiK multi-touch performance, Sequencer Q/overdub/Note Detail/scene queue/copy, and Mutator touch movement retain existing behavior.
5. No vertical/horizontal page scrolling, clipping, obstructive overlays or unreadably small touch controls at 11-inch landscape. Verify browser viewport and physical iPad separately.
6. Automated tests and browser E2E pass; report exactly which checks were run. Physical iPad QA remains the product owner's gate.
7. No oscillator/factory audio regressions; no changes to sequencer timing/event model; no new Song Mode, Sample Editing, Mutator DSP or persistence.

## Execution instructions for Antigravity
1. Read `ROADMAP.md`, `DECISIONS.md`, `DESIGN-SYSTEM.md`, `PRODUCT-SPEC.md`, `ARCHITECTURE.md`, and this contract.
2. Audit actual DOM, event handlers and CSS before editing. Produce a brief control-location map and identify layout tradeoffs. Do not assume moving DOM elements preserves event behavior.
3. Implement on a new focused feature branch from up-to-date `main`; keep changes narrowly scoped and reuse existing engines/state.
4. Run automated tests and browser layout/interaction checks. Document any compromise and unresolved iPad ergonomics.
5. Open PR with screenshots before/after, implementation summary, test evidence and a concise physical iPad QA checklist.
6. **Never auto-merge.** Wait for owner physical iPad QA and explicit approval.

## Scope risk / escalation
This is a broad interaction change across all four modes. If right-side space cannot accommodate all critical controls without harming playability, STOP and present 1–2 concrete layout alternatives for owner decision rather than inventing a new UX philosophy. It is acceptable to split implementation into two focused PRs (global shell + core controls; mode-specific contextual flows) while retaining this single binding design rule.
