# Bugs and QA

## Status
PR02 (#1), PR03 (#2), PR04 (#4), PR05 (#8), Display & Control UX Retrofit (#12), and PR06 Mutator (#15) are all merged to `main` and accepted after physical iPad Safari QA. The integrated **Scene / Song / Project** milestone is implemented on feature branch `feat/scene-song-project-integrated` (50/50 `node --test tests/*.mjs` PASS, 13/13 headless Chromium iPad 11" landscape checks PASS, 0 console/page errors) and is **pending owner physical iPad Safari QA and merge approval**.

## Verified on `main` (PR02–PR05 & PR #12)
- **PR02 & PR03:** 19 soundbank slots start empty (`00/19`), real file import and microphone capture (`Tap Record` / `Tap Stop`) decode into in-memory `AudioBuffer`s, explicit `PREVIEW` / `STOP`, hybrid auto-assignment (empty active track only), manual `ASSIGN → T1–T7`, destructive `CLR` confirmation, modular `index.html` + `styles/*.css` + `js/*.js`, and NordicWay FTPS deployment.
- **PR04 (ChordMatiK Audio Engine):** Real decoded user `AudioBuffer` voices via `js/sample-voice-engine.js` with zero oscillator fallback, 12 chromatic keys, Major / Natural Minor (default) / Harmonic Minor, stackable Hold+Toggle modifiers (`7TH`, `SUS4`, `9TH`, `STRUM`), adjustable Low-to-High STRUM (`20–150 ms`), Mono Up 1/8-note arpeggio, per-track `1-SHOT`/`GATE` and `POLY`/`MONO`, Smart Chord Priority (Option A) crossfades, and 8-voice per-track cap.
- **PR05 (Real Sample Sequencer):** Web Audio `currentTime` lookahead scheduling (`js/sequencer-engine.js`, `js/sequencer-model.js`), zero legacy `playMutatedVoice` or `setInterval`, live `Q ON/OFF` overdub across loop boundaries, multi-event steps with Note Detail editing, Gate duration / One-shot playback, live BPM changes without restarting from step 1, next-bar queued scene switching, and whole-scene copy with overwrite protection. Physical iPad QA: 23/23 PASS, 0 FAIL.
- **PR #12 (Display & Control UX Retrofit):** Strictly non-interactive Left Display (`SEE & UNDERSTAND`) and Right-Only Control Surface (`TOUCH & PLAY`), including relocated X/Y Mutator joystick, right-side Note Detail & Scene Copy controls, and stabilized DOM updates during playback/drag.

## Open — deferred: Cold-start sluggishness during first sample acquisition (reported 2026-11-29)
- **Observed on physical iPad Safari after PR #15:** The UI feels very heavy during the first sample imports or microphone recordings into a fresh bank; after a few minutes it becomes responsive. Owner reports other functionality, particularly Mutator, feels great.
- **Status:** OPEN / DEFERRED by owner; not resolved by the Scene / Song / Project milestone and not a current merge blocker. Root cause unknown; do not label as confirmed AudioContext, waveform or rendering defect without profiling.
- **Future investigation:** Compare first import vs first microphone capture, instrument main-thread responsiveness, audio initialization, decoding/waveform work, render churn and memory/GC. Profile on physical iPad; preserve sample integrity and playback timing. No implementation authorized.

## Known gaps & upcoming work
- **Scene / Song / Project milestone (in QA):** Implemented on `feat/scene-song-project-integrated`; automated Node + headless Chromium checks pass, but physical iPad Safari QA (including Safari IndexedDB eviction behavior, iOS `.mmt` / `.wav` file download & file picker flow, and multi-touch ChordMatiK + CHAIN REC feel) is required before merging.
- **Fixed sample pitch reference & missing Sample Editing:** Playback currently uses Tape playback-rate transposition anchored at `C4` (`MIDI 60`). User root-key calibration, true time-preserving Stretch DSP, and non-destructive Sample Editing (`TRIM`, `PITCH`, `VOLUME`, `REVERSE`) remain future tasks.

## PR06 regression watch
- Earlier PR12 testing surfaced sluggishness and step editing becoming unresponsive while playback was running; PR12 was subsequently accepted and merged. PR06 must explicitly test step add/remove during playback, continuous joystick drag, Note Detail editing and multi-touch with DSP enabled on physical iPad. This is a regression risk, not a newly confirmed unresolved defect.

## Environment & platform constraints
- Microphone capture requires a secure context (`HTTPS` or `localhost`) in Safari and Chromium.
- Native ES modules require serving `index.html` over HTTP/HTTPS (opening `index.html` directly via `file://` is blocked by browser CORS policies).
- Tailwind CSS and Google Fonts (`Chakra Petch`, `Inter`, `JetBrains Mono`, `Noto Sans JP`) are currently loaded from CDNs and require network access for full styling.

## QA protocol
Record device/browser, commit/PR, exact steps, expected/actual behavior, PASS/FAIL, and screenshots when useful. Do not mark a PR DONE until product owner approval.
