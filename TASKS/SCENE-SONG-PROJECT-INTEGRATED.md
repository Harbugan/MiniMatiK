# Task Contract — Scene / Song / Project Integrated Milestone

**Status:** UX APPROVED / IMPLEMENTATION HANDOVER AUTHORIZED by owner (2026-11-29).
**Execution:** Google Antigravity, Neon High. **Repository:** Harbugan/MiniMatiK. **Base:** latest main.
**Delivery:** One integrated feature branch and one PR with internal tested checkpoints; never auto-merge. Owner performs physical iPad QA.

## Outcome and navigation (binding)
Build **six peer-level full pages** in this exact order:
1. **SAMPLER** — soundbank / acquisition
2. **CHORDMATIK** — live performance
3. **SEQ-16** — 16-step sequencer and live record
4. **SONG / SCENE** — scene library, CHAIN and Song Arrangement
5. **MUTATE** — joystick DSP and automation
6. **PROJECT** — New, Save, Load, Import Project, Export Project, Export Audio

SONG / SCENE and PROJECT must be **dedicated full pages**, not SEQ-16 submenus, secondary dialogs or hidden tools. Redesign four-position navigation into a legible six-page selector without crowding or sacrificing performance controls. Keep 11-inch iPad landscape/no ordinary scrolling. **LEFT DISPLAY is strictly non-interactive (SEE & UNDERSTAND); ALL actions/touch controls are on RIGHT (TOUCH & PLAY)**, on all six pages. Preserve PS1 / 1990s Japan / Teenage Engineering identity. Global transport and CHAIN recording must remain available while playing ChordMatiK.

## Approved functionality
### PROJECT — implement first for data safety
- NEW: start with 19 empty slots; warn about unsaved changes.
- SAVE / LOAD: reliable local project storage with explicit names and clear unsaved state; handle quota, failures and Safari storage eviction without data loss claims.
- IMPORT PROJECT / EXPORT PROJECT: **.mmt** portable, versioned ZIP-compatible container with original user samples, track assignments/settings, all 64 scenes, notes, microtiming/durations, continuous per-track Mutator automation, chains, arrangement, BPM and project settings. Validate schema and assets before replacing current session; use transactional restore; round-trip tests and migration strategy. No factory audio.
- EXPORT AUDIO: deterministic full-song stereo WAV 44.1 kHz / 16-bit PCM with all seven tracks, DSP, automation, timing and final tails; metronome excluded. If no song exists, do not invent export semantics; report a clear actionable UI state.

### Metronome
OFF / REC / ON, optional one-bar count-in, audio-clock synchronized; accent beat one. Internal click is a utility signal only, not a factory soundbank sample or part of recorded/exported music.

### LOOP / CHAIN
LOOP retains existing single-scene 16-step behavior. CHAIN records continuously over a **fixed selected sequence of scenes**, no automatic destructive overwrite: only empty or explicitly authorized scenes. At final bar REC stops and PLAY loops the chain. Reuse a selected chain for track-specific overdub; preserve other tracks and existing notes. Preserve complete note durations over multiple scene boundaries and continuous X/Y automation, including loop wrap, BPM changes and SPRING/HOLD. Honor existing Gate/One-shot, Smart Chord Priority and eight-voice limit. Preserve Q ON/OFF.

### SONG / SCENE
Scene Library has 64 scene slots x seven tracks; Song Arrangement stores **references** to scenes and supports repeated blocks, reordering, insertion, removal, LOOP SONG / STOP AT END. Distinguish library edits from arrangement edits. Provide Copy, Clear, Duplicate, Move, Swap, Insert and bounded UNDO for every scene operation; avoid duplicating raw AudioBuffers in history. Destructive actions warn and preserve reference integrity. Left display shows overview/current vs selected scene and song position; right controls own all editing. Do not build a DAW timeline.

## Verified code map (from GitHub main; recheck checkout)
- `js/state.js`: DECK_MODES currently four entries; `js/app.js`: four-mode navigation/bootstrap.
- `index.html`, `styles/layout.css`, `styles/views.css`: strict two-column shell.
- `js/display.js`: passive left display, incremental render paths.
- `js/sequencer-model.js`: 64 scenes x 7 tracks x 16 steps; current MAX_DURATION_STEPS=16, so long notes require careful model extension/migration.
- `js/sequencer-engine.js`: Web Audio lookahead scheduling, note durations, scene queueing and overdub.
- `js/mutate-automation.js`: per-scene [0,16) continuous automation; cross-scene continuity needs explicit semantics.
- `js/audio.js`: shared AudioContext and click helper; `js/sample-voice-engine.js` and `js/track-dsp-engine.js`: playback/DSP.
- Existing test suite under `tests/`; inspect exact tests before changes.
- Read `AGENTS.md`, `ROADMAP.md`, `DECISIONS.md`, `PRODUCT-SPEC.md`, `ARCHITECTURE.md`, `BUGS.md` and this contract.

## Internal execution sequence
1. Inspect architecture and implement safe .mmt schema, local save/load, import/export, NEW and tests.
2. Six-page navigation and PROJECT UI, preserving left/right rule.
3. Metronome/count-in.
4. CHAIN timing/model and cross-scene note + automation behavior.
5. Scene Manager, arrangement references, bounded Undo.
6. Song playback and deterministic WAV export.
7. Full automated/browser regression, performance checks and documentation reflecting actual implementation.

Use focused commits and tests per checkpoint, one final PR. Do not require intermediate user approvals unless stop conditions are hit. No unrelated sample editor, Stretch DSP, new factory sounds, feature redesign or broad performance rewrite.

## Acceptance and physical iPad QA
- All six full pages visible in exact approved order; navigation works; left panel has zero interactive targets; no clipping or scrolling in 11-inch landscape.
- Real sample import/record, assignment, ChordMatiK multi-touch, SEQ-16 editing during PLAY and Mutator per-track DSP/automation remain functional.
- Metronome OFF/REC/ON/count-in correct, never exported.
- Four-scene CHAIN recording seamless; sustained Gate notes and automation across scene boundaries; overdub T2 leaves T1 unchanged; REC ends at chain end and PLAY loops.
- Song repeats scene references correctly; move/swap/insert/clear/undo do not corrupt referenced content.
- .mmt save/export/import/reopen round-trip preserves samples, notes, scenes, chain, song and automation; invalid import never destroys current work.
- WAV render matches song structure and effects, no missing tails or click.
- No regression in PR05/PR06 scheduling, no locked step controls, no noticeable new iPad sluggishness.
- Run `node --test tests/*.mjs` and relevant browser tests; report exact PASS/FAIL/NOT RUN. Browser tests do not substitute for owner physical iPad Safari QA.

## Known issue and stop conditions
Existing first-import/record cold-start sluggishness is deferred; do not misrepresent it as resolved or expand scope to a general rewrite. Stop/escalate if data safety, .mmt compatibility, faithful WAV rendering, timing or architecture cannot be delivered without substantial redesign. Clearly report incomplete work; never silently reduce scope. No automatic merge.

## Deliverable
One PR with code, tests, updated docs, known limitations, measurable QA results and concise owner iPad checklist. Await owner approval to merge.
