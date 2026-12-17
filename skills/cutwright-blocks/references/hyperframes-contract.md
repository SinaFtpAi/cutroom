# HyperFrames contract inside Cutwright

Back to [the blocks skill](../SKILL.md).

Cutwright pins HyperFrames and treats each block as a plain HyperFrames composition with a `block.yaml` manifest. This page states the contract as it applies inside Cutwright: what the composition must do, how values reach it, and what the parity suite guarantees.

## Composition shape

- The root element carries `data-composition-id`, `data-start`, `data-duration`, `data-width` and `data-height`. Each timed element uses `class="clip"`, `data-start` and `data-duration` in seconds, and shows over `[start, start + duration)`.
- The composition is a paused timeline whose length is the root `data-duration`. Register the timeline at `window.__timelines["<data-composition-id>"]` with `duration()` and `seek(timeSeconds)` before any DOM write, so a missing element cannot skip registration.
- A draw function is a pure function of seek time in seconds and the block's variables. Everything visible derives from the frame, timeline time or declared variables; there is no wall clock, unseeded randomness or network at render (constitution C3).
- Never tween `display`, `visibility` or `autoAlpha` on a `.clip`; animate a child. Animate transforms, not `left`, `top`, `width` or `height`. Hidden overlays use CSS `opacity: 0`, not an initial `tl.set` at 0. Every tween uses absolute time.
- Scope CSS under the block's own id or root. Nested compositions share one page, so shared CSS leaks (2026-10-22). Judge assembled layer stills, not only standalone block renders.
- Intended overflow or overlap carries `data-layout-allow-overflow` or `data-layout-allow-overlap`; the layout audit reads those markers. Safe areas come from the export preset, not hard-coded guesses.

## Native variables

Variables reach a block only through HyperFrames' native mechanism, so a registry block works unchanged from a cue:

- Declare `data-composition-variables='[...]'` on the root when the composition carries declarations. Its ids, types and defaults must match `block.yaml` exactly; lint checks both directions.
- Bind with `data-var-text` or `data-var-src`, with CSS custom properties (`var(--id)`), or read `window.__hyperframes.getVariables()` for logic. A cue's `vars` become `data-variable-values` on the host.
- Every manifest variable is used at least once unless the composition reads variables dynamically, and every variable used is declared in the manifest. A mismatch fails `blocks lint`.
- `window.__CUTWRIGHT__.vars` was removed. `window.__CUTWRIGHT__` carries timing data only: `frame`, `fps`, `width`, `height`, `words`, `segments`, `camera`, `palette` and `markers`. A composition that reads the removed path fails lint with a finding that names the fix.
- Variable types are `string`, `number`, `boolean`, `enum` with a non-empty `values` list, `color` and `media`. A `media` variable is a 64-character lowercase hex media-store hash, never a path; the generator resolves it to a staged asset for the block. A variable without a default is required in every cue.

## Runtimes

Any HyperFrames runtime is allowed inside a block as long as `blocks lint` and `blocks check` pass: GSAP, CSS `@keyframes`, Anime.js, Lottie, Three.js, canvas, WebGL shaders and SVG paths. Cutwright's own motion helpers stay optional; a registry block never depends on them.

The parity suite renders one fixture per listed runtime and measures each still, so a runtime row leaving the suite fails CI. If a block uses GSAP, remember a `filter` tween replaces a CSS `filter` on the same element (put shadows on `text-shadow` or a wrapper), and use `power1.inOut` for a fade that should read across its window (2026-10-21, 2026-10-22).

## Media and sounds

- `<video>`, `<audio>`, images, animated GIF and HEIF work inside compositions. A video block's media comes from a `media` variable hash, so the generated layer page stages the asset as a root-relative path for HyperFrames.
- Every `<audio>` element in a block composition is listed in `block.yaml` under `sounds` with `{ id, gain_db? }`. Every `sound` id exists in the composition and every audio element id is listed. The mix places each listed sound at the cue's start frame with its gain; the block cannot drop it.
- For an effect with a visual cause, anchor the cue and the matching `sound.sfx` entry to the same word or frame (2026-11-14). Block audio heard in the mix at the cue frame is a parity row.
- Asset paths are root-relative inside the composition, including in sub-compositions. No `crossorigin` on media. Never `play()`, `pause()` or seek media; a `<video>` keeps its sound only with `data-has-audio="true"`, else it is muted.

## Fonts

- Cutwright localises fonts into the workspace before any render (`hyperframes-localize-fonts`), so no render fetches a font from the network (C3).
- Fonts are OFL or another licence allowed by C6. Only bundled system font families resolve by name; any other family needs `@font-face` pointing at a file inside the workspace. Missing local files fail as a missing font finding.
- A block keeps its own font files in its folder, or references workspace assets that already passed localisation. Never commit a font over 5 MB or with an unknown licence.

## Motion blur, HDR and alpha formats

- Motion blur is an authored page option and a per-layer render option, off by default. Capture and filter tiers both have a parity fixture; a block author enables the authored page blur with its documented attribute or setting, and the look station chooses the per-layer option.
- HDR is passthrough when the export preset is HDR; SDR is the default. SDR and HDR clips follow the export preset, not a block default.
- Layer renders use the fastest alpha format the bench picks: MOV ProRes 4444 with alpha, WebM VP9 with alpha or a PNG sequence. Each is a parity row and is selected by Cutwright, not by the block.
- Shader transitions are a separate capability; a transition block that renders both endpoints has a parity fixture. Shader transitions run through the layer render path and must stay deterministic.

## Determinism, runtime helpers and standalone preview

`blocks lint` refuses nondeterministic or external calls with `CR-E6102` at the reported line, including in locally referenced scripts:

- No `Math.random`, `Date.now`, `new Date`, `Date()`, `performance.now`.
- No `fetch`, `XMLHttpRequest`, `WebSocket`, `EventSource`, `sendBeacon`, `setTimeout`, `setInterval` or remote script `src`.

The generated layer page includes `runtime.js` and `data.js` and installs Cutwright's runtime helpers, which publish:

- `window.__CUTWRIGHT__`: `{ frame, fps, width, height, words, segments, camera, palette, markers }`.
- `window.seek(frame)`: the frame-based seek contract; HyperFrames seeks arrive as `hf-seek` events in seconds and the runtime converts them to the nearest frame.
- `window.__CUTWRIGHT_RUNTIME__`: pure helpers plus context-bound lookups, `seek`, `seekToSeconds`, `onFrame(callback)` and `context`. Helpers include `interpolate`, `spring` (`smooth`, `snappy`, `bouncy`, `heavy`; pass `durationInFrames` to land on an exact frame), `cubicBezier`, `EASINGS`, cubic easings, `clamp`, `lerp`, `delay`, `all`, `sequence`, `loop`, `random(seed)`, `wordFrame`, `atMarker` and `cameraAtFrame`.

`blocks dev` and `blocks check` stage a block standalone without the layer runtime. Guard runtime access (`const runtime = window.__CUTWRIGHT_RUNTIME__;`) and fall back to a local ease or HyperFrames timeline when it is absent; use `window.__CUTWRIGHT__?.palette ?? {}` with a fallback for format colours. A block with guarded helpers works in both preview and a generated layer.

## What the parity suite guarantees

`pnpm test:parity` runs the fixtures listed in `docs/parity.md`. Each row marked `suite` in `plan/parity.md` proves its capability through Cutwright, not by calling HyperFrames directly: compositions and timed sub-compositions, native variables, one block per runtime, video and audio media (including block audio placement within 1 ms of the cue frame), `@font-face` local fonts with no remote fetch, layout allow markers and refusal of unmarked overflow, shader transitions, motion blur, MP4/MOV/WebM/PNG output formats, catalog search on the words tier, registry block and component add, media-treatment overlays, lint and check findings with their fix line, snapshot stills, strict render, and telemetry-off checks. Removing support for any row fails CI, and the suite runs in every phase gate from P5 on. HDR passthrough follows the export preset (SDR is the default) and is not a suite row.
