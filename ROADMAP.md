# MiniMatik Roadmap

**Current checkpoint: 2026-11-29.** GitHub `main` is the implementation source of truth. Statuses: PLANNED / DESIGN / IN PROGRESS / QA / DONE. Roadmap approval does not authorize code changes or merges.

## Current status — authoritative overview

| Work item | Status | Evidence / boundary |
| --- | --- | --- |
| PR01 — Baseline | DONE | Initial baseline; superseded by modular implementation. |
| PR02 — Real Soundbank | DONE | Merged PR #1; user-reported QA. 19 empty slots, record/import, preview, assignment. |
| PR03 — Modular Foundation | DONE | Merged PR #2; modular JS/CSS and NordicWay multi-file deployment. |
| PR04 — ChordMatiK Audio Engine | DONE | Merged; user-reported physical iPad musical QA (five PASS areas). |
| PR05 — Real Sample Sequencer | DONE | GitHub PR #8 merged to `main` 2026-11-28; owner reports 23/23 physical iPad QA PASS, 0 FAIL. |
| PR12 — Display & Control UX Retrofit | DONE | GitHub PR #12 merged to `main` 2026-11-28; strictly passive left display & right-only controls accepted by owner. |
| PR06 — Mutator DSP & Automation | DONE | Implemented in merged GitHub PR #15; owner reports positive physical iPad QA, especially Mutator playability. Cold-start sample acquisition performance remains deferred (see `BUGS.md`). |
| Scene / Song / Project | QA | Implemented on integrated PR branch (6 full pages, `.mmt`, IndexedDB, WAV export, Metronome/Count-In, CHAIN, Scene Manager/Undo, Song Arrangement); 50/50 Node tests + 13/13 headless Chromium checks PASS; awaiting owner physical iPad QA and merge approval. |
| Sample Editing | DESIGN PENDING | Dedicated post-PR05 work; non-destructive Trim, Pitch, Volume, Reverse. Identifier TBD. |
| PR07 — Persistence & Polish | PLANNED / SCOPE TO RECONCILE | Persistence now included in approved integrated Scene / Song / Project milestone; retain identifier until explicit replanning. |

## Completed milestone — Display & Control UX Retrofit (PR #12)

**Binding product rule (enforced across all modes): LEFT DISPLAY = SEE & UNDERSTAND; RIGHT CONTROL SURFACE = TOUCH & PLAY.**

- **Left display is strictly non-interactive:** Shows context, status, feedback, readouts, warnings, confirmation info, waveforms, scene overview, and 2D Mutator radar. Zero taps, drags, buttons, or scroll gestures.
- **All user operation on the right control surface:** Navigation, track/scene selection, pads, knobs, recording, editing, relocated X/Y Mutator joystick, confirmations, and transport.

## Completed milestone — PR06 Mutator DSP & Automation (GitHub PR #15)

Merged and owner-tested on physical iPad. Per-track X Filter / Y Drive-Bitcrush, continuous audio-clock automation, touch-write overdub, SPRING/HOLD and passive PS1 radar are implemented. Owner particularly praised Mutator interaction. Physical QA is positive but not a formal exhaustive checklist; initial sample import/recording can make the interface sluggish for a few minutes, then recovers. Performance fix deferred by owner; see `BUGS.md`.

## Planned sequence after PR06
1. **Scene / Song Mode:** Design scene looping versus user-defined scene chaining/arrangement and switching UX. No implementation commitment yet.
2. **Sample Editing:** Non-destructive Trim/Pitch/Volume/Reverse with original audio retained; design waveform/editor interaction and storage behavior.
3. **PR07 — Persistence & Polish:** Save/load with portable sample/project data, touch/audio regression, performance and approved low-poly visuals. Consider a separate minimal persistence slice earlier because reload currently loses in-memory work.

The order of Song Mode versus Sample Editing and early persistence is provisional. **Do not silently renumber PR06 or PR07.**

## Technical and product constraints
- 19 initially empty user-supplied sample slots; no factory sounds or oscillator fallback.
- Seven tracks, ChordMatiK, 16-step sequencer, up to 64 scenes.
- PR05: sample-based Web Audio clock, Q ON/OFF, continuous overdub, multiple events per step, note duration, next-bar scene queue and entire-scene copy.
- Current known gaps: non-destructive sample editing, song arrangement, persistent project/sample storage, and cold-start sample acquisition performance.
- Optional oscilloscope/low-poly mascot remain exploratory and require separate approval.

## Documentation maintenance
- Keep `BUGS.md`, `DECISIONS.md`, `DESIGN-SYSTEM.md`, `PRODUCT-SPEC.md`, `ARCHITECTURE.md`, and future Task Contracts aligned with `main`, physical iPad QA results, and the **strictly non-interactive left display** / **all controls on the right** rule.
- Historical planning checkpoints in Git history are not current implementation status.

## Release gates
For every implementation PR: focused scope, acceptance criteria, automated checks, physical iPad QA where applicable, regression notes, owner approval and explicit merge authorization. No auto-merge.

## Next approved milestone — Scene / Song / Project (Neon High handover, 2026-11-29)
**Status: UX APPROVED / IMPLEMENTATION HANDOVER AUTHORIZED; not implemented.** Integrated contract: `TASKS/SCENE-SONG-PROJECT-INTEGRATED.md`. One feature PR with internal checkpoints and owner physical iPad QA; no auto-merge.

Six **peer-level full pages in exact order**: 01 SAMPLER, 02 CHORDMATIK, 03 SEQ-16, **04 SONG / SCENE**, **05 MUTATE**, **06 PROJECT**. SONG / SCENE and PROJECT are not submenus. Left display remains strictly passive; all interaction remains on right.

Milestone includes PROJECT New/Save/Load/versioned portable `.mmt` import/export, WAV full-song export; metronome OFF/REC/ON with optional one-bar count-in; LOOP + fixed-length CHAIN recording with cross-scene notes/automation and safe overdub; Scene Manager Copy/Clear/Duplicate/Move/Swap/Insert/Undo; non-destructive Song Arrangement with scene references and LOOP SONG/STOP AT END. Prioritize persistence before extended recording. Sample Editing remains separate, not included. Keep PR07 historical identifier; reconcile its persistence scope after this milestone rather than silently renumbering.
