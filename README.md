# MiniMatik (ミニマティック)
**Created by H∆RBUGΛП**

MiniMatik is a sample-first, playful music workstation designed for an 11-inch iPad in landscape. Its identity combines 1990s Japanese industrial design, early PlayStation low-poly graphics, and compact performance-focused musical interaction.

## Product principles
- The soundbank starts empty: 00/19. No factory sounds or instruments are part of the intended product.
- Users record or import samples, assign them to seven tracks, and perform through ChordMatiK or a 16-step sequencer.
- Up to 64 scenes; an always-visible X/Y Mutate stick for live performance and automation.
- Full-screen app interface, not a rendered hardware enclosure.
- Product UI and repository documentation are in English; product discussions and approvals happen in Danish.

## Status
PR02 (Real Soundbank Foundation, #1), PR03 (Modular Foundation, #2), PR04 (ChordMatiK Audio Engine, #4), PR05 (Real Sample Sequencer, #8), and the Display & Control UX Retrofit (#12) are all merged to `main` and accepted. MiniMatik now runs end-to-end on real user-supplied `AudioBuffer` samples with Web Audio-clock lookahead sequencing, `Q ON/OFF` continuous overdub, Note Detail editing, next-bar scene queueing, whole-scene copy, and a strictly passive Left Display / Right-Only Control Surface layout. Real-time Mutator DSP & continuous automation (PR06), Scene/Song Mode, non-destructive Sample Editing, Stretch DSP, and project persistence (PR07) are planned next.

## Workflow
ChatGPT: product/design direction and documentation. Product owner: decisions and physical iPad QA. Google Antigravity: implementation in scoped PRs. No automatic merges. See AGENTS.md, ROADMAP.md, and DECISIONS.md.

## Running
Serve the repository directory over HTTP/HTTPS (for example, `python3 -m http.server 8000`) and open `index.html` (e.g., `http://localhost:8000/`). Native ES modules (`<script type="module">`) are not guaranteed to load over `file://`. Microphone recording requires a secure context (`HTTPS` or `localhost`). The current prototype loads Tailwind CSS and Google Fonts from CDNs, so the full appearance requires network access.
