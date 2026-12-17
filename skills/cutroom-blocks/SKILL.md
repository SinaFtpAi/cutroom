---
name: cutroom-blocks
description: Use when building, adapting, installing or checking a HyperFrames block inside Cutroom: the HyperFrames contract, native variables, every runtime, media and sounds, fonts, motion blur, alpha formats, blocks search and add, blocks check and dev, the parity suite guarantees, and the full capability map with what is off and why.
cutroom-version: '>=0.1.0'
---

# Cutroom blocks

Use this skill when a job needs a new or adapted block, or when an editing task depends on how HyperFrames behaves inside Cutroom. Come back to the `cutroom` skill for core terms and the rest of the pack when block work is done or moves to another area.

Cutroom pins HyperFrames and builds every block as a plain HyperFrames composition with a manifest. This skill states the contract as it applies inside Cutroom, how to find and check blocks, and where every capability lives. The format playbook owns creator taste; this skill holds the generic contract and guards.

## What to read

| Read                                                                                         | Use it for                                                                                                                              |
| -------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| [references/hyperframes-contract.md](references/hyperframes-contract.md)                     | Native variables, runtimes, media and sounds, fonts, motion blur, alpha formats, layout markers, determinism and parity guarantees.     |
| [references/authoring-and-registry.md](references/authoring-and-registry.md)                 | `blocks search`, `add`, `new`, `lint`, `check` and `dev`; the manifest, components, official HyperFrames skills and finding fixes.      |
| [references/generated/hyperframes-features.md](references/generated/hyperframes-features.md) | Every capability and command of the pinned HyperFrames with its flags, grouped Through Cutroom, In blocks and Off with why it is off.   |
| [references/capabilities.md](references/capabilities.md)                                     | Which capability answers a job such as measure, diff, audio, compare, snapshot or keyframes, and what to use instead of an off command. |
| `cutroom schema block`, `cutroom schema cues`                                                | The live JSON Schema for a block manifest and for cues.                                                                                 |
| `../cutroom-graphics/SKILL.md`                                                               | Choosing and placing a block, cue craft and look craft when authoring only needs to fit an edit.                                        |
| `../cutroom-develop/SKILL.md` and `docs/findings/<code>.md`                                  | Changing the engine or fixing a finding code.                                                                                           |

## Live commands

These commands read schemas and the block catalogue and change no files.

```bash
cutroom schema block
cutroom blocks list
```

## Steps

1. Read the contract and the live block truth.
   - Read [references/hyperframes-contract.md](references/hyperframes-contract.md) before writing composition markup or a manifest. Read `cutroom schema block` and `cutroom schema cues` for the exact shape of what you write.
   - Run `cutroom blocks list --json` to see every block with its layers, variables, source and folder. Read `duration.min_s` and `duration.default` from each candidate's `block.yaml`; the list does not include duration.
   - Done when you can name the block's source, folder, layers, duration rule, every variable and the HyperFrames features it uses.

2. Search the registry before authoring a block.
   - Run `cutroom blocks search "<query>"`. It wraps the pinned HyperFrames catalog and answers offline from the cached words tier by default; pass `--on-device` only when the user opts in to the one-time model download.
   - Install one registry block or component with `cutroom blocks add <registry-name>`. It writes `blocks/registry/<name>/` and a generated `block.yaml` to complete; a tag install of several items is refused. Keep registry installs under the reserved `registry` group and never copy them elsewhere.
   - Components install under `compositions/components/` and serve as caption styles or cue `effects`. Complete the generated manifest's description, layers, duration and variables before a cue or check uses it.
   - Done when an existing block fits or the chosen registry item is installed with a complete manifest and appears in `blocks list`.

3. Scaffold only a new reusable capability.
   - A routine edit is data only: no code in a reel folder (constitution C1). When no built-in, workspace or registry block fits, run `cutroom blocks new <group>/<name>` from a workspace (or with `--workspace <dir>`). The reserved `registry` group is refused there.
   - Write `block.yaml` (name matching `<group>/<name>`, description, layers, duration, typed variables, optional `safe_zone`, optional `sounds`, `composition`) and the composition file inside the same folder. Every variable type is `string`, `number`, `boolean`, `enum`, `color` or `media`; an enum needs `values` and a default inside it. A variable with no default is required in every cue.
   - Bind variables only through HyperFrames native variables (`data-var-*`, `data-variable-values`, `var(--id)`, or `window.__hyperframes.getVariables()`). Never read `window.__CUTROOM__.vars`; `window.__CUTROOM__` carries timing data only (`frame`, `fps`, `width`, `height`, `words`, `segments`, `camera`, `palette`, `markers`).
   - Done when the scaffold or adapted block has matching manifest and composition declarations, no undeclared variable use, and no `window.__CUTROOM__.vars` read.

4. Check the block until it is clean.
   - Run `cutroom blocks lint --json`: manifest and folder name agreement, composition inside the block, variable use in both directions, declaration type and default agreement, `<audio>` sounds agreement, deterministic APIs, and `hyperframes lint`. Run `cutroom blocks check <name> --json`: it stages the block with sample variables and runs `hyperframes check`, mapping runtime, layout, contrast and motion findings with their `Fix:` line.
   - Run `cutroom blocks dev <name> --snapshot` for stills or `--keyframes` for a motion keyframe listing. With no switch it starts a preview and prints the staging folder and stop command; use that exact printed command for cleanup.
   - Fix the manifest, composition or cue; never suppress or loosen a check. Findings: `CR-E6102` nondeterministic API or external call, `CR-E1104` manifest, variable, composition, HyperFrames lint or check problem with its `Fix:` hint, `CR-E8002` missing path, `CR-E2001`, `CR-E2002` and `CR-E9101` for failed or capped child runs.
   - Done when `blocks lint` and `blocks check <name>` exit 0 with no error findings and `blocks dev --snapshot` stills show the intended look and bounds.

5. Use the block in the edit and verify the assembled result.
   - Follow `../cutroom-graphics/SKILL.md` and `../cutroom-graphics/references/cues.md` for cue shape, layers, anchors and duration. Keep the cue's layer inside the manifest layers, every required variable set with a valid type, and same-layer cues non-overlapping. A cue names a filtered-out or broken block and fails as unknown (`CR-E6110`); check `graphics.blocks` with `cutroom preset explain <creator>/<kind> --key graphics`.
   - Run `cutroom lint <edit> --json`, `cutroom check <edit> --json`, then `cutroom stills <edit> --at <time|frame|cut|anchor> --json`. A block with `sounds` places each listed `<audio>` at the cue start frame with its gain in the mix; anchor picture and sound to the same word or frame.
   - Done when lint, check and stills pass for the new cue and each variable renders as set.

6. Know every capability and its home.
   - Read [references/generated/hyperframes-features.md](references/generated/hyperframes-features.md), generated from the pinned CLI and the parity ledger. Never hand-edit it; edit the ledger or update the pin with its ADR, then regenerate. Read [references/capabilities.md](references/capabilities.md) to route a job such as measure, diff, audio or compare before reaching for a raw HyperFrames command.
   - The parity suite (`pnpm test:parity`) proves every row marked `suite` in `docs/parity.md` stays reachable through Cutroom: compositions, native variables, every listed runtime, video and audio media, fonts, layout markers, shader transitions, motion blur, output formats, catalog search, add, media-treatment, lint, check, snapshot, render and telemetry-off. Removing support for any row fails CI.
   - Off capabilities send media, data or account details out (C15) or need a paid account: `auto`, `reverse`, `cloud`, `lambda`, `cloudrun`, `share`, `publish`, `auth`, `billing`, `usage`, `telemetry`, `feedback`, `events` and `memory`. Do not call them or route around Cutroom to use them.
   - Done when the job uses a capability listed as Through Cutroom or In blocks, or you name the missing home as an issue.

7. Use the official HyperFrames skills only for depth.
   - `cutroom skills install --with-hyperframes` adds the pinned official HyperFrames skills next to this pack for block authors. Read them for general HyperFrames techniques, then follow this skill and the parity map where they differ.
   - Their telemetry, share/publish, cloud/lambda/cloudrun, auth/billing/usage, auto/reverse and machine-memory steps do not apply in Cutroom: Cutroom forces telemetry off and keeps every render local and deterministic (C15, C3). Run HyperFrames only through Cutroom commands, or for a capability Cutroom has no command for, through the pinned CLI from the checkout root: `pnpm --filter @cutroom/render exec hyperframes <command> ...`. Never call a global or unpinned CLI.
   - Done when any technique taken from the official skills is re-checked through `blocks lint`, `blocks check` and the Cutroom render path.

## Reference

- **Block folder.** One folder holds `block.yaml` and its composition; the manifest `name` equals the folder path `<group>/<name>`. Built-in blocks live in the checkout `blocks/`, workspace blocks in `paths.blocks`, registry installs in `paths.blocks/registry/`, and extension packs register through the `blocks` extension point.
- **Layers.** `back` renders behind the person, `front` over everything, `wall` in the room layer and `full` drops the person for a full-frame moment. A cue layer must be in the manifest `layer` list.
- **Media and fonts.** A `media` variable takes a media-store hash, never a file path; the generator stages it. Block audio is declared in `sounds` and placed in the mix. Fonts are localised into the workspace before render with no network at render time, and font licences must be OFL or another allowed licence (C6). Keep every block asset inside its folder or workspace assets.
- **Determinism.** No wall clock, unseeded randomness, network, `setTimeout` or `setInterval`; everything visible is a pure function of frame or timeline time and variables (C3). `blocks lint` refuses nondeterministic and external calls with `CR-E6102`.
- **Cues and findings.** Cue keys live in `cutroom schema cues`; block manifest keys in `cutroom schema block`. Finding codes used by block and cue work: `CR-E6101` variable mismatch, `CR-E6102` nondeterministic code, `CR-E6105` unresolvable anchor, `CR-E6106` duration rule, `CR-E6107` same-layer overlap, `CR-E6108` safe-area crop, `CR-E6109` word timing, `CR-E6110` unknown block, `CR-E6111` disallowed layer, `CR-E7501` to `CR-E7506` page audits.

## Never

- Read `window.__CUTROOM__.vars`, add a global or wall-clock value, use unseeded randomness, network calls, timers or remote fonts and media inside a block.
- Call telemetry, publish, share, cloud, lambda, cloudrun, auth, billing, usage, feedback or events, or run a global or unpinned HyperFrames CLI.
- Copy registry installs outside `blocks/registry/`, edit generated layer pages, loosen a lint or check, or suppress a finding.
- Write one-off renderer code in a reel folder; a new capability lands as a block with tests.
- Copy or vendor Remotion code or depend on a banned licence; add an unnamed dependency.
- Put creator taste in a generic block or skill; keep it in the format playbook and preset.
- Print a secret value; refer to secrets by name and location only.

## Next

- Read `../cutroom-graphics/SKILL.md` to choose, place and style a block in an edit.
- Read `../cutroom-edit-reel/SKILL.md` or `../cutroom-edit-story/SKILL.md` to fit block work into the edit flow.
- Read `../cutroom-develop/SKILL.md` when a built-in block, runtime helper or parity row needs an engine change.

## Related

- `../cutroom/SKILL.md` for core terms and the command map.
- `../cutroom-spec/SKILL.md` for cue and asset keys, `../cutroom-sound/SKILL.md` for block sounds and mix, `../cutroom-captions/SKILL.md` for caption components and on-screen text.
- `../cutroom-review/SKILL.md` for judging rendered stills; `../cutroom-debug/SKILL.md` for finding fixes; `../cutroom-factory/SKILL.md` for block work on a server.
