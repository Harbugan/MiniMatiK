# Product Decisions

## Approved from handover — 2026-11-27
- Product name: MiniMatik (ミニマティック); signature: Created by H∆RBUGΛП.
- Conversation and product decisions in Danish; app UI, documentation, and Antigravity contracts in English.
- Target: iPad 11-inch landscape, full-viewport software UI.
- Visual direction: 1990s Japan, Teenage Engineering, PS1 low-poly, katakana details.
- 19 initially empty soundbank slots; user-provided samples only.
- Seven tracks, ChordMatiK, 16-step sequencer, up to 64 scenes.
- Always-visible X/Y Mutate stick; record and replay movement; CLR AUTO.
- ChatGPT owns product/design documentation; Antigravity implements scoped tasks; product owner approves and tests. No auto-merge.

## Approved — Sampler design round 1 (2026-11-27)
- Tapping an empty soundbank slot offers two actions: **Record** or **Import**.
- Sample editing provides **Trim**, **Pitch**, **Volume**, and **Reverse**.
- Track assignment uses a **hybrid** model. The round-1 "first sample only" interpretation is superseded by round 2 below.
- These are product requirements, not statements that the existing HTML prototype implements them.

## Approved — Sampler design round 2 (2026-11-27)
- **Microphone recording:** Tap **Record** to start; tap **Stop** to finish. No hold-to-record requirement.
- **Editing:** Non-destructive. Preserve the original audio while Trim, Pitch, Volume, and Reverse are adjusted; changes must remain revisable.
- **Hybrid track assignment (supersedes round 1 wording):** A newly acquired sample is automatically assigned to the currently active track **only if that track has no sample assignment**. If the active track already has an assignment, do not replace it automatically; the user must assign manually.
- These decisions specify target behavior, not existing implementation.

## Approved — Sampler design round 3 (2026-11-27)
- **Playback modes:** Each sample supports selectable **One-shot** and **Gate** playback.
- **Pitch/time modes:** Both **Tape** (pitch and playback speed change together) and **Stretch** (pitch changes while sample duration is preserved) are available.
- **Voice modes:** Support both **Mono** and **Poly** playback, selectable per track.
- These are target product requirements, not current prototype capabilities. Exact switching UI, gate note-off behavior, stretching algorithm, voice limits and voice stealing remain open.

## Approved — ChordMatiK design round 1 (partial, 2026-11-27)
- **Modifier interaction:** Hold + Toggle. Short tap latches a modifier; long press applies it temporarily while held. Exact long-press threshold and conflict behavior remain open.
- **Mono chord performance:** Arpeggio. When a chord is triggered on a Mono track, its notes are played sequentially rather than simultaneously. Arpeggio pattern/rate/retrigger rules remain open.
- **Seven-button mapping:** NOT YET DECIDED. Review the real HiChord behavior before choosing MiniMatik's mapping. Do not assume the prototype's seven diatonic chords have been approved as final.

## Approved — ChordMatiK scales (2026-11-27)
- The seven chord pads follow the selected key and **selected scale mode: Major or Minor**.
- Changing between Major and Minor changes the diatonic chord qualities available on the seven pads, without adding more performance pads.
- Minor-scale selection is resolved below; pad labels, chord inversions and key-change behavior during playback remain open.
- This is a MiniMatik design decision, not a claim about HiChord's exact implementation.

## Approved — ChordMatiK minor variants (2026-11-27)
- ChordMatiK offers both **Natural Minor** and **Harmonic Minor**.
- **Natural Minor is the default** when Minor is selected.
- Harmonic Minor is an explicit alternative; selecting it changes the scale-derived chord qualities.
- The exact scale-selector UX and behavior for changing scale while notes or sequences are playing remain open.

## Approved — ChordMatiK physical pad layout (2026-11-27)
- **Layout A approved:** retain the prototype's staggered **3 upper + 4 lower** chord-pad arrangement.
- This approves the physical arrangement, not final pad-to-degree mapping or touch target dimensions; modifier placement is approved below.
- Design for right-hand chord performance while the left hand operates the always-visible X/Y joystick; validate on a physical 11-inch iPad.

## Approved — ChordMatiK modifier set and placement (2026-11-27)
- The four performance modifiers are **7TH, SUS4, 9TH, STRUM**.
- **STRUM replaces INVERSION** as the fourth dedicated modifier. Inversion is not a dedicated modifier in this design.
- Position the four modifier controls **above** the seven chord pads, not to their right.
- Preserve the approved 3-upper / 4-lower chord-pad layout and previously approved Hold + Toggle modifier interaction.
- STRUM means chord notes are triggered sequentially with a short offset, creating a strummed feel; precise timing, direction, and interaction with Mono arpeggio remain open.
- These are product-design decisions; the current HTML has not yet been updated.

## Approved — ChordMatiK STRUM behavior (2026-11-27)
- **Historical decision (superseded):** STRUM option A used one fixed musical speed.
- This fixed-speed behavior is superseded by the adjustable STRUM decision below.
- The earlier fixed interval is no longer the active requirement.
- STRUM direction, overlap with 7TH/SUS4/9TH, and interaction with Mono arpeggio are not yet approved.

## Revised decision — ChordMatiK STRUM (2026-11-27)
- **Supersedes the fixed-speed STRUM decision:** STRUM is **adjustable**, with a simple **Slow–Fast** speed control.
- The seven-pad layout and four modifiers remain unchanged. Speed adjustment should not require an additional performance pad.
- Exact speed range, default, direction, and how the control is exposed remain open for the consolidated ChordMatiK design review.


## Approved — ChordMatiK consolidated design (2026-11-27)
- **Chord switching:** Smart switching; a newly triggered chord takes priority over the previous chord. This is separate from per-track Poly voice mode. Exact release/cut behavior remains to be tuned.
- **Pad mapping:** Keep the current mapping: upper row **ii / iii / vi**; lower row **I / IV / V / vii°**. Degree labels adapt to selected scale (e.g. minor i, ii°, III, iv, v/V, VI, VII/vii°).
- **Key/scale UI:** Compact **KEY + SCALE** controls in the ChordMatiK workspace. Scale options: Major, Natural Minor (default minor), Harmonic Minor.
- **Modifier combinations:** Limited combinations; 7TH and 9TH may combine, SUS4 replaces the third. Exact seventh/ninth chord-voicing rules need musical QA.
- **STRUM:** Slow–Fast slider, ascending **Low → High** note order. Speed range/default are implementation tuning items; the slider does not add a performance pad.
- **Mono arp:** Ascending **Up**, tempo-synced **1/8 notes**. On Mono tracks the arpeggio takes priority over STRUM; STRUM is a Poly articulation.
- **Poly voice cap:** Maximum **8 simultaneous voices per track**. Voice-stealing strategy and cross-track budget need implementation/QA definition.
- **Key/scale change while playing:** Existing sounding voices continue unchanged; the next chord trigger uses the newly selected key/scale. Recorded events and sequence behavior require separate definition.
- **Left display direction:** The PS1-style screen should visibly reflect modes, parameter choices, live playing, and musical expression; explore mode-specific graphics, an oscilloscope-style visualization, and an optional low-poly 3D cat mascot. These are creative directions, **not** approval of a specific mascot design, animation, or visualization implementation.

## Pending ChordMatiK implementation details / acceptance clarifications
- Smart switching must not silently contradict One-shot playback: define whether outgoing voices are released, faded, or allowed to finish, and how this differs in Gate mode.
- Specify whether the STRUM slider modifies a latched STRUM modifier and whether modifiers may stack with STRUM.
- Resolve exact chord spellings across Major, Natural Minor, Harmonic Minor (especially 7TH/9TH/SUS4), touch hold threshold, arpeggio note length/retrigger, and 8-voice stealing.
- Define recorded note representation (absolute MIDI notes vs degree/key/scale metadata) and response to key changes during sequencer playback.
- Display concepts require separate UX direction, performance budgets and physical iPad validation; do not add mascot or scope-heavy visual effects without approval.

## Approved — Final sampler and ChordMatiK technical decisions (2026-11-27)
- **Smart chord switching:** Short crossfade between chord performances.
- **One-shot / Gate:** One-shot plays the sample to its natural end; Gate stops on note release (with click-safe release treatment).
- **Voice stealing:** When the eight-voice-per-track cap is reached, replace the oldest active voice.
- **Modifier combinations:** 7TH + 9TH + STRUM may be combined. SUS4 replaces the third; exact combined voicing rules require validation.
- **Live chord recording:** Store the actual triggered notes (absolute pitches), not scale-relative chord degrees.
- **Defaults:** One-shot / Tape / Poly.
- **Manual assignment:** Select a sample, choose **ASSIGN**, then select destination track T1–T7. An existing assignment is never overwritten automatically; an explicit assignment may replace it.
- **STRUM speed:** Slow–Fast slider, approximately **20–150 ms between notes**. Final default and precise range are tuning parameters.

## Reconciliation — historical notes (superseded where noted)
- **Crossfade vs One-shot (RESOLVED for PR04):** Approved Smart Chord Priority, Option A, below supersedes the pending proposal. CHORD performances crossfade on replacement even in One-shot; independent NOTE/DRUM One-shots play to natural end subject to voice limits.
- **Mono arp vs default Poly:** No conflict: Poly is the default; selecting Mono enables the previously approved Up 1/8-note arpeggio.
- **Eight voices vs STRUM and stacked modifiers:** Enforce eight voices per track using oldest-voice stealing, with click-safe fade. Verify dense chords and retriggers in QA.
- **Absolute notes vs key changes:** Recorded pitches remain fixed; key/scale changes affect future live chord triggers. Exact sequencer editing semantics remain to be designed.
- **Scope:** Real-time Stretch DSP, non-destructive sample editing, persistence, and visual mascot remain outside PR04; basic click-safe Gate release is included.

## Open — requires explicit decision
- Explicit manual sample-to-track assignment interaction; whether a loaded sample selected for preview changes the active track.
- Record/import UX details, microphone monitoring, supported file formats, sample limits and preview.
- Non-destructive editing ranges and controls; default One-shot/Gate and Tape/Stretch modes, Gate note-off and looping behavior, time-stretch quality, and performance constraints.
- ChordMatiK implementation tuning: exact scale-derived seventh/ninth voicing tests, Gate envelope timing, sample root-pitch reference and touch threshold. Smart Chord Priority is approved; these tuning items are not permission to change its behavior.
- Scene transition, chaining, song mode, and scene copy rules.
- PR06 X/Y mapping, scope, automation and overwrite rules are RESOLVED in the 2026-11-29 section below; exact safe DSP curves/ranges remain engineering tuning.
- Local project format, storage quota, export/import behavior.
- PR06 retains both SPRING and HOLD (resolved 2026-11-29).

## Prototype discrepancies (not decisions)
The supplied HTML fills empty slots with predefined labels and plays oscillators. Its demo-kit button is prototype behavior and must not be mistaken for approval of factory sounds.

## Approved — PR04 Smart Chord Priority (Option A, 2026-11-27)
- **Scope of switching:** A CHORD pad creates a managed chord-performance group on its track. A newly triggered CHORD supersedes the previous group with a short, click-safe crossfade, **including in One-shot mode**. This is an explicit exception to the ordinary One-shot natural-end rule.
- **Ordinary One-shot:** Independent NOTE/DRUM sample triggers are not chord groups. Their voices continue until natural sample end after release, unless stolen to enforce the voice budget or stopped globally.
- **Gate:** Releasing a held pad ends its associated performance with a click-safe release. A sample also stops naturally at its buffer end; looping is not implied.
- **Pending attacks:** Switching chords cancels any not-yet-started STRUM or Mono arpeggio attacks from the outgoing chord.
- **Polyphony:** Eight simultaneously sounding voices maximum per track, counting crossfade tails. Steal the oldest sounding voice with a click-safe fade when needed. Mono permits one sounding voice per track; a new note replaces the previous without violating that cap.
- **Recording:** Keep actual absolute MIDI note pitches in existing live-recorded step events; do not re-harmonize recorded pitches when KEY/SCALE changes.
- **Scope control:** This resolves the crossfade/One-shot conflict for PR04. PR05 still owns sequencer clock and sample-based step playback. Precise fades, touch threshold, root pitch calibration and extended chord spelling are implementation tuning / QA topics, not additional approved features.
- **Contract:** `TASKS/PR04-CHORDMATIK-AUDIO-ENGINE.md`.

## Approved — Development order and Sample Editing placement (2026-11-28)
- **Keep PR05 as the real sample-based Sequencer.** Do not move Sample Editing ahead of PR05 or silently renumber PR06/PR07.
- **Sample Editing remains committed product scope** in a dedicated post-PR05 work item, with PR identifier to be assigned during planning. Approved capabilities: non-destructive TRIM, PITCH, VOLUME and REVERSE; preserve original user audio and allow edits to be revised/reset.
- Waveform presentation, trim handles, editing ranges, preview behavior, parameter storage, and interaction with playback require a separate UX/design round before an Antigravity implementation contract. No new editor UX details are approved by this scheduling decision.
- Documentation planning is authorized; implementation and merge are not.

## Approved — PR05 Real Sequencer design (2026-11-28)
- **Live REC quantization:** Q ON/OFF. Q ON quantizes newly recorded note onsets to the nearest 16th step; Q OFF preserves performed timing. Changing Q does not rewrite existing notes.
- **Step editing:** Keep the 16-step grid primary; tapping steps supports simple editing and a Note Detail view for inspecting/editing event notes and timing. Multi-event steps must not silently lose events.
- **Scene switching:** While transport runs, queue the selected scene for the **next bar boundary**; clearly show current and queued scene. Stopped scene selection is immediate.
- **Recording mode:** Continuous **Overdub**, including across the step 16-to-1 loop boundary. Preserve existing notes and add new events.
- **Event model:** Allow multiple independent note events per step, including repeated notes and chords, preserving absolute MIDI pitches and per-event onset timing offsets.
- **Duration:** Record note-on and note-off to preserve actual note length; Gate playback follows recorded hold duration, One-shot retains natural sample-end semantics subject to voice rules.
- **Scene Copy:** Copy the **entire scene**, including all seven tracks, note events, and existing automation, to a selected destination. Prevent accidental overwrites.
- **Scope:** PR05 replaces legacy SEQ-16 oscillator and setInterval scheduling with user-sample audio-clock playback. Song arrangement/chaining, continuous Mutate DSP automation, Sample Editing and persistence remain separate. Implementation requires a separate authorization; contract: `TASKS/PR05-REAL-SEQUENCER.md`.

## Approved — Product-wide display/control philosophy (2026-11-28)
- **LEFT DISPLAY = SEE & UNDERSTAND. RIGHT CONTROL SURFACE = TOUCH & PLAY.** Apply across the entire instrument, including existing and future modes.
- Left display presents context, scene overview, queued/active selections, sample/waveform and parameter feedback, note details, status, visualizations, warnings and confirmations.
- Right surface remains the primary touch/performance/control area: pads, knobs, navigation, Mutator and editing gestures. Information-heavy popups must not unnecessarily obscure it.
- Turning/changing the scene selector should reveal an informative scene overview on the left; preserve PR05 next-bar scene queueing and stopped immediate switching.
- Scene Copy should present source, destination and overwrite warning on the left while actions remain accessible on the right.
- This is a binding UX requirement for all future design decisions, contracts and acceptance tests; retrofit existing functionality through separate approved PR(s).
- Scene-only versus full-song playback is an identified missing capability. SONG arrangement/chaining remains **OPEN FOR DESIGN**, not approved implementation scope and not a PR05 release blocker.

## Approved — PR06 Mutator DSP & Automation (2026-11-29)
- X controls Filter; Y controls Drive/Bitcrush. Safe ranges and curves are engineering tuning, not extra effect selection.
- DSP is per-track; never mutate the entire master mix. Both live and sequenced voices on a track are processed.
- Record continuous, time-stamped X/Y gestures with sub-step resolution and Web Audio-clock replay; migrate legacy step-level data safely.
- PLAY + REC touch-write overwrites automation only during active joystick manipulation; untouched intervals and note events remain. CLR AUTO clears only the selected track in the active scene.
- Keep SPRING (return to center) and HOLD (latch last live position). Replay must remain authoritative outside live gesture overrides; record SPRING return when recording.
- Left display shows a lively PS1 radar and effect feedback but is strictly non-interactive. All actions remain on the right.
- Performance and sequencer step-editing responsiveness are explicit PR06 regression gates following earlier PR12 observations.
- Implemented in merged PR #15; owner reports positive physical iPad QA. Cold-start sample import/record sluggishness is accepted as deferred follow-up, not resolved. Contract: `TASKS/PR06-MUTATOR-DSP-AUTOMATION.md`.

## Approved — Scene / Song / Project integrated UX (2026-11-29)
- Six full, peer-level pages, exact order: **01 SAMPLER / 02 CHORDMATIK / 03 SEQ-16 / 04 SONG / SCENE / 05 MUTATE / 06 PROJECT**. SONG / SCENE and PROJECT are dedicated pages, never SEQ-16 submenus or secondary system dialogs. Preserve strict passive left display and right-only controls on all pages.
- LOOP retains one 16-step scene. CHAIN records continuously across a fixed selected sequence of empty or explicitly authorized scenes; at the end REC stops and PLAY loops. Reuse chains to overdub another track without altering other tracks. Preserve notes and continuous per-track Mutator automation across scene boundaries.
- Metronome OFF/REC/ON and optional one-bar count-in; click is an internal utility signal, not a factory sound or recorded/exported sample.
- Scene Library and Song Arrangement are separate: 64 scene slots with Copy, Clear, Duplicate, Move, Swap, Insert and Undo; Song Arrangement references reusable scenes and supports LOOP SONG / STOP AT END. Destructive changes protect referenced content.
- PROJECT dedicated page: NEW, SAVE, LOAD, IMPORT PROJECT, EXPORT PROJECT, EXPORT AUDIO. Portable **`.mmt`** format is versioned, self-contained and includes original user samples, scenes, tracks, chains, arrangement, settings and automation. WAV target stereo 44.1 kHz/16-bit with DSP and automation, excluding click.
- One integrated Antigravity Neon High implementation handover with internal checkpoints and one PR; owner physical iPad QA and explicit merge approval mandatory. Technical implementation and tests pending. Contract: `TASKS/SCENE-SONG-PROJECT-INTEGRATED.md`.
