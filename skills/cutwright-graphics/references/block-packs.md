# Block packs and choosing blocks

Back to [the graphics skill](../SKILL.md).

A block pack is a folder of blocks with one `<group>/<name>/block.yaml` manifest and composition per block (architecture section 3.4). Cutwright loads the built-in pack, the workspace pack and registry installs, and an extension can register its own pack. The preset `graphics.blocks` filter decides which blocks a format may use.

## Where blocks come from

| Source      | Location                                                                                                 | How it appears                                                                                            |
| ----------- | -------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| `builtin`   | Cutwright checkout `blocks/` (for example `starter/`, `series/`, `captions/`, `covers/`, `transitions/`) | Always available to a preset whose `graphics.blocks` filter admits it.                                    |
| `workspace` | The workspace `paths.blocks` folder from `cutwright.workspace.yaml`                                      | Blocks authored in this workspace; `cutwright blocks new <group>/<name>` scaffolds there.                 |
| `registry`  | `<paths.blocks>/registry/<name>/`                                                                        | Installed by `cutwright blocks add <registry-name>`, which writes a generated `block.yaml` to complete.   |
| extension   | A package implementing the `blocks` extension point (`BlockPack { name, root }`)                         | A pack folder registered in the instance config; its contract is block lint and a golden still per block. |

Rules of the pack:

- A block folder is self-contained: manifest, composition, scripts, fonts and assets stay inside its folder. Its manifest `name` must match `<group>/<name>` from the folder path.
- A workspace block claim shadows a built-in block of the same name silently. Two claims of one name on the same side fail with `CR-E1104` duplicate block name. Keep names unique.
- `blocks list` reports each block's `name`, `description`, `layers`, `variables`, `source`, `directory`, `manifestFile` and `composition` (the human line prints name, description, layers, variables and source). It does not report duration; read `duration.min_s` and `duration.default` from the block's `block.yaml`. Broken manifests show as findings and stay out of the summary; `blocks lint` names the fix.
- Registry installs stay under `blocks/registry/`. Never copy a registry item into another group: the registry group records where the block came from. The reserved `registry` group cannot be scaffolded with `blocks new`; use `blocks add`.
- `cutwright blocks add <registry-name>` installs one registry block or component at a time; a tag install of several items is refused. It creates the folder, finds the installed composition, and writes a `block.yaml` with description, layers, duration and variables to complete. Components install under `compositions/components/` and can serve as caption styles or cue `effects`; see `cutwright-blocks`.
- Generic built-in packs carry no creator name, company, private path or creator taste (constitution C17). A creator's own pack belongs in the workspace or an instance extension, and its taste still lives in the format playbook and preset.

## The preset filter

The resolved preset `graphics.blocks` list decides which discovered blocks a run may mount:

- Omitted: every block is admitted.
- `*`: every block is admitted.
- `series/*`: a group glob; the trailing `/*` admits blocks whose name starts with `series/`.
- `series/chip`: an exact block name admits only that block.
- Empty list: no block is admitted.

The filter applies to the compose node and to `cutwright check`, so both admit the same blocks. A block with manifest findings is skipped until `blocks lint` is clean. A cue that names a filtered-out or broken block fails as an unknown block (`CR-E6110`); check the preset first with `cutwright preset explain <creator>/<kind> --key graphics`.

`graphics.palette` holds named colour tokens for the format. The generated layer page carries it in `data.js` and installs it as `window.__CUTWRIGHT__.palette`; a block reads the tokens it needs. `graphics.safe_zone` names the safe zone the format respects (for example `reel`), and `cutwright check` resolves safe zones from the edit's `export` list or the preset when the list is absent.

## Choosing a block

1. Run `cutwright blocks list --json` (or read the manifest files from the workspace and built-in folders). Read the description, layers, variables and source from the list; read `duration.min_s` and `duration.default` from the block's `block.yaml`, because `blocks list --json` does not report duration.
2. Pick by the job, not the name:
   - Lower thirds and name plates: `starter/lt-accent-rule`, `starter/lt-clean-bar`, `starter/lt-dark-card`, `starter/lt-kicker-name`.
   - Numbers, stats and comparisons: `starter/stat-counter`, `starter/trend-card`, `series/counter`, `series/bar-compare`, `series/spark`.
   - Charts, polls and progress: `starter/bar-chart`, `starter/donut-chart`, `starter/poll-card`, `starter/progress-bar`, `starter/compare-card`, `starter/steps-row`.
   - Cards and callouts: `starter/callout-card`, `starter/question-card`, `starter/quote-card`, `starter/checklist-card`, `starter/comment-bubble`, `starter/subscribe-cta`, `starter/chapter-title`, `starter/logo-reveal`, `starter/lt-*`.
   - Scene props and diagram pieces: `series/panel`, `series/chip`, `series/flow`, `series/stream`, `series/gear`, `series/server`, `series/browser`, `series/db`, `series/check`, `series/cross`, `series/magnifier`, `series/page-glyph`, `series/user`.
   - Full-frame moments: `starter/chapter-title`, `starter/logo-reveal`, `series/paper-sheet`, `covers/title`. These use the `full` layer and drop the person; choose them only when the format playbook allows a full-frame moment.
   - Captions: caption styles (`captions/band`, `captions/bold-stack`, `captions/highlight`, `captions/karaoke-box`, `captions/minimal`, `captions/pop`, `captions/story`) belong to the captions engine and preset `captions.style`, not to a hand-written cue; use `cutwright-captions`.
   - Transitions: `transitions/cut`, `transitions/fade`, `transitions/slide`, `transitions/wipe`, `transitions/blur`, `transitions/zoom`, `transitions/shader-wipe` belong to segment joins and the edit flow, not ordinary cue blocks. `transitions/cut` is the default; the flash rule (`CR-W6201`) applies.
   - The `series/3d-*` blocks are deferred 3D prop blocks. Do not choose them by default: flat 2D is the generic look, and a format playbook that allows a real modelled prop must approve the prop with a still or 10 s test first (2026-12-08, 2026-11-27).
3. Check the constraints before writing a cue:
   - `layer` includes the layer the edit uses. A `front`-only card cannot sit on `back`.
   - `duration.min_s` and `duration.default` fit the moment; `until_segment_end` needs a segment or word anchor.
   - Every variable the moment needs is present in the manifest, and its type, enum values and default fit the value you will pass.
   - `safe_zone` is true or names the zone when the block must respect it.
   - The block's source is right: workspace override, built-in or registry.
4. Search the HyperFrames registry catalog with `cutwright blocks search "<query>"` when an existing block might exist; it answers offline from the cached words tier by default and uses `--on-device` only when the user opts in. If a registry item fits, install it with `cutwright blocks add <registry-name>`, complete its generated manifest (description, layers, duration, variables), then run `cutwright blocks lint` and `cutwright blocks check <name>`.
5. If no block fits, author one with `blocks new` following [making-blocks.md](making-blocks.md). Do not put one-off code in a reel folder (constitution C1).

## Palette and theme

- Put every colour token in the preset `graphics.palette` (for example `ink`, `paper`, `accent`, `bad`, `safe`). A format with no brand colours still names one palette and marks it as a guess in the hand-off (2026-11-27).
- Blocks take colour from palette tokens (via `window.__CUTWRIGHT__.palette`) or from `color` cue variables filled with palette values. Avoid hard-coded leftover hex values in a cue when a preset token exists.
- A client or creator look follows the subject and trade, not a generic dark interface; the format playbook and preset own that choice (2026-11-27).

## Pack checklist

- Every block in the pack has a valid manifest whose `name` matches its folder path, a composition inside its folder, declared variables matching the composition, and clean `blocks lint` and `blocks check`.
- Fonts are OFL or another allowed licence, live inside the block or workspace and render without network; media comes from the media store by hash; no footage, renders, caches or file over 5 MB enter git.
- No registry install was copied out of `blocks/registry/`; no creator name, company or private path is in a generic built-in block.
- A new device has a golden still (built-in) or a sample still and the owner's approval where the format asks.
