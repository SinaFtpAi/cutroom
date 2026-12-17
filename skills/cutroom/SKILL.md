---
name: cutroom
description: Use for any Cutroom work: learn the core terms, choose the right command, and route to the skill for editing a reel or story, presets, captions, graphics, blocks, sound, grading, review, debugging, or server work.
cutroom-version: '>=0.1.0'
---

# Cutroom

Cutroom turns a small YAML edit spec and a creator preset into a frame-exact reel, story or long video, with no code per edit. It runs locally from the `cutroom` CLI, through MCP, or on a server with the factory app.

Use this skill first. It holds the shared vocabulary and the route to the skill that owns your job.

## Core terms

Use these words exactly; commands, findings and skills share one glossary.

- **workspace**: folder with `cutroom.workspace.yaml`; holds presets, formats, edits and blocks. A server instance keeps the same data in its database.
- **edit**: one reel, story or long video, in a folder with `edit.yaml`.
- **segment**: one source-time span cut from a source, with an id such as `L01`.
- **shot**: one camera layout and zoom span inside a segment.
- **line**: one numbered script line that takes are matched against.
- **take**: one recorded attempt at a script line; the picks gate chooses the take used.
- **preset**: layered YAML values merged base preset, then creator preset, then edit overrides.
- **format**: one creator and kind; numbers live in its preset, words and taste in its playbook, rubric and golden set.
- **station**: one server factory step: `script`, `takes`, `rough-cut`, `look`, `captions`, `graphics-sound`, `final`.
- **node**: one step in the compiled plan graph, with typed inputs and outputs cached by content hash.
- **cue**: one graphics placement anchored to a word, segment, frame or marker on a layer.
- **block**: HyperFrames composition with a manifest and typed variables, used by cues.
- **layer**: `back` behind the person, `front` over everything, `wall` in the room, `full` as a full-frame sheet.
- **finding**: every problem Cutroom reports, with a registered code, severity, message, hint, location and fix page.

## Steps

1. Route the job before changing anything.
   - Read the routing table below and open the skill that owns the job.
   - Read that skill's "What to read" material before acting.
   - Done when you have named the owning skill and its required references.

2. Check the machine once per session before heavy work.
   - Run `cutroom doctor --json` and fix error findings before a run.
   - Project-local fixes can use `cutroom doctor --fix`; system installs print a command for a person to run.
   - Done when `cutroom doctor` exits 0, or every remaining error is outside your job and noted in your report.

3. Read the live truth of the files you will change.
   - Read `cutroom.workspace.yaml`, the edit's `edit.yaml`, its preset and its format playbook.
   - Run `cutroom schema <kind>` for each file kind you edit; the live schema commands are below.
   - Run `cutroom preset explain <creator>/<kind> --key <keyPath>` to see the effective value and the layer that set it.
   - Done when every value you plan to write matches the schema and its preset origin is known.

4. Lint before every run.
   - Run `cutroom lint <path> --json`; findings are sorted by file and line and every hint names the fix.
   - Fix all errors before starting heavy work. `--json` returns one `Envelope`; `--debug` adds a stack trace.
   - Done when lint exits 0 with no error findings.

5. Plan the smallest step, then run and check it.
   - Keep every edit as data and a per-line edit list, never reel-local renderer or engine code; reusable blocks (including `starter/map-route`) run through HyperFrames.
   - Run `cutroom plan <path> --explain --json` to see nodes, targets, cache hits and misses before work.
   - Run `cutroom run <path>` to resume cached nodes; use `--until <node>`, `--from <node>`, `--force <node>` or `--jobs N` when the plan allows a smaller step.
   - Use `cutroom picks --open` for the mandatory human picks gate (agent `pick: true` suggestions are never promoted into choices), `cutroom stills <path>` for local stills, and `cutroom qa <path>` for export, cue, voice-chain and sound-quality QA (`CR-E7008` to `CR-E7012`). `cutroom check` refuses incomplete edit-list lines, reel-local `render.mjs` renderers and unsigned finals (`CR-E7701` to `CR-E7709`), reports matte, label, size, safe-zone fill, lip/head gap, matte-scale, background, zoom, first-frame, static-hold, jerk, unspoken-number, cue-before-cut, highlight and layer-follows-picture faults (`CR-E7710` to `CR-E7727`), diffs stills against the rendered final (`CR-E7728`) and turns still-capture browser crashes into a hard stop (`CR-E7729`). Submit typed GPU jobs with `cutroom gpu submit <kind> --input <name>=<path>`, check them with `cutroom gpu status`, and run pending jobs on the host with `cutroom gpu drain`.
   - Route review-page and review-notes work on the server app's final/review station to `cutroom-review`.
   - Done when only the intended nodes ran and `check` and `qa` report no error findings.

6. Handle a failure with the finding, not guesswork.
   - Read the finding code, message, hint and location; open `cutroom-debug` when the fix is unclear.
   - Never hide a finding by weakening a test, lint rule or preset guard; fix the data or the cause.
   - Done when the failing command exits 0, or the cause is recorded with `cutroom report <kind> "<text>" --edit <path>`.

7. On a server, change data only through the action registry.
   - Use `cutroom-actions` for projects, edits, formats, notes, versions and proposals.
   - A person approves a station, requests changes and decides a proposal; an agent never does.
   - Done when the action result names the changed rows or versions and the role and confirmation rules were followed.

## Live schema commands

Each command prints the JSON Schema for one user file kind and changes no files.

```bash
cutroom schema edit
cutroom schema preset
cutroom schema workspace
cutroom schema block
cutroom schema cues
```

## Routing table

| You want to ...                                                       | Read                                                     |
| --------------------------------------------------------------------- | -------------------------------------------------------- |
| Edit a reel from footage to final                                     | `cutroom-edit-reel`                                      |
| Edit a story from footage to final                                    | `cutroom-edit-story`                                     |
| Edit a long 16:9 YouTube video with chapters and a thumbnail          | `cutroom-edit-youtube`                                   |
| Cut short vertical clips from a long edit                             | `cutroom-clips`                                          |
| Write or fix `edit.yaml`                                              | `cutroom-spec`                                           |
| Work on presets, formats, playbooks, rubrics or golden sets           | `cutroom-presets`                                        |
| Write captions or any on-screen text, including Persian and RTL       | `cutroom-captions`                                       |
| Choose and place blocks, cues, effects or motion                      | `cutroom-graphics`                                       |
| Build or adapt a block and use HyperFrames inside Cutroom             | `cutroom-blocks`                                         |
| Source music or SFX, mix and set loudness                             | `cutroom-sound`                                          |
| Grade log, HLG or Rec.709 footage and finish a look                   | `cutroom-grade`                                          |
| Study a reference or find B-roll with rights                          | `cutroom-reference`                                      |
| Run QA, capture stills, open review and act on notes                  | `cutroom-review`                                         |
| Diagnose a failed command or a finding code                           | `cutroom-debug`                                          |
| Change server data through the action registry                        | `cutroom-actions`                                        |
| Work with a server as an operator's assistant over MCP                | `cutroom-factory`                                        |
| Draft or revise one station on a server                               | `cutroom-station-script` (or the matching station skill) |
| Score a draft against a format's rubric                               | `cutroom-judge`                                          |
| Group new engine issues and draft fix tasks                           | `cutroom-triage`                                         |
| Turn feedback events into format proposals                            | `cutroom-learn`                                          |
| Install, upgrade, back up or size a server                            | `cutroom-self-host`                                      |
| Write a storage, auth, agent, importer, theme or block-pack extension | `cutroom-extensions`                                     |
| Change Cutroom itself, a node, block or check                         | `cutroom-develop`                                        |

## Next

- Read `../cutroom-edit-reel/SKILL.md` to edit a reel, or `../cutroom-edit-story/SKILL.md` to edit a story.
- Read `../cutroom-debug/SKILL.md` when any command fails.

## Related

- `../cutroom-spec/SKILL.md` for `edit.yaml` and `../cutroom-presets/SKILL.md` for presets and formats.
- `../cutroom-actions/SKILL.md` for server changes and `../cutroom-develop/SKILL.md` for changing Cutroom code.
