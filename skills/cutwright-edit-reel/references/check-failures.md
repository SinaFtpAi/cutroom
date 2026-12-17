# Where to look when a check fails

Back to [the reel edit workflow](../SKILL.md).

A finding carries a code, severity, message, hint, location (file, line, column, key path, frame, node or selector) and a fix page. Read the code first, then the location, then the hint. Fix the data or the cause at the reported place; never weaken a test, lint rule, guard or preset to hide a finding.

## Check order

1. `cutwright lint <path> --json` before any heavy work. It is static and fast: schema, references, safe zones, Persian text and cross-file checks. Findings are sorted by file and line; fix all errors, then rerun.
2. `cutwright plan <path> --explain --json` before a run. It shows the nodes, graph edges, cache misses and reasons; use it to choose the smallest `--until`, `--from`, `--force` or `--target` step.
3. `cutwright check <path> --json` after a draft render. It lints and runs one browser session of runtime audits (layout overflow, safe zones, contrast, Persian run order, caption overlap, black or frozen frames, loudness pre-check). Add `--snapshots` to keep the audit stills for inspection.
4. `cutwright qa <path> --json` on the rendered final. It runs export QA: container, streams, frame count, colour tags, head and tail, audio and loudness (`CR-E7001` to `CR-E7005`). Cue QA (`CR-E6107` to `CR-E6109`) and credits (`CR-E7006`, `CR-E7007`) are separate checks/nodes; fix their findings at the reported source and rerun the affected node.
5. When a node fails during `cutwright run`: read the finding's node and location, fix its input or preset key, and run `cutwright run <path>` again. Cached nodes are reused; failed or changed nodes rerun. Do not delete the cache to hide a failure.

Exit codes: `0` success; `1` error finding or failed run; `2` usage error; `3` human gate waiting (for example the picks gate, `CR-I4307`); `130` interrupted. Exit `3` is not a failure; run the next command the finding names.

## Where to look by code

| Code or range             | Look first                                                                                                                                                         | Next                                                                                                                                                                                                                            |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `CR-E1xxx` schema/lint    | The reported file, line and key path in `edit.yaml`, the preset or `cutwright.workspace.yaml`.                                                                     | `cutwright schema <kind> --json`, `cutwright preset explain <creator>/<kind> --json`, `cutwright-debug`.                                                                                                                        |
| `CR-E3xxx` media/cut/look | Source paths, segment `in`/`out`/`expect`, preset cut handles (`cut.handle_in_s`, `cut.handle_out_s`), grade and matte keys, frame counts.                         | Measure the raw audio or probe the media; `CR-E3301` cut edge. For `CR-E3201`, human output prints only code, message and hint, so rerun `cutwright run <edit> --json` and read `data.silenceLines` to decide the segment edge. |
| `CR-E4xxx` plan/run       | The node named in the finding (`CR-E4304`), run options, cache, edit compilation.                                                                                  | `cutwright plan <path> --explain --json`, the run log under `.cutwright/runs/`, `cutwright-debug`.                                                                                                                              |
| `CR-E5xxx` text/align     | Aligned words and envelope warnings (`CR-W5101`), caption overrides (`CR-E5301`), Persian rules (`CR-E5201`, `CR-E5202`).                                          | `cutwright-captions`, then rerun the affected step.                                                                                                                                                                             |
| `CR-E6xxx` cues/blocks    | Cue anchor, `vars`, `layer`, duration, block name, overlap, safe-area crop; check the block manifest.                                                              | `cutwright-graphics`, `cutwright-blocks`, `cutwright blocks check <block> --json`.                                                                                                                                              |
| `CR-E7xxx` QA/credits     | Export preset and final file, loudness and true peak, cue QA, head/tail frames, asset source records.                                                              | `cutwright qa <path> --json`, `cutwright-review`, `cutwright-sound`.                                                                                                                                                            |
| `CR-E75xx` / `CR-E76xx`   | `cutwright check` runtime audit and snapshots: overflow, safe zone, contrast, Persian order, overlap, missing font, black/frozen head or tail, loudness pre-check. | `cutwright check <path> --snapshots --json`, `cutwright-review`.                                                                                                                                                                |
| `CR-E8xxx` usage/path/io  | Command line spelling and flags (`CR-E8001`), missing path (`CR-E8002`), existing edit (`CR-E8003`), file read/write (`CR-E8004`).                                 | `cutwright <command> --help`, check the path and permissions.                                                                                                                                                                   |
| `CR-E9xxx` machine        | `cutwright doctor --json`; project-local fixes also accept `cutwright doctor --fix`.                                                                               | Run the install or fix command in the finding, or hand it to a person; never install packages yourself.                                                                                                                         |
| `CR-Wxxxx` warning        | A warning does not fail the command; fix it when it affects the picture, timing, text or delivery.                                                                 | Rerun the same command.                                                                                                                                                                                                         |
| `CR-I4307` human gate     | The picks gate is waiting for the creator; exit `3` from `cutwright run` is expected.                                                                              | Open the picks page with `cutwright picks <path> --open`, or check `cutwright picks <path> --status --json`; review notes use the app's final station on a server.                                                              |

The full fix page for a code is `docs/findings/<code>.md`; every code is registered and the registry documents its hint. The `cutwright-debug` skill lists every `CR-E9xxx` code and the most frequent `CR-E1xxx` codes with fixes.

## Repeated or unclear failures

- Same failure again: run `cutwright issues list --json` and `cutwright issues show <id> --json` to read the recorded events and fingerprint; do not retry blindly.
- Hint missing or wrong, or a crash/conflict: file an event with `cutwright report <kind> "<text>" --edit <edit>` (`slowed`, `wrong`, `missing`, `conflict`, `dead-weight`, `idea` or `crash`; add `--at <frame|seconds>` when it belongs to a frame). Then fix the data if you can.
- Add `--debug` only when you need a stack trace for a crash or an issue report; user-facing errors stay without stack traces.
- Secret values are named by location only, never read into a report or a file.

## When a check passes but the picture fails

Checks enforce mechanical rules; judge the rest with [cut-craft.md](cut-craft.md):

- Inspect assembled `f-1` and `f` at every cut and shot change for a one-frame flash, jump, framing cut or continuity break.
- Judge every graphic and hook at 360 px phone width and on 2x crops for hand and text clearance.
- Run the sound-off, eyes-closed test on the first 3 s and each graphic moment.
- Watch the final on a phone with sound; then act on frame-bound notes and rerun the affected step.
