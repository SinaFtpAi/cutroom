# ADR 0001: Pin HyperFrames 0.10.42 exact

Status: accepted. Date: 2026-12-14. Decision record for task P5.00
(decision D-47, ruling R-07 for the previous pin). Full measurements:
`plan/reviews/P500-hyperframes.md`.

## Context

Cutwright renders graphics with HyperFrames as a devDependency of
`@cutwright/render`, exact-pinned since P0.05. D-47 (2026-12-13) says
Cutwright uses the latest stable HyperFrames and moves the pin before any
graphics work lands on it. The existing pin was 0.10.27 (2026-12-09).
On 2026-12-13 the latest stable (`latest` dist-tag, never a
pre-release) was 0.10.42, published 2026-12-13. The task text named
0.10.40 as the latest stable on 2026-12-13 at planning time; 0.10.41
and 0.10.42 were released later that day, so the pin moves to 0.10.42.

## Decision

Pin `hyperframes` to exactly `0.10.42` (no range) in
`packages/render/package.json`, with the lockfile update that follows.
pnpm adds `hyperframes@0.10.42` to `minimumReleaseAgeExclude` in
`pnpm-workspace.yaml` under its supply-chain policy, as it did for
0.10.27 in P0.05; that line is part of the pin. The licence stays
Apache-2.0, so the existing HyperFrames attribution in `NOTICE`
already covers the new version and is kept unchanged.

Evidence, from the P0.05 benchmark rerun with baseline 0.10.27 and
candidate 0.10.42 (`scripts/hf-ab/run.sh`, reel 02 stage trimmed to 60
frames, 1 worker, CPU software browser, Linux headless):

- `check` passed (exit 0, zero errors) on both versions.
- Both rendered 60 of 60 frames on dense (-g 30) and sparse (-g 150)
  keyframe bases.
- Cross-version PSNR averaged 56.7 dB (min 53.8 dB) on both bases; the
  Chrome build is identical (chrome-headless-shell
  linux-158.0.8127.107), so this is the closest cross-version frame
  match measured so far (P0.05 measured 45 dB against 0.8.93).
- `cutwright doctor` passes with the new pin installed.
- The CLI command table is unchanged (57 commands; diff: only the
  version line and the snapshot description), and
  `scripts/parity/hyperframes-commands.mjs` passes against it.
- Telemetry: `HYPERFRAMES_NO_TELEMETRY=1` still reports
  `"enabled": false` with source `HYPERFRAMES_NO_TELEMETRY`, in both
  the bare CLI and through the pinned workspace install.

## Consequences

Breaking changes in 0.10.28 to 0.10.42 that Cutwright must know about:

- 0.10.31 moved `@hyperframes/parsers/timeline-lanes-html` to
  `@hyperframes/core/timeline-lanes-html`. Cutwright imports neither
  subpath, so nothing to change; recorded here so a later import uses
  the new path.
- New `check` and `lint` warnings will reach blocks and layer
  compositions: Persian/Arabic/Urdu letter-per-element splits, RTL
  word rows without direction, `setTimeout`/`setInterval`, GSAP
  tweens past a clip's end, edge-cropped text pills, SVG strokes
  across labels, the final resting frame, and unmounted
  compositions. `blocks lint` and `blocks check` map these to
  findings (P5.14, P5.09); each is listed in `plan/parity.md`.
- From 0.10.41, render and doctor fail on Linux with no fonts instead
  of rendering blank text. Cutwright renders only with workspace-local
  fonts, so this turns a silent wrong render into a clear failure.
- From 0.10.42, `doctor --json` reports local render readiness. A
  candidate input for `cutwright doctor`, not adopted here.

Standing consequences of D-47: at every phase gate the root runs
`hyperframes upgrade --check --json`; when a newer stable exists, a
lane D task moves the exact pin with the P5.00 steps (measurements,
goldens, release notes into `plan/parity.md`, an ADR in this folder,
and the command-table check). A version that fails stays unpinned
with a ruling.
