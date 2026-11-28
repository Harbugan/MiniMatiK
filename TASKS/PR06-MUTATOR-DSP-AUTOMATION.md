# Task Contract — PR06 Mutator DSP & Continuous Automation

**Status:** APPROVED DESIGN / READY FOR ANTIGRAVITY HANDOVER — implementation not started.
**Repository:** Harbugan/MiniMatiK
**Implementation base:** latest `main` after merged PR12. Verify actual HEAD before coding.
**Approval boundary:** Product decisions and documentation approved 2026-11-29. No code implementation or merge authorized by this documentation change.

## Goal
Turn the existing right-hand X/Y joystick into expressive, low-latency, per-track sound modulation for live ChordMatiK and sample-based SEQ-16, with continuous gesture recording and deterministic replay.

## Binding product decisions (owner approved)
1. **X = Filter; Y = Drive/Bitcrush.** Keep one simple mapping in PR06. X should provide a musically useful continuous filter sweep; Y should increase character from clean to driven/crushed. Choose and document safe bounded DSP ranges, neutral positions, gain compensation and click-free smoothing after inspecting the audio graph. Do not invent extra selectable effects or expand the UI.
2. **Per-track DSP only.** Mutating the selected track must not process unrelated tracks or the master mix. Both live voices and sequenced voices for the track must traverse the same per-track processing path. Switching selection must not reroute or abruptly reset voices already playing.
3. **Continuous automation.** Capture time-stamped X/Y gesture points at meaningful sub-step resolution, including loop-boundary movement, and replay them against the Web Audio clock. Do not quantize to one point per 16th step. Keep existing note event microtiming and tempo behavior intact.
4. **Touch-write overdub.** With PLAY + REC, replace automation only for the time interval actively manipulated by the joystick; outside that interval, preserve previously recorded automation. Recording must not erase note events. `CLR AUTO` clears both axes for the currently selected track in the active scene only, without affecting notes, other tracks or scenes.
5. **SPRING and HOLD retained.** SPRING returns the live joystick to center after release; HOLD latches its final live position. On playback, recorded curves remain authoritative when the user is not touching the joystick. Define and test release-to-playback handoff so neither mode unexpectedly wipes recorded motion. Record SPRING's return gesture when recording is active; HOLD retains its last position without fabricating extra movement.
6. **Passive animated left display.** Show an expressive PS1-style 2D radar, live/replayed X/Y position, selected track, effect intensity and recording/playback state. All controls, joystick, mode switches and CLR AUTO stay on the RIGHT. No pointer handlers or actionable affordances on the LEFT.

## Required implementation boundaries
- Audit `js/mutate.js`, `js/sample-voice-engine.js`, `js/sequencer-engine.js`, `js/sequencer-model.js`, `js/state.js`, `js/display.js`, `js/audio.js`, relevant CSS and test fixtures before editing. Identify existing step-level `autoX`/`autoY` consumers and avoid breaking older scene data.
- Keep DSP separate from DOM/render cadence; use the shared AudioContext and per-track Web Audio routing. Prefer native nodes for filter and drive, and a bounded, measured approach for bitcrush if needed. Avoid unnecessary AudioWorklet complexity or per-frame node allocation. Do not process the master bus.
- Store automation per scene and track as a continuous time-based curve or equivalent compact event representation. Specify clock/loop-relative timestamps, interpolation, event ordering, scene copy, clearing and migration from legacy step-level automation. Never discard older data silently.
- Schedule replay using audio-clock time and smooth parameter transitions; account for BPM changes, looping, queued next-bar scene switches, pause/resume and stop. Playback must not depend on `requestAnimationFrame` or DOM updates.
- During touch-write, replace only the touched time span on the selected track/scene. Resolve wraparound at the bar boundary and handoff to existing automation on release without discontinuity. Preserve continuous overdub of notes and multi-event steps.
- Ensure muted/unassigned tracks, sample clearing, mode changes and voice stealing do not leave stale audio nodes, stuck effects or gestures.
- Keep 19 initially empty user-only sample slots, seven tracks, 16 steps, up to 64 scenes, PR04 chord priority, eight-voice limit and PR05 timing/recording semantics.
- Preserve the 11-inch landscape no-scroll layout, simultaneous multi-touch, right-only interaction and strictly non-interactive left display.
- No persistence/export, Song Mode, Sample Editing, new sample assets, new effects palette or redesign in PR06.

## Engineering choices to document in PR
- Exact X filter behavior (including neutral point), Y drive/bitcrush curve, safe ranges, wet/dry or bypass behavior and output headroom. These are implementation tuning details, not permission to expand scope.
- Automation sampling/compression strategy and maximum practical memory/CPU use, with deterministic replay and smooth interpolation.
- Migration and backward compatibility of legacy `autoX`/`autoY` step values, including Scene Copy.
- How live gesture takes priority over replay, and how SPRING/HOLD hand back control.

## Acceptance criteria
1. With a real imported/recorded sample, X audibly sweeps filter and Y audibly adds drive/bitcrush; neutral values are safe, changes smooth, no clicks or clipping.
2. Mutating T1 does not alter T2–T7; both live chords and SEQ-16 on T1 receive its processing.
3. PLAY + REC captures fast and slow X/Y movements with sub-step detail; replay follows the recorded gesture across repeated loops without audible drift.
4. Touch-write replaces only the manipulated interval; untouched automation and all notes remain intact, including wraparound from step 16 to 1.
5. CLR AUTO clears only the active scene/track's X/Y automation; Scene Copy preserves the continuous automation in the copied scene with existing overwrite protection.
6. SPRING returns to center and HOLD latches after release; both replay and live override behave predictably without jumps, stale states or stuck modulation.
7. Scene queue at next bar, Q ON/OFF note recording, microtiming, duration, ChordMatiK multi-touch, Gate/One-shot, voice caps and transport remain unchanged.
8. Left screen is strictly passive and displays responsive PS1 radar/parameter feedback; all input stays on right.
9. Performance regression: while PLAY runs, add/remove steps repeatedly, edit Note Detail, drag joystick continuously, change tracks/scenes, and play chords. No locked step controls, UI sluggishness, audible dropouts or growing CPU/memory usage.
10. Automated unit/integration/browser tests pass; include actual commands/results and a concise physical iPad Safari QA checklist. Owner physical QA and explicit merge approval remain mandatory.

## Antigravity execution
1. Sync latest `main`, read `ROADMAP.md`, `DECISIONS.md`, `PRODUCT-SPEC.md`, `ARCHITECTURE.md`, `BUGS.md`, `DESIGN-SYSTEM.md` and this contract.
2. Before implementation, provide a short architecture/automation migration plan and identify performance risks; ask the owner to resolve any product-level ambiguity rather than adding features.
3. After explicit implementation authorization, create a focused PR06 feature branch from `main`. Implement only this contract; keep the existing modular architecture.
4. Run tests, inspect browser interactions, capture screenshots and report measurable performance observations.
5. Open a PR with implementation summary, migrations, evidence, risks and iPad QA steps. **Do not auto-merge.**

## Regression watch from PR12
Earlier owner feedback reported sluggish interaction and step editing becoming unresponsive while the sequencer played. PR12 was subsequently tested and merged; nevertheless PR06 must explicitly retest these cases under active DSP and continuous automation. Do not assume that passing tests alone proves physical iPad performance.
