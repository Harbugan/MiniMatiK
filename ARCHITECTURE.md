# Architecture — Baseline and Target

## Current implementation (observed)
Modular browser workspace anchored at `index.html` with Tailwind CDN, four responsibility-split stylesheets (`styles/tokens.css`, `styles/layout.css`, `styles/components.css`, `styles/views.css`), and 16 native browser ES modules under `js/` rooted at `js/app.js` with an acyclic dependency graph: PR02 soundbank primitives (`js/soundbank-state.js`, `js/sample-decoder.js`, `js/sample-recorder.js`, `js/sample-preview.js`), PR04 ChordMatiK theory and user-sample voice engine (`js/chordmatik-theory.js`, `js/sample-voice-engine.js`), PR05 sequencer model and Web Audio lookahead engine (`js/sequencer-model.js`, `js/sequencer-engine.js`), shared state (`js/state.js`), shared audio unlock/UI click helpers (`js/audio.js`), strictly passive PS1 Left Display & HUD (`js/display.js`), Right-Surface Mutate & X/Y joystick (`js/mutate.js`), SEQ-16 & transport (`js/sequencer.js`), ChordMatiK (`js/chordmatik.js`), Mode 01 Sampler UI (`js/sampler.js`), and bootstrap/chrome (`js/app.js`). In-memory state: 19 initially empty soundbank slots holding real decoded `AudioBuffer` assets and metadata, seven tracks with hybrid auto-assignment, explicit `ASSIGN → T1–T7` routing, and per-track playback defaults (`ONE_SHOT` / `POLY` / `TAPE`), plus 64 scenes x seven tracks x 16 steps with multi-event note lists, microtiming offsets, durations, and step-level X/Y automation. Real Web Audio `AudioBufferSourceNode` playback powers sample preview, PR04 ChordMatiK performance, and PR05 SEQ-16 playback with zero oscillator fallback. Following PR #12, the Left Display is strictly non-interactive (`SEE & UNDERSTAND`) and all interactive controls—including scene navigation, track selectors, transport, Note Detail, Scene Copy, and the X/Y Mutator joystick—reside on the Right Control Surface (`TOUCH & PLAY`). Canvas 2D renders the PS1 low-poly animation. Joystick currently stores X/Y values at step resolution without real-time DSP audio modulation (scoped to PR06). Deployed to NordicWay (`/Projects/MiniMatik/`) via FTPS on merge to `main` preserving `index.html`, `styles/**`, and `js/**`.

## Target architecture (proposal, not approved implementation)
1. User sample acquisition: file import / microphone capture.
2. Sample bank: 19 decoded audio assets with metadata and track assignments.
3. Performance: ChordMatiK triggers assigned sample voices.
4. Sequencer: deterministic scheduling on the Web Audio clock.
5. Mutate: PR06-approved per-track DSP routing (X Filter / Y Drive-Bitcrush) with continuous time-stamped replayable automation; not yet implemented.
6. Persistence: portable project representation with samples, scene data and automation.

## Final audio decisions — 2026-11-27
- Default One-shot/Tape/Poly; support Gate note-off and non-destructive editing.
- Smart Chord Priority (Option A) approved for PR04: CHORD groups crossfade on replacement even in One-shot; independent NOTE/DRUM One-shots play out subject to voice cap.
- Enforce eight voices per track; steal oldest with a short click-safe fade.
- Record absolute triggered MIDI pitches in live chord events. Key/scale changes apply only to subsequent live triggers.
- STRUM note-on spacing approximately 20–150 ms, Low → High, with a compact slider; Mono uses BPM-synced Up 1/8 arp.
- Scope these features to later audio-engine PRs; PR02 only establishes sample acquisition, preview and routing.

## Engineering boundaries
Keep UI and audio concerns separable when implementation begins. Avoid blocking audio on visual rendering. Respect iOS audio unlock and microphone permissions. Do not introduce silent fallbacks to factory oscillators. Specify migrations and test strategy before refactoring the baseline.


## ChordMatiK implementation constraints (approved requirements, technical design pending)
- Derive chords from selected key and Major/Natural Minor/Harmonic Minor scale; keep the 3+4 physical mapping stable.
- Schedule Mono Up arpeggio on an audio clock at 1/8-note resolution; STRUM applies to Poly only and uses adjustable Low-to-High note offsets.
- Enforce eight simultaneous voices per track in Poly including outgoing tails, stealing the oldest; outgoing CHORD groups crossfade on replacement (Smart Chord Priority Option A), while independent One-shots finish naturally. Gate releases on pad-up.
- Key/scale changes affect future chord triggers without retuning active voices. Live REC retains absolute MIDI pitches; PR05 defines playback/editing semantics.
- Treat the PS1 canvas as non-blocking visualization; audio processing must not depend on its frame rate. Mode-reactive visuals, oscilloscope and mascot are discovery items, not implementation requirements.

## PR04 module boundary — implemented (PR #4)
- ChordMatiK UI and musical note calculation belong in `js/chordmatik.js` or small pure helper modules. Assigned user-sample voice creation, gain envelopes, track budgets, and group lifecycle belong in a dedicated performance/audio module (`js/sample-voice-engine.js`) using the existing shared AudioContext and decoded `AudioBuffer` references.
- Model each CHORD press as a cancellable performance group. On replacement, cancel pending note starts, release active group voices with click-safe fades, and start incoming voices subject to the eight-sounding-voice cap. A releasing voice still counts until it has stopped; Mono allows no overlap.
- Track voice ownership by track, group and pointer so Gate release, track mute, sample clear, mode change and global stop do not leave stuck notes. Use `AudioContext.currentTime` for scheduling, never DOM frame cadence.
- Avoid circular module dependencies. PR04 does not include true time-preserving Stretch, sample root-key detection, or sample editing.

## PR05 sequencer architecture — implemented (PR #8)
- Replaces `js/sequencer.js` legacy `setInterval` and `playMutatedVoice` with deterministic Web Audio-clock lookahead scheduling (`js/sequencer-engine.js`) of the seven tracks' assigned user samples, sharing PR04 `js/sample-voice-engine.js` voice lifecycle and caps.
- Extends scene-step representation (`js/sequencer-model.js`) from a single `midiNotes` list to multiple independent note events with absolute MIDI pitches, per-event onset timing and recorded duration, with migration from legacy `{active,midiNotes,autoX,autoY}` steps.
- Implements Q ON/OFF as recording-time quantization, continuous overdub across bar boundaries, and note-on/off pairing (including long notes crossing loop boundaries), with per-event editing via Note Detail.
- Queues scene switches to the next bar boundary during transport and supports whole-scene copy to selected destination with overwrite protection.
- Preserves PR04 ChordMatiK performance, iPad multi-touch, sample assignment, and PR06 step-level X/Y automation boundaries. Contract: `TASKS/PR05-REAL-SEQUENCER.md`.


## PR06 approved architecture boundary — design only (2026-11-29)
- Route each track's live and sequenced sample voices through that track's shared DSP path, never a master-bus effect. Reuse shared AudioContext and keep audio-clock scheduling independent of rendering.
- Add bounded Filter and Drive/Bitcrush processing with click-safe smoothing; document exact curves/ranges and CPU tradeoffs during implementation.
- Extend the scene/track automation model to continuous time-stamped X/Y curves; migrate existing per-step `autoX`/`autoY` without data loss. Scene Copy and CLR AUTO must respect the new representation.
- PLAY + REC touch-write replaces only intervals actively manipulated. Handle loop wrap, next-bar scene transitions, BPM changes and SPRING/HOLD live/replay handoff deterministically.
- Keep the left PS1 radar passive and inexpensive; never drive audio timing from canvas or DOM. Preserve PR12 step-editing responsiveness under active DSP.
- This is an approved technical boundary and Task Contract, not implemented code. See `TASKS/PR06-MUTATOR-DSP-AUTOMATION.md`.

## Approved next milestone — Scene / Song / Project (implementation pending, 2026-11-29)
Contract: `TASKS/SCENE-SONG-PROJECT-INTEGRATED.md`. Six peer-level pages in order SAMPLER, CHORDMATIK, SEQ-16, SONG / SCENE, MUTATE, PROJECT; strict left-passive/right-interactive split. Add portable versioned `.mmt` persistence and deterministic WAV render; fixed-length multi-scene CHAIN recording with long note and continuous automation semantics; reference-based Song Arrangement and bounded scene Undo. Verify existing `js/sequencer-model.js` 16-step note duration cap and `js/mutate-automation.js` scene-relative [0,16) curves before extending; preserve Web Audio clock, shared voice engine, DSP, and PR05/PR06 migration. This section supersedes older PR06 design-only descriptions as to *status*: PR06 was merged in PR #15. No implementation of this next milestone is claimed.
