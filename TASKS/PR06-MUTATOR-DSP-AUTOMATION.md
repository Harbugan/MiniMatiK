# PR06 — Mutator DSP & Automation (Design & Contract Prep)

**Status:** DESIGN / CONTRACT PREP — Open product decisions must be confirmed by the product owner before implementation.
**Base:** `main`, after merged PR #12 (`9952e68`).
**Priority:** NEXT in `ROADMAP.md`.

## Objective
Connect the existing X/Y Mutator joystick (`js/mutate.js`) and Mode 04 target configuration to real-time Web Audio DSP modulation during both live performance (ChordMatiK) and sequencer playback (SEQ-16), and upgrade X/Y automation recording/replay/clearing so expressive joystick gestures shape the actual sound.

## Current baseline on `main` (verified)
- **Right Control Surface:** `js/mutate.js` handles the relocated X/Y joystick (`#joystickWell`, `#joystickCap`), `SPRING`/`HOLD` toggle, X-axis target buttons, Y-axis target buttons, and `CLR AUTO`.
- **Left Display:** `js/display.js` renders passive live X/Y coordinate readouts, 2D radar feedback, and automation step indicators (`SEE & UNDERSTAND`).
- **State:** `state.joystick` tracks `{ x, y, xTarget, yTarget, springMode, isDragging }`, and each step in `state.scenes[scene][track][step]` has `autoX` / `autoY` (currently written at step resolution when `isPlaying && isRecording`, but not yet wired to Web Audio DSP nodes).

## Open decisions required before Task Contract sign-off
1. **DSP effect targets & mapping:** Which exact audio parameters should X and Y control (e.g., Low-pass / High-pass Filter Cutoff, Resonance, Bitcrush/Drive, Pitch/Detune, Delay/Space send, Gain/Tremolo), and what are their safe min/max ranges?
2. **Per-track vs. global DSP scope:** Should Mutate DSP nodes run per-track (so each track's automation shapes only that track) or globally on the master bus (or per-track for live/sequenced voices with global fallback)?
3. **Automation resolution & replay:** Keep step-resolution automation (`autoX`/`autoY` per 16th step with optional smoothing/interpolation) or introduce sub-step / continuous time-stamped automation curves?
4. **Overwrite & `CLR AUTO` behavior:** During `PLAY + REC`, does touching the joystick overwrite automation only while held/dragged, and should `CLR AUTO` clear the active track in the active scene (current behavior) or offer scene-wide clear?
5. **`SPRING` / `HOLD` behavior:** Confirm whether `SPRING` (auto-return to `0,0` on release) and `HOLD` (latch last X/Y position) remain as-is, and how `SPRING` interacts with recorded automation replay.
6. **Optional visual/UX additions:** Any specific Left Display visual polish or highlight treatment (e.g., active neon/accent feedback on the Mutator radar or target readouts) must be explicitly approved while preserving the Left = passive / Right = controls rule and no-scroll iPad 11-inch landscape layout.

## Non-goals (unless explicitly expanded)
- Scene / Song Mode arrangement.
- Non-destructive Sample Editing (`TRIM`, `PITCH`, `VOLUME`, `REVERSE`).
- Project persistence / export (PR07).
- Any interactive controls on the Left Display.

## Next step
Review and confirm the 6 open decisions above in a new prompt, finalize this file into an approved Antigravity Task Contract, and then authorize implementation on a focused PR06 feature branch.
