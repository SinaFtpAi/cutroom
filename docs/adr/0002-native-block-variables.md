# ADR 0002: Block variables are HyperFrames-native only

Status: accepted. Date: 2026-12-14. Decision record for task P5.14
(follow-up to P5.01, P5.02 and P5.11; parity decision D-46).

## Context

Task P5.02 gave blocks a Cutwright runtime variable path:
`window.__CUTWRIGHT__.vars`, installed by the layer page generator.
That path made every block depend on a Cutwright host, so a HyperFrames
registry block could not work unchanged, and any HyperFrames runtime
(GSAP, CSS, Anime.js, Lottie, Three.js, canvas, WebGL shaders) had to
know about Cutwright before it could read a cue value. Cutwright must
never narrow what HyperFrames can do (D-46), and registry blocks
arrive as ordinary HyperFrames source. Task P5.14 therefore moves
variables to HyperFrames' own mechanism and removes the old path in
the same change (one way only, constitution C18).

## Decision

Cue variables reach a block only through HyperFrames native bindings:

- The host element that mounts a block carries the cue values in
  `data-variable-values`; HyperFrames layers them over the
  composition's declared defaults (`data-composition-variables`) for
  that one mount.
- The block reads them back bound (`data-var-text` and friends), as
  CSS custom properties (`var(--id)`), or in script with
  `window.__hyperframes.getVariables()`.

`window.__CUTWRIGHT__` keeps timing data only (frame, fps, size, words,
segments, camera, palette, markers) and `vars` is removed from the
runtime context in the same change. Every built-in block (the P5.11
starter set and the story caption block) is migrated; the five
numeric starters now read `scopedVars.<id> ?? <declared default>`
instead of preferring a scoped override over a cue value, because the
host mount is where the cue value enters: `getVariables()` returns
the cue value when one is set and the declared default otherwise.

`cutwright blocks lint` refuses every executable read of the removed
path (member, bracket, bare-object, and optional-chaining forms, in
inline and referenced scripts) with one finding per read naming the
native fix. Mentions in comments, strings, and prose never flag. The
composition variable extractor still recognises the old reads as
variable uses, so an undeclared id or a dynamic read is reported by
the surrounding checks exactly as before; the refusal is added on
top. A read through an alias of the whole context object
(`const c = window.__CUTWRIGHT__; c.vars`) has no `__CUTWRIGHT__.vars`
expression and is not detected; no shipped block does this.

Any HyperFrames runtime is allowed in a block; Cutwright's motion
helpers (`window.__CUTWRIGHT_RUNTIME__`) stay optional extras a block
may inline, never a requirement for reading variables.

The companion commands land with the same semantics:

- `cutwright blocks search "<query>"` wraps `hyperframes catalog` on
  the local `words` tier, which answers offline from the cached
  manifest. The on-device meaning tier (a one-time model download)
  runs only with `--on-device`.
- `cutwright blocks add <name>` accepts registry components
  (`compositions/components/<name>.html`) as well as blocks and
  reports which kind was installed.
- `cutwright blocks check [name]` runs `hyperframes check --json` over
  staged blocks with sample variables and maps each finding onto a
  Cutwright finding carrying its `Fix:` line.
- `cutwright blocks dev <name> [--snapshot|--keyframes]` stages one
  block as a previewable project whose host mounts it with sample
  (declared-default) variables, then starts the HyperFrames preview
  or captures stills/keyframes instead.

`buildBlockMount` in `@cutwright/graphics` is the one mount shape:
render mounts (task P5.04) and dev-preview staging both use it, so a
block previews exactly the way it renders.

## Evidence

- `packages/graphics/test/native-variables.test.ts`: an unmodified
  registry-style composition lints clean and settles on its cue
  values when the host mount carries them; a composition reading the
  old path fails lint with the native fix named; catalog search
  defaults to the words tier and honors the on-device opt-in; check
  findings map with their `Fix:` line; a component add reports its
  kind; dev staging writes a host with sample variables.
- Starter numeric tests: all five numeric starters settle on the
  native mount values with no Cutwright vars object installed, and
  every starter composition is free of the old path.
- The live `hyperframes catalog --query "lower third" --json` on the
  pinned 0.10.42 answers offline on the `words` tier (448 items);
  its envelope (`tier`, `total`, `results`) is what the CLI runner
  parses.
- The live `hyperframes check --json` on a staged starter block
  (pinned 0.10.42) reports per-pass sections (`lint`, `runtime`,
  `layout`, `motion`, `contrast`, `craft`) whose findings carry
  `severity`, `code`, `message`, `fixHint`, and `sourceFile`; the
  runner flattens all sections and maps them with their `Fix:`
  hints. Warnings (for example `outside_safe_zone`) pass through as
  warning findings, so a block can pass `blocks check` while still
  reporting what to weigh.

## Consequences

- The P5.04 composition generator must mount every cue through
  `buildBlockMount` (or an identical host element); there is no
  fallback path to fall back to.
- A registry block or component installs and renders with no
  Cutwright-specific edits (parity suite row, task P5.12).
- Blocks written against the old path fail `blocks lint` loudly
  instead of rendering empty variables; the finding names the exact
  replacement, so migration is mechanical.
- `blocks dev` staging folders for preview and snapshot runs are
  kept on purpose (the preview server serves from one; stills live
  in the other) and are reported by the command; keyframes runs
  clean theirs up.
