# MiniMatik Roadmap

**Current checkpoint: 2026-11-28.** GitHub `main` is the implementation source of truth. Statuses: PLANNED / DESIGN / IN PROGRESS / QA / DONE. Roadmap approval does not authorize code changes or merges.

## Current status — authoritative overview

| Work item | Status | Evidence / boundary |
| --- | --- | --- |
| PR01 — Baseline | DONE | Initial baseline; superseded by modular implementation. |
| PR02 — Real Soundbank | DONE | Merged PR #1; user-reported QA. 19 empty slots, record/import, preview, assignment. |
| PR03 — Modular Foundation | DONE | Merged PR #2; modular JS/CSS and NordicWay multi-file deployment. |
| PR04 — ChordMatiK Audio Engine | DONE | Merged; user-reported physical iPad musical QA (five PASS areas). |
| PR05 — Real Sample Sequencer | DONE | GitHub PR #8 merged to `main` 2026-11-28; owner reports 23/23 physical iPad QA PASS, 0 FAIL. |
| NEXT — Display & Control UX Retrofit | DESIGN / PLANNED | Highest-priority next work item; no implementation or PR number approved yet. |
| PR06 — Mutator DSP & Automation | PLANNED | Retain PR06 identifier; design and implementation after UX retrofit. |
| Scene / Song Mode | DESIGN PENDING | Dedicated scope; not part of PR05. Order relative to PR06 to be confirmed. |
| Sample Editing | DESIGN PENDING | Dedicated post-PR05 work; non-destructive Trim, Pitch, Volume, Reverse. Identifier TBD. |
| PR07 — Persistence & Polish | PLANNED | Local save/load, portable samples, regression and visual polish; assess early minimum save/load due to data-loss risk. |

## Immediate priority — Display & Control UX Retrofit

**Binding product rule: LEFT DISPLAY = SEE & UNDERSTAND; RIGHT CONTROL SURFACE = TOUCH & PLAY.**

- **Left display is strictly non-interactive.** It shows context, status, feedback, settings/readouts, warnings, confirmation information, waveforms, scene information and animations. No taps, drags, buttons, scroll gestures, or other user input on the left display.
- **All user operation takes place on the right control surface.** This includes navigation, track/scene selection, pads, knobs, recording, editing, Mutator, confirmations, cancel actions and parameter changes. Any persistent bottom-bar controls must be reviewed and reorganized to respect this rule.
- **No misleading UI affordances:** Left-display menus, values and prompts must not look like touch targets. The right-side control used to change or confirm a left-side selection must always be clear.
- **Preserve the approved identity:** 1990s Japan / PS1 low-poly / Teenage Engineering, with a living, mode-reactive display. Animations are supportive feedback, not a substitute for readable status.
- **Protect working functionality:** Keep PR02–PR05 audio, multi-touch, quantization, overdub, step editing, queued scene switching and copy behavior intact. Do not add new musical features or undertake an unrelated visual redesign in this retrofit.

### Required design audit before Task Contract
1. **Global shell:** Inspect header, mode switching, bottom transport, seven-track selection, X/Y Mutator placement, focus and touch reach. Resolve any conflict with the all-controls-right rule before implementation.
2. **Sampler:** Left shows bank/sample context, waveform, recording and assignment feedback; right owns slot selection, Record/Stop, Import, Preview, Assign, Clear and later editing controls.
3. **ChordMatiK:** Left shows key/scale/chord/modifier states and animation; right owns chord pads, modifier gestures, key/scale selection, STRUM speed and playback settings.
4. **Sequencer:** Left shows active/queued scene, scene overview, step/note details, copy source/destination and overwrite warnings; right owns steps, note editing, scene navigation, Copy and confirmations. Preserve next-bar queueing.
5. **Mutator:** Left shows X/Y position, effect values and automation feedback; right owns joystick, automation actions and parameter controls.
6. **Interaction states:** Cover empty sample bank, missing assignments, recording, playback, queued changes, destructive confirmation, errors and mode transitions.
7. **Physical iPad 11-inch landscape QA:** No page scrolling, clipping, blocked controls or accidental left-display interaction; test multi-touch and audio regressions.

**Next deliverable:** Agree a concrete screen/control map and focused acceptance criteria, then prepare a small Antigravity Task Contract. Only after explicit owner authorization may implementation begin. If the audit reveals excessive scope, split into small retrofit PRs without sacrificing the product-wide rule.

## Planned sequence after the retrofit
1. **PR06 — Mutator DSP & Automation:** Real-time X/Y effects, record/replay movement, clear automation per track/scene. Define effect mapping, granularity and overwrite behavior before coding.
2. **Scene / Song Mode:** Design scene looping versus user-defined scene chaining/arrangement and switching UX. No implementation commitment yet.
3. **Sample Editing:** Non-destructive Trim/Pitch/Volume/Reverse with original audio retained; design waveform/editor interaction and storage behavior.
4. **PR07 — Persistence & Polish:** Save/load with portable sample/project data, touch/audio regression, performance and approved low-poly visuals. Consider a separate minimal persistence slice earlier because reload currently loses in-memory work.

The order of Song Mode versus Sample Editing and early persistence is provisional. **Do not silently renumber PR06 or PR07.**

## Technical and product constraints
- 19 initially empty user-supplied sample slots; no factory sounds or oscillator fallback.
- Seven tracks, ChordMatiK, 16-step sequencer, up to 64 scenes.
- PR05: sample-based Web Audio clock, Q ON/OFF, continuous overdub, multiple events per step, note duration, next-bar scene queue and entire-scene copy.
- Current known gaps: continuous Mutator DSP/automation, non-destructive sample editing, song arrangement, and persistent project/sample storage.
- Optional oscilloscope/low-poly mascot remain exploratory and require separate approval.

## Documentation maintenance
- Synchronize `BUGS.md` with merged PR04/PR05: remove obsolete claims that the sequencer still uses oscillators/`setInterval`, that BPM changes restart from step 1, or that PR04/PR05 physical QA is still pending. Preserve genuinely open issues.
- Keep `DECISIONS.md`, `DESIGN-SYSTEM.md`, `PRODUCT-SPEC.md` and future Task Contracts aligned with the **strictly non-interactive left display** and **all controls on the right**.
- Historical planning checkpoints in Git history are not current implementation status.

## Release gates
For every implementation PR: focused scope, acceptance criteria, automated checks, physical iPad QA where applicable, regression notes, owner approval and explicit merge authorization. No auto-merge.
