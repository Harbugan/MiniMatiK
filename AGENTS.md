# MiniMatik — Agent Instructions

## Roles and language
Product owner makes decisions and performs acceptance testing. ChatGPT leads product design, specifications, and repository documentation. Google Antigravity writes implementation code. All app UI, code comments, commits, PR descriptions, contracts, and docs in English. Product-owner conversations may be in Danish.

## Non-negotiables
- Do not implement an unapproved design decision.
- Keep the existing visual baseline unless a task explicitly authorizes changes.
- Start with an empty 19-slot bank; no factory samples, hidden synthesizers or preset content in the intended product.
- Maintain seven tracks, 16 steps, 64 scenes, ChordMatiK, and persistent X/Y Mutate control.
- Target iPad 11-inch landscape with no page scrolling.
- Do not auto-merge. Do not silently expand PR scope.

## Before implementation
Read README.md, PRODUCT-SPEC.md, DESIGN-SYSTEM.md, DECISIONS.md, ARCHITECTURE.md, ROADMAP.md, BUGS.md. Follow the approved Task Contract. Flag ambiguities rather than inventing behavior.

## PR04-specific handoff
- Approved Smart Chord Priority (Option A) is specified in `DECISIONS.md` and `TASKS/PR04-CHORDMATIK-AUDIO-ENGINE.md`; follow both. A new CHORD group supersedes the previous group with a short crossfade even in One-shot, while independent NOTE/DRUM One-shots play out subject to voice limits.
- The contract is prepared documentation, not authorization to implement. Wait for explicit owner instruction before writing code. PR04 does not include PR05 sequencer audio migration.

## Delivery contract
One focused PR at a time. Provide changes, tests performed, known limitations, physical iPad QA checklist, and any required documentation updates. Wait for product-owner acceptance before merging. Keep documentation aligned with verified implementation, not aspirations.

## PR05-specific handoff
- Approved PR05 decisions and technical boundaries are documented in `DECISIONS.md`, `PRODUCT-SPEC.md`, `ARCHITECTURE.md`, and `TASKS/PR05-REAL-SEQUENCER.md`. Treat the contract as ready for review, not implementation authorization.
- PR05 replaces SEQ-16 legacy oscillator/setInterval playback with sample-based Web Audio-clock scheduling, while preserving PR04 ChordMatiK and existing sample routing. Do not expand into song arrangement, sample editing, Mutate DSP or persistence.
- Wait for explicit owner instruction before implementing; preserve owner physical iPad QA and no-auto-merge gates.

## Mandatory UX architecture — display vs controls (2026-11-28)
- LEFT DISPLAY = SEE & UNDERSTAND: contextual information, scene overview, visual feedback, previews, confirmations, warnings, parameter values and animations.
- RIGHT CONTROL SURFACE = TOUCH & PLAY: primary controls, knobs, pads, performance gestures, parameter manipulation and action initiation.
- Keep controls operable while presenting their feedback on the left display. Do not put information-heavy modal overlays over right-side performance controls by default.
- Apply this rule to every future feature, UX review and Antigravity Task Contract. Explicitly assess left/right ownership, touch ergonomics, no-scroll iPad landscape layout and regressions.
- Existing features require a separate, scoped retrofit and physical iPad QA. Do not silently rewrite application code or assume the retrofit is implemented.

### Clarification — strict non-interactive left display (2026-11-28)
- The LEFT DISPLAY is **output-only and never touch-interactive**. It has no tappable controls, buttons, editable fields, gestures or direct manipulation.
- **ALL user input and operation takes place on the RIGHT CONTROL SURFACE**, including navigation, selection, editing, confirmation, cancellation and performance. No exceptions implied by the phrase 'primary controls'.
- The left display only renders context, status, feedback, settings and their values, visual previews, warnings and animations in response to right-side input.
- Any earlier language suggesting optional left-display interaction or controls is superseded by this strict rule. Apply to the existing UI retrofit and all future task contracts and QA.
