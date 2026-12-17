# Authoring and registry workflow

Back to [the blocks skill](../SKILL.md).

Use this page for the commands around a block: searching the registry, adding a block or component, scaffolding a new block, checking it, and fixing its findings. Read [hyperframes-contract.md](hyperframes-contract.md) before writing markup or variables.

## Where blocks come from

| Source      | Location                                                                                                 | How it appears                                                                                            |
| ----------- | -------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| `builtin`   | Cutwright checkout `blocks/` (for example `starter/`, `series/`, `captions/`, `covers/`, `transitions/`) | Available to a preset whose `graphics.blocks` filter admits it.                                           |
| `workspace` | The workspace `paths.blocks` folder from `cutwright.workspace.yaml`                                      | Blocks authored in this workspace; `cutwright blocks new <group>/<name>` scaffolds there.                 |
| `registry`  | `<paths.blocks>/registry/<name>/`                                                                        | Installed by `cutwright blocks add <registry-name>`, which writes a generated `block.yaml` to complete.   |
| extension   | A package implementing the `blocks` extension point (`BlockPack { name, root }`)                         | A pack folder registered in the instance config; its contract is block lint and a golden still per block. |

Keep a block folder self-contained: manifest, composition, scripts, fonts and assets stay inside it. The manifest `name` equals `<group>/<name>` from the folder path. A workspace block claim shadows a built-in block of the same name silently; two claims of one name on the same side fail with `CR-E1104` duplicate block name. Registry installs stay under `blocks/registry/`; never copy them into another group.

The resolved preset `graphics.blocks` list decides which discovered blocks a run may mount: omitted or `*` admits every block, `series/*` is a group glob, `series/chip` is an exact name, and an empty list admits none. The filter applies to compose and `cutwright check`, so both admit the same blocks. A cue naming a filtered-out or broken block fails as unknown (`CR-E6110`); confirm the filter with `cutwright preset explain <creator>/<kind> --key graphics`.

## Search and add from the registry

1. Run `cutwright blocks search "<query>"`. It wraps the pinned `hyperframes catalog` command through Cutwright with telemetry off. The default words tier answers offline from the cached catalog manifest; `--on-device` runs the meaning search only when the user opts in, because the first run downloads a model once.
2. Pick one item by name, type (`block` or `component`), title, description and tags. One add installs one item; a tag install of several items is refused.
3. Run `cutwright blocks add <registry-name>` from a workspace (or pass `--workspace <dir>`). The command creates `blocks/registry/<name>/`, runs the pinned `hyperframes add` into that folder, finds the installed composition and writes a generated `block.yaml` with description, layers, duration and variables. It reports the item's `kind` so you never guess from the folder shape.
4. Complete the generated manifest: real description, layers the composition supports, a duration rule, stable typed variables with descriptions and defaults, and `safe_zone` when it respects the export safe zone. For a component, confirm it lives under `compositions/components/` and use it as a caption style or cue `effects` component. A non-component block passed as an effect is refused (`CR-E1104`), and component variables follow cue variable rules.
5. Run `cutwright blocks lint --json` and `cutwright blocks check <name> --json`. The new block or component then appears in `blocks list` with source `registry` (or under its component path for a component).

## Scaffold a new block

Run `cutwright blocks new <group>/<name>` from a workspace (or with `--workspace <dir>`). The workspace file supplies `paths.blocks`, and the command writes `<paths.blocks>/<group>/<name>/block.yaml` and `index.html`.

- Use lowercase words joined by dashes with an optional group, such as `series/score-badge` or `starter/quote-card`. The folder path must equal the manifest `name`.
- The reserved `registry` group is refused here; `cutwright blocks add <registry-name>` owns registry installs. An existing folder is refused, and the scaffold is published atomically.
- The scaffold passes `blocks lint` unchanged: a `front` layer, a 2 s default duration with a 0.6 s minimum, `safe_zone: true`, one string variable `title` and a composition that binds it. Replace these with the real block.
- Run `cutwright blocks list` to confirm the new block appears with source `workspace`, layers and variables.

`block.yaml` required fields are `version: 1`, `name`, `description`, `layer` (one or more of `back`, `front`, `wall`, `full`), `duration` (`{ min_s, default }`; `default` is seconds or `until_segment_end`), `variables` and `composition` (the file name inside the block folder, which must resolve inside it with no symlink escape or `..` path). Optional fields are `safe_zone` (`true` or a safe-zone name) and `sounds` (`[{ id, gain_db? }]`). The live schema is `cutwright schema block`.

## Check, preview and fix

- `cutwright blocks lint --json` checks every discovered block: manifest schema, name and folder agreement, composition inside the block, variable use in both directions, composition declarations matching manifest types and defaults, `<audio>` sounds agreement, the removed `vars` path, deterministic APIs (`CR-E6102`) and `hyperframes lint` clean. Any HyperFrames lint severity fails the block. Manifest, variable, composition and HyperFrames lint findings use `CR-E1104`; missing paths use `CR-E8002`; process failures use `CR-E2001`, `CR-E2002` and `CR-E9101`.
- `cutwright blocks check <name> --json` stages the block with its default sample variables and runs `hyperframes check`: lint, runtime, layout, motion and WCAG contrast audits. Each finding maps to a Cutwright finding with its `Fix:` line; unmarked intentional overflow or overlap fails (`CR-E1104`). Without a name every discovered block is checked.
- `cutwright blocks dev <name> --snapshot` captures snapshot stills of the block staged with sample variables; `--keyframes` lists its motion keyframes and removes its staging folder; no switch starts a preview session, prints the preview URL and the exact stop command. Use the printed command and staging folder for cleanup; never start a second preview for the same block.
- `cutwright blocks check <missing> --json` and `blocks dev <missing>` return `CR-E1104` with a name suggestion when one is close; `blocks dev` refuses `--snapshot` with `--keyframes` together.
- Fix the manifest, composition or cue at the cause. Never patch a generated layer page, suppress a check or loosen a rule. Read `docs/findings/<code>.md` or `cutwright-debug` for a code.

## Official HyperFrames skills

`cutwright skills install --with-hyperframes --agent <agent> [--scope user|project]` installs the Cutwright pack plus the official HyperFrames skills from the pinned HyperFrames package (0.10.42), so block authors get HyperFrames' own depth beside this skill. Use them for general HyperFrames technique, then follow this skill, the manifest and the parity map where they differ.

These parts of the official skills do not apply in Cutwright:

- Telemetry, feedback, events, usage reporting and machine-local memory: Cutwright forces telemetry and feedback off in every child call and checks it in `doctor` and the parity suite (constitution C15).
- Share, publish, cloud, lambda, cloudrun, auth and billing: Cutwright keeps renders local and never sends footage, credentials or account data to a third-party service (C15).
- `auto`, `reverse`, `init`, `templates`, `present`, `preview` sessions and global `npx hyperframes` installs: use `blocks new`, `blocks search`, `blocks add`, `blocks dev` and Cutwright's own render path at the pinned version. Style templates are used only with the user's own HyperFrames Pro account, never by default.
- HyperFrames desktop app commands (`open`, `catch-up`, `timeline`, `history`): for block authors Cutwright uses its workspace, its own edit timeline and versions.

## Server and repository rules

- A new generic block in the Cutwright repo needs its tests and a golden still; updating a golden still needs a commit saying why. On a server, engine blocks change only through Cutwright's normal development flow with review and a regression test (constitution C14). Never edit a production server's code, preset, playbook or skill directly.
- A workspace block pack may hold format-specific blocks for a local workspace, but creator taste still belongs in the format playbook and preset, and a built-in block must stay generic (C17).
- A new device or visual idea is shown as a few stills or a 10 s test and waits for the owner's yes before it enters a final (2026-11-27). On a server, change format knowledge only through a proposal with evidence and the owner's yes; an agent never approves a station or proposal.
- Fonts are OFL or another C6-allowed licence and local; media comes from the media store by hash or workspace assets with a source record. Never commit footage, renders, model weights, caches or any file over 5 MB; never copy or vendor Remotion code or add a banned licence.

## Done checklist for a block

- The block folder, manifest and composition agree; every variable is native-bound and declared once in each with matching type and default; no `window.__CUTWRIGHT__.vars` read exists.
- The composition is a pure function of frame or timeline time and variables, with no wall clock, unseeded randomness, network or timers; runtime helpers are guarded for standalone preview.
- Manifest keys, layers, duration, `safe_zone`, `sounds` and media or font licences hold; a component lives under `compositions/components/`; a registry item stays under `blocks/registry/`.
- `blocks lint` and `blocks check <name>` pass with no error findings; `blocks dev --snapshot` stills show the intended bounds and look.
- A cue using the block resolves, lints, checks and renders with each variable set; stills pass the phone-width and 2x crop look checks.
