# Making a new block

Back to [the graphics skill](../SKILL.md).

A routine edit is data only: no code in a reel folder (constitution C1). Add a block only when no built-in, workspace or registry block fits and the capability is reusable. For the HyperFrames contract, every runtime, registry search and add, `blocks check` and `blocks dev`, read `../cutwright-blocks/SKILL.md` too.

## Scaffold

Run `cutwright blocks new <group>/<name>` from a workspace (or pass `--workspace <dir>`). The workspace file `cutwright.workspace.yaml` supplies `paths.blocks`, and the command writes `<paths.blocks>/<group>/<name>/block.yaml` and `index.html`.

- Use a name like `series/score-badge` or `starter/quote-card`: lowercase words joined by dashes, with an optional group. The folder path must equal the manifest `name`.
- The reserved `registry` group is refused here; `cutwright blocks add <registry-name>` owns registry installs.
- An existing folder is refused, and the scaffold is published atomically.
- The scaffold passes `blocks lint` unchanged: a `front` layer, a 2 s default duration with a 0.6 s minimum, `safe_zone: true`, one string variable `title`, and a composition that binds it. Replace these with the real block.
- Run `cutwright blocks list` to confirm the new block appears with source `workspace`, layers and variables.

## Manifest `block.yaml`

The live schema is `cutwright schema block`. Required fields:

- `version: 1`.
- `name`: `<group>/<name>`, matching the folder path.
- `description`: one or two sentences for cue writers, saying what the block draws.
- `layer`: one or more of `back`, `front`, `wall`, `full`; a cue may only use one of these.
- `duration`: `{ min_s, default }`; `default` is seconds or `until_segment_end`; `min_s` is the minimum on-screen time.
- `variables`: typed variables with `id`, `type` (`string`, `number`, `boolean`, `enum`, `color`, `media`), optional `default`, `description`, and `values` for an `enum`. An enum needs a non-empty `values` list and its default must be in that list. A variable with no default is required in every cue.
- `composition`: the composition file name inside the block folder, usually `index.html`. It must resolve inside the block folder, with no symlink escape or `..` path.

Optional fields:

- `safe_zone`: `true` or a safe-zone name when the block respects the export safe zone.
- `sounds`: `[{ id, gain_db? }]` for each `<audio>` element in the composition. The mix places each listed sound at the cue start frame with its gain; every `<audio>` element in the composition must be listed, and every listed id must exist in the composition.

## Composition `index.html`

- Make it a standalone HyperFrames composition with `data-composition-id`, `data-start`, `data-duration`, `data-width` and `data-height` on the root, a timeline registered at `window.__timelines["<composition-id>"]`, and a draw function that is a pure function of the seek time in seconds (and the cue variables). Register the timeline before any DOM write so a missing element cannot skip registration.
- Variables reach a block only through HyperFrames native bindings:
  - Declare `data-composition-variables='[...]'` on the root when you carry declarations. Its ids, types and defaults must match the manifest exactly; lint checks both directions and compares types and defaults.
  - Bind with `data-var-text` or `data-var-src`, with CSS custom properties (`var(--id)`), or read `window.__hyperframes.getVariables()` for logic.
  - Never read `window.__CUTWRIGHT__.vars`: that path was removed; `window.__CUTWRIGHT__` carries timing data only (`frame`, `fps`, `width`, `height`, `words`, `segments`, `camera`, `palette`, `markers`).
  - Every manifest variable must be used at least once (unless the composition reads variables dynamically), and every variable used must be declared in the manifest (`CR-E1104`).
- Scope CSS under the block's own id or root. Nested compositions share one page, so shared CSS leaks (2026-10-22). Hidden overlays use CSS `opacity: 0`, not an initial `tl.set` at 0, and every tween uses absolute time. Nested visibility is framework-managed: animate `opacity` only on direct `.clip` children, never `display`, `visibility`, `autoAlpha` or class swaps. Judge assembled layer stills, not only standalone block renders (2026-10-22).
- Fonts stay local inside the block folder or workspace assets with an allowed licence (OFL for fonts); never fetch fonts, scripts or media at render time. Media variables take a media-store hash and the generator stages the asset.
- If using GSAP, remember a `filter` tween replaces a CSS `filter` on the same element (put shadows on `text-shadow` or a wrapper), and use `power1.inOut` for a fade that should read across its window (2026-10-21, 2026-10-22).

## Determinism

`blocks lint` refuses any nondeterministic or external call with `CR-E6102` at its line, including in local referenced scripts:

- No `Math.random`, `Date.now`, `new Date`, `Date()`, `performance.now`.
- No `fetch`, `XMLHttpRequest`, `WebSocket`, `EventSource`, `sendBeacon`, `setTimeout`, `setInterval`, and no remote script `src`.
- No wall clock, no unseeded randomness, no network during render (constitution C3). Derive values from the frame, the timeline time or the cue variables, and use the seeded runtime stream where pseudo-randomness is needed.

## Runtime helpers inside a layer page

The generated layer page includes `runtime.js` and `data.js` and calls `installCutwrightRuntime`, which publishes:

- `window.__CUTWRIGHT__`: `{ frame, fps, width, height, words, segments, camera, palette, markers }`.
- `window.seek(frame)`: the frame-based seek contract. HyperFrames seeks arrive as `hf-seek` events in seconds and the runtime converts them to the nearest frame (`seekTimeToFrame`).
- `window.__CUTWRIGHT_RUNTIME__`: the pure helpers plus context-bound lookups, `seek`, `seekToSeconds`, `onFrame(callback)` and `context`.

Helpers to use instead of hand-rolling motion:

| Helper                                                                                                                            | Use it for                                                                                                                                                  |
| --------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `interpolate(frame, inputRange, outputRange, { easing, clamp })`                                                                  | Keyframed value between strictly increasing stops; one easing for all segments or one per segment.                                                          |
| `spring({ frame, fps, preset, stiffness, damping, mass, durationInFrames, from, to })`                                            | Physics motion. Presets: `smooth` (critically damped, no overshoot), `snappy`, `bouncy`, `heavy`; pass `durationInFrames` to land exactly on a frame count. |
| `cubicBezier(x1, y1, x2, y2)`, `EASINGS` (`linear`, `ease`, `easeIn`, `easeOut`, `easeInOut`)                                     | CSS-style easing curves.                                                                                                                                    |
| `easeOutCubic`, `easeInCubic`, `easeInOutCubic`, `easeOutQuart`                                                                   | Polynomial easings matching the series block library.                                                                                                       |
| `clamp`, `lerp`                                                                                                                   | Unit-range clamping and linear interpolation.                                                                                                               |
| `delay(frameFn, frames)`, `all(...frameFns)`, `sequence([{ durationInFrames, run }])`, `loop(frameFn, periodFrames, iterations?)` | Compose frame functions; `sequence` is half-open and yields `undefined` outside its steps, so use it to hide.                                               |
| `random(seed)`                                                                                                                    | Seeded stream: `random(seed)` returns a function; call it once for a stream, or `random(frame)()` for one frame-pure value.                                 |
| `wordFrame(segmentId, text, options?)`, `atMarker(name)`, `cameraAtFrame(frame)`                                                  | Look up aligned word frames, marker frames and the camera state through the context-bound helpers.                                                          |

Use them carefully:

- `blocks dev` and `blocks check` stage a block standalone without the layer runtime, so guard runtime access: `const runtime = window.__CUTWRIGHT_RUNTIME__;` and fall back to a local ease or HyperFrames timeline when it is absent. A block with a guarded runtime helper works in both preview and a generated layer.
- Use `window.__CUTWRIGHT__?.palette ?? {}` for format colours with a fallback for standalone preview.
- Prefer `smooth` for entrances and serious content; `durationInFrames` gives an exact landing frame. Use `bounce` only when the playbook asks for it.
- Keep one thing moving at a time and follow the motion craft in [look-craft.md](look-craft.md).

## Sketch of a new block

Manifest `team/score-badge/block.yaml`:

```yaml
version: 1
name: team/score-badge
description: A score badge that springs in on a word and holds.
layer: [front]
duration: { min_s: 0.6, default: 2.5 }
variables:
  - { id: label, type: string, default: 'Score', description: Text inside the badge. }
  - { id: accent, type: color, default: '#ff5a36', description: Badge border colour. }
safe_zone: true
composition: index.html
```

Composition script excerpt (same declarations as the manifest, native variable reads, guarded runtime helper):

```html
<div
  id="root"
  data-composition-id="team-score-badge"
  data-start="0"
  data-duration="2.5"
  data-width="1080"
  data-height="1920"
  data-composition-variables='[{"id":"label","type":"string","label":"Text inside the badge.","default":"Score"},{"id":"accent","type":"color","label":"Badge border colour.","default":"#ff5a36"}]'
>
  <div
    id="team-score-badge-card"
    class="clip"
    data-start="0"
    data-duration="2.5"
    data-track-index="1"
    data-var-text="label"
    style="border: 4px solid var(--accent)"
  >
    Score
  </div>
</div>
<script>
  // The block draws only from time and its native variables; window.__CUTWRIGHT_RUNTIME__
  // is optional because standalone previews stage the block without the layer runtime.
  const DURATION_SECONDS = 2.5;
  const card = document.getElementById('team-score-badge-card');
  const runtime = window.__CUTWRIGHT_RUNTIME__;
  window.__timelines = window.__timelines || {};
  function enterProgress(frame) {
    if (runtime) {
      return runtime.spring({
        frame,
        fps: 30,
        preset: 'smooth',
        durationInFrames: 9,
        from: 0,
        to: 1,
      });
    }
    const clamped = Math.min(1, Math.max(0, frame / 9));
    return 1 - Math.pow(1 - clamped, 3);
  }
  function drawAtSeconds(timeSeconds) {
    const frame = Math.floor(timeSeconds * 30);
    const progress = enterProgress(frame);
    if (!card) return;
    card.style.opacity = String(progress);
    card.style.transform = 'scale(' + String(0.96 + 0.04 * progress) + ')';
  }
  window.__timelines['team-score-badge'] = {
    duration: () => DURATION_SECONDS,
    seek: (timeSeconds) => drawAtSeconds(timeSeconds),
  };
  drawAtSeconds(0);
</script>
```

The sketch is a starting shape, not a full passing block: add your own layout, font declarations inside the block, bounds and text fitting, then run the checks below.

## Checks for a block

- `cutwright blocks lint --json` lints every discovered block (built-in and workspace): manifest schema, name and folder agreement, composition inside the block, variable use in both directions, composition declarations matching manifest types and defaults, `<audio>` sounds agreement, the removed `vars` path, deterministic APIs (`CR-E6102`) and `hyperframes lint` clean. Any HyperFrames severity fails the block. Manifest, variable, composition and HyperFrames lint findings use `CR-E1104`; missing paths use `CR-E8002`; process failures use `CR-E2001`, `CR-E2002` and `CR-E9101`. Read `docs/findings/<code>.md` for the fix.
- `cutwright blocks check <name> --json` stages the block with its default sample variables and runs `hyperframes check`; each finding maps to a Cutwright finding with a `Fix:` line, covering runtime, layout, contrast and motion audits.
- `cutwright blocks dev <name> --snapshot` captures snapshot stills of the block, `--keyframes` lists its motion keyframes, and no switch starts a preview session. The output prints the staging folder and how to stop a preview; use the exact printed command and process ID for cleanup.
- After adding a cue for the new block, run `cutwright lint <edit> --json`, `cutwright check <edit> --json` and `cutwright stills <edit> --at <frame|time> --json`, then inspect the rendered stills at 360 px wide and on 2x crops.

## Built-in and server rules

- A new generic block in the Cutwright repo needs its tests and a golden still; updating a golden still needs a commit saying why. On a server, engine blocks change only through Cutwright's normal development flow with review and a regression test (constitution C14). Never edit a production server's code, preset, playbook or skill directly.
- A workspace block pack may hold format-specific blocks for a local workspace, but creator taste still belongs in the format playbook and preset, and a built-in block must stay generic (C17).
- A new device or visual idea is shown as a few stills or a 10 s test and waits for the owner's yes before it enters a final (2026-11-27).

## Done checklist

- The scaffold exists in the workspace pack, passes `blocks lint` and `blocks check`, and appears in `blocks list`.
- Every variable is native-bound and declared once in the manifest and once in the composition with matching type and default; no `window.__CUTWRIGHT__.vars` read exists.
- The composition is a pure function of frame/time and variables, with no wall clock, unseeded random, network or timers; runtime helpers are guarded for standalone preview.
- A cue using the block resolves, lints and renders with each variable set; stills pass the look checklist.
