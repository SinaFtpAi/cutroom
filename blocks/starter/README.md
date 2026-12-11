# Starter blocks (authored, task P5.11)

Twenty Cutroom-authored compositions for talking-head reels: lower thirds,
counters, charts, callouts, progress bars, a logo reveal, a comment bubble,
and checklists. They are an authored starter set covering registry-style
categories. They are **not** HyperFrames registry installs: no registry item
source is vendored here, and the `starter/` group name claims no registry
provenance, so a real `cutroom blocks add <name>` install into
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

## Goldens

`golden.png` stills are captured at each block's midpoint final state. The
frame comparator required by `plan/testing.md` section 3 does not exist in
this repo yet, so the starter test hash-pins each still (SHA-256) as an
interim pin. Replacing the hash pin with comparator checks is a lead-owned
follow-up shared with the later golden suites (P5.05, P5.07); updating a
hash needs a fresh snapshot and a commit saying why the still changed.

## Fonts

Each block vendors its own Vazirmatn Regular and Bold under `assets/fonts/`
(OFL, see `NOTICE`) so standalone lint and snapshots work without the
setup fetch. This bypasses the fetched-fonts mechanism on purpose until
the generator exists:

TODO(owner): dedupe per-block Vazirmatn copies; fix when the P5.04 generator injects fonts from assets/fonts (decision R-05).
