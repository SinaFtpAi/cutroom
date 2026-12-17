# Starter blocks (authored, task P5.11)

Twenty Cutwright-authored compositions for talking-head reels: lower thirds,
counters, charts, callouts, progress bars, a logo reveal, a comment bubble,
and checklists. They are an authored starter set covering registry-style
categories. They are **not** HyperFrames registry installs: no registry item
source is vendored here, and the `starter/` group name claims no registry
provenance, so a real `cutwright blocks add <name>` install into
`blocks/registry/<name>/` can never be silently shadowed by these copies.

Each block is a standalone 1080x1920 composition with a completed
`block.yaml`, Persian-safe text variables, and a `golden.png` still.

## Timelines

Every block registers a seek-driven timeline on `window.__timelines` before
any DOM write. Seeking is a pure function of time in seconds (card entrance,
plus data animation where the block has data: counting, growing bars and
rings, staggered rows, a sparkline), with no clock, no randomness, and no
network (constitution C3). Non-finite cue numbers fall back to the authored
default, and missing elements are guarded, so neither can skip registration.

Percent and value labels are derived in the block script from their number
variable (the single source of truth). A cue sets only the number; the
Persian label, including its percent sign where the design carries one,
always describes the current fill.

Each standalone block carries its own copy of the timeline, easing, and
Persian-digit helpers, because no shared runtime exists in this base yet:

TODO(#P5.02/P5.04|lead): dedupe the per-block timeline/easing/Persian-digit script boilerplate; fix when the P5.02 runtime / P5.04 generator can inject shared helpers into generated layer pages.

## Goldens

`golden.png` stills are captured at each block's midpoint final state. The
frame comparator required by `plan/testing.md` section 3 does not exist in
this repo yet, so the starter test hash-pins each still (SHA-256) as an
interim pin. The hash pin covers the committed still bytes only, so a
rendering change in `index.html` fails CI only once snapshots are
recaptured. Updating a hash needs a fresh snapshot and a commit saying
why the still changed.

TODO(#P5.05/P5.07|lead): replace the SHA-256 golden pins with frame comparator checks (PSNR >= 45 dB); fix when the `plan/testing.md` section 3 comparator lands in this repo.

## Fonts

Each block vendors its own Vazirmatn Regular and Bold under `assets/fonts/`
(OFL, see `NOTICE`) so standalone lint and snapshots work without the
setup fetch. This bypasses the fetched-fonts mechanism on purpose until
the generator exists:

TODO(#P5.04|lead): dedupe per-block Vazirmatn copies; fix when the P5.04 generator injects fonts from assets/fonts (decision R-05).
