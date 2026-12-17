# Parity ledger: nothing is lost

Every capability of HyperFrames (pinned to the latest stable, D-47) and every tool of the old Studio repo, with its home in Cutwright
or the reason it is not carried (D-46). Rules:
- A capability leaves this list only by a row that says where it went or "not carried because …" with Sina's yes.
- The parity suite (P5.12, `tests/parity/`) exercises every row marked **suite**; it runs in CI from P5 on and in
  every phase gate, so a later change cannot silently drop one.
- A HyperFrames upgrade (new pin, ADR) adds its new capabilities here first, each with a home or a reason.
- P14.05's gate reads this file; an open row fails it.

## HyperFrames (pinned to the latest stable: 0.10.42 on 2026-12-13, D-47)

Every command of the pinned CLI and every engine capability. "Through Cutwright" means a Cutwright command or node wraps
it; "in blocks" means an agent uses it directly while authoring a block or its assets (taught by `cutwright-blocks`);
"off" means Cutwright switches it off because it sends media, data or account details out (C15) or needs a paid
account, with the reason. `scripts/parity/hyperframes-commands.mjs` reads the pinned CLI's command table and fails
CI when a command has no row here, so an upgrade cannot add a capability nobody knows about (P5.12).

### Composition and runtime

| Capability | Cutwright home | Suite |
|---|---|---|
| Compositions, sub-compositions, `class="clip"` timing, paused timelines | Blocks are plain HyperFrames compositions (F-43, P5.01); the generator mounts them per layer (P5.04) | suite |
| Native variables (`data-var-*`, `data-variable-values`, `var(--id)`) | The only way variables reach a block, so registry items work unchanged; `window.__CUTWRIGHT__` adds timing data only (P5.14) | suite |
| Runtimes: GSAP, CSS `@keyframes`, Anime.js, Lottie, Three.js, canvas, WebGL shaders, SVG paths | All allowed in blocks if `check` passes; Cutwright's motion helpers are optional (P5.14) | suite: one block per runtime |
| `<video>`, `<audio>`, images, animated GIF and HEIF inside compositions | Block media from the media store by hash; block audio placed in the mix (P5.13, F-50) | suite |
| Fonts: bundled, `@font-face`, Google Fonts, `hyperframes-localize-fonts` | Fonts are localised into the workspace before any render (no network at render time, C3); OFL only (C6) (P5.13) | suite |
| Safe-area guides, `data-layout-allow-overflow/overlap` | Safe zones per export preset (F-53) passed to the layout audit | suite |
| Shader transitions | F-48 (P5.10) | suite |
| Motion blur (capture and filter tiers) | A per-block and per-layer render option, off by default, chosen in the look station (P5.09) | suite |
| HDR (HDR video, layered HDR, clip-path and masks on HDR) | HDR passthrough when the export preset is HDR; SDR is the default (P5.09, F-53) | |
| Output formats: MP4, MOV ProRes 4444 with alpha, WebM VP9 with alpha, PNG sequence | Layer renders use the fastest alpha format the bench picks (ProRes 4444, WebM alpha or PNG) (P5.09, F-90) | suite |
| `hyperframes/api` (render worker sizing) | The render pool sizes its HyperFrames workers from it (P5.09, F-102) | |
| `@hf-result` and `@hf-diagnostic` JSON lines | Parsed into run records and findings (P5.09) | |

### Registry and authoring

| Command | Cutwright home | Suite |
|---|---|---|
| `catalog` (words tier; on-device tier with a one-time download) | `cutwright blocks search`; the on-device tier only when the user opts in (P5.14) | suite |
| `add` (blocks and components) | `cutwright blocks add` with a generated manifest (P5.01; components from P5.14); components as caption styles and cue effects (P5.13) | suite |
| `init`, `templates` (style templates, Pro) | `blocks new`; `templates` only with the user's own HyperFrames Pro account, never by default | |
| `figma` (assets, tokens, components over REST) | In blocks: import a design as a block or theme tokens with the user's Figma token (by name only, C7) | |
| `capture <url>` (a website as assets) | In blocks: assets for a block, each with a source record (F-59) | |
| `tts` (local Kokoro-82M) | In blocks: a short voice line for a graphic or explainer, saved as an asset with a source record (F-59); not a Cutwright node in v1 | |
| `media-treatment` (HUD, light-leak, flash, freeze-frame overlay blocks) | In blocks via `blocks add`; footage finishing (grain, vignette, blur) is F-38 (P6.11) | suite |
| `media-use` (resolve and operate on project media) | Cutwright's media store and asset variables replace it inside Cutwright (P5.13) | |
| `remove-background` (local model; transparent WebM, ProRes 4444 or PNG) | A matte engine candidate in `cutwright bench` if its model licence passes C6 (F-93, P8) | |
| `transcribe` (word timestamps; whisper.cpp, Parakeet via sherpa) and `models` | Transcribe engine candidates in `cutwright bench` (F-21, F-91, P8); `doctor` reports their models | |
| `beats` | Beat grid (F-51); bench compares both | |
| `audio` (onsets, peaks, loudness, silence) | SFX peak placement and mix checks may call it (F-50, P6.03) | |
| `normalize-audio` | Mix and loudness (F-50) | |

### Checking and seeing

| Command | Cutwright home | Suite |
|---|---|---|
| `lint` (including Persian, Arabic and Urdu letters split into one element each; GSAP tweens past a segment's end; RTL word rows without dir or direction; `setTimeout`/`setInterval` in compositions) | `blocks lint` and every layer composition (P5.14, P5.09) | suite |
| `check` (lint, runtime, layout, contrast, `sweep_static`, unmounted compositions, final resting frame, edge-cropped text pills, SVG strokes across labels, text over faces) | `blocks check` and every generated layer composition, mapped to findings with the `Fix:` line (P5.14, P5.09); text over faces is part of caption QA (F-54) | suite |
| `layout`, `inspect`, `validate` | Deprecated aliases of `check`; not used | |
| `snapshot` (`--at`, `--range`, `--composition`, `--elements`, `--zoom`, `--angle`, `--against`, single HTML file) | Block golden stills and `blocks dev --snapshot` (P5.14); `--elements` feeds caption and cue QA with what is visible per frame (F-54) | suite |
| `keyframes` (GSAP, CSS, Anime.js, paths, onion-shot) | `blocks dev --keyframes` for authors (P5.14) | |
| `compare` (variants into one labelled sheet) | Story versions and A/B looks in review (F-55) | |
| `grade-compare` | Grade check (F-34) | |
| `diff` (render versus an original: SSIM, worst moments, cuts) | Migration and parity checks against old finals (F-65), and the replay test's frame comparison (F-134) | |
| `measure` (cuts, events, eases, motion energy, ink, look, faces, hands, lip sync) | Reference study (F-69, P7.12) uses it next to Cutwright's own measures | |
| `benchmark` | `cutwright bench` includes HyperFrames render configs (F-90) | |

### Timeline, preview and project

| Command | Cutwright home | Suite |
|---|---|---|
| `timeline` (`move`, `trim`, `split`, `set`, `duplicate`, `delete`, `apply`, `undo`, `ids`), `history`, `compositions`, `info` | Inside a block only, for authors; the edit's timeline is `edit.yaml` with versions and undo (F-106) | |
| `preview` (Studio, managed background sessions), `play` (light player) | `cutwright blocks dev` (P5.14); the Cutwright app uses the HyperFrames player for block previews (F-113) | |
| `open`, `catch-up` (desktop app) | Optional for block authors; never needed by Cutwright | |
| `present` (slideshow decks) | Not video editing; not used | |
| `render` (`draft`, `looks`, `delivery`; `--strict`; `--batch`; `--docker`; detached) | Layer render with `--strict` always on (P5.09); qualities follow proxy and final profiles (F-96, F-53); variants reuse the layer cache instead of `--batch`; Cutwright's container image replaces `--docker` (P14.02) | suite |
| `clean` | Called by Cutwright's cache prune for HyperFrames' own leftovers (F-04) | |
| `doctor` (including `--json` local render readiness from 0.10.42), `browser` | Wrapped by `cutwright doctor` (P2, done); the JSON readiness flag is a candidate input for the doctor dependency checks | |
| `docs` | `cutwright-blocks` links the topics | |
| `skills`, `update`, `upgrade` | `cutwright skills install --with-hyperframes` at the pinned version (P11.20); upgrades only by the rule of D-47 | |

### Off in Cutwright

| Command | Why it is off |
|---|---|
| `auto` (talking-head effects and captions; transcribes on HeyGen) | Sends footage out (C15); Cutwright's stations do this job locally |
| `reverse` (reverse-any-video run) | Runs on HeyGen's service (C15); reference study (F-69) is the local path |
| `cloud`, `lambda`, `cloudrun` | Render elsewhere; reserved "render backend" extension point (`architecture.md` §19, Later) |
| `share`, `publish` | Upload renders to HeyGen (C15); Cutwright has review and, later, publishing (D-26) |
| `auth`, `billing`, `usage` | Account features; nothing in Cutwright needs a HeyGen account |
| `telemetry`, `feedback`, `events` | Telemetry (C15); switched off in every call, checked by `doctor` (P5.12) |
| `memory` (agent preferences across projects) | Taste lives in format playbooks (F-82), not machine-local memory |

## The old Studio repo's tools

| Tool | Cutwright home | Suite |
|---|---|---|
| `system/tools/transcribe`, `align`, `takepick`, `matte`, `mattehq`, `segment`, `depth`, `voiceclean`, `voiceenhance` | Python tools behind the bridge (`architecture.md` §10; P2 to P4, P8) | |
| `system/tools/openrouter` | The `gemini` transcribe engine's client (F-21) | |
| `system/tools/timeline` (cut to DaVinci Resolve) | Interchange (F-64): FCPXML and OTIO that Resolve 18+ imports (P7.05) | |
| `system/tools/openverse` (openly licensed sound search with credit lines) | Asset sources and credits: `cutwright sound search|fetch` (F-59, P6.10) | |
| `system/tools/voice-diff` (script versus what was said) | Said-versus-script diff feeding the script playbook (F-136, P13.10) | |
| `system/tools/foley` (MMAudio) | Not carried: non-commercial licence (C6); SFX come from sourcing (F-59) | |
| `system/studio/tools/export_qa`, `compare_frames`, `cues`, `review_notes`, `grade_check` | `packages/qa` and Python tools (P4 to P6) | |
| `system/studio/tools/batch` | The executor and the server queue (F-04, F-102) | |
| `system/studio/tools/review/` (review page) | Review (F-62) and the final station (F-116) | |
| `system/studio/tools/shorts` (clip candidates from long transcripts) | Clip finder (F-146, P14.10) | |
| `system/studio/tools/fetch_ref`, `measure_reference` | Reference study: `cutwright reference fetch|measure` (F-69, P7.12) | |
| `system/studio/tools/shortlist` (B-roll with rights sidecars) | B-roll library with rights (F-69, P7.12) | |
| `system/studio/tools/insights_map` (Instagram retention to frames) | Later: post metrics (F-151) maps retention to frames; kept in Studio until then | |
| `system/studio/media.py` | Storage backends (F-144); Studio's S3 extension (`studio.md` S1.04) | |
| Series kit and stage (`creators/sina/series/...`) | Blocks and styles (F-46), moved to Studio's block pack by P14.08 | |
