---
name: cutwright-debug
description: Use when a Cutwright command fails, exits non-zero, or reports a finding code. Turns the code and location into the fix, covers every E9xxx code and the ten most likely E1xxx codes, and points to the next check.
cutwright-version: '>=0.1.0'
---

# Cutwright debug

Use this skill when a Cutwright command fails or a finding is unclear. Come back to the `cutwright` skill for core terms and the command map once the failure is fixed or the code is outside these tables.

## Steps

1. Capture the failure exactly.
   - Keep the exit code, finding code, message, hint, location and `data`; run the command with `--json` for one parseable envelope.
   - Add `--debug` only when you need the stack trace for `CR-E0003` or an issue report.
   - Done when you can name the first failing finding and its exact file, line, key path, frame or node.

2. Read the fix before changing files.
   - Open `docs/findings/<code>.md` for the full hint, then find the code in the tables below.
   - Fix errors at their reported location first; a warning (`CR-W`) does not fail a command and an info finding (`CR-I`) never does.
   - Done when you can state the exact edit and why it removes the finding.

3. Check the machine when the code starts with `E9`, `W9` or `I9`.
   - Run `cutwright doctor --json`; project-local fixes can use `cutwright doctor --fix`.
   - Treat a headless browser failure (`CR-E9117` or a Playwright/Chromium crash) as a hard stop with the exact error: never skip stills and continue blind. `cutwright check` enforces this during still capture with `CR-E7729` and lists every still the crash left uncaptured.
   - Do not work around sandboxed GPU access with ad-hoc shell commands; submit a typed, allowlisted job with `cutwright gpu submit <matte|transcribe|depth|segment> --input <name>=<path> [--param name=value ...] [--memory-mb <n>]`, check it with `cutwright gpu status`, and let `cutwright gpu drain` run pending jobs on the host under the existing GPU lock.
   - System install commands in doctor findings are printed for a person to run; never install packages yourself.
   - Done when `cutwright doctor` exits 0 or every remaining error is outside your task and recorded in the report.

4. Rerun the failing step and verify.
   - Run the same command with `--json`, then `cutwright lint <path> --json`; never weaken a test, lint rule or preset guard to pass.
   - If the hint is wrong or missing, record it with `cutwright report wrong "<text>" --edit <path>`; use `missing`, `crash` or `conflict` for those cases.
   - Done when the command exits 0, or the blocking finding and its report event are handed to a person.

## E1xxx: schema and lint

Fix these in the edit, preset or workspace file at the reported location; run `cutwright lint <path>` again.

| Code       | Meaning                           | Fix                                                                               |
| ---------- | --------------------------------- | --------------------------------------------------------------------------------- |
| `CR-E1001` | Invalid time value                | Use finite seconds or a whole frame number; check `in`, `out`, `at` and `--at`.   |
| `CR-E1101` | Unknown key                       | Remove or rename the key to a valid schema key from `cutwright schema <kind>`.    |
| `CR-E1102` | Wrong value type                  | Set the value to the schema type, for example a number, string, boolean or list.  |
| `CR-E1103` | Missing required value            | Add the missing required key or field at the reported location.                   |
| `CR-E1104` | Invalid value                     | Use one of the allowed enum values or satisfy the schema bound in the finding.    |
| `CR-E1105` | Invalid YAML                      | Fix the syntax at the reported line and column, usually indentation or a quote.   |
| `CR-E1106` | Environment expansion not allowed | Use `${VAR}` only in workspace paths; replace the value with a literal elsewhere. |
| `CR-E1201` | Preset extends cycle              | Remove one `extends` edge so the preset chain has no loop.                        |
| `CR-E1202` | Preset not found                  | Fix `extends` to name an existing built-in preset or workspace preset path.       |
| `CR-E1203` | Invalid preset extends value      | Set `extends` to a built-in preset name or a workspace preset path.               |

Node engine codes `CR-E1210` to `CR-E1214` live under `cutwright-presets`: fix the engine name, licence, bench result, node kind or device in `nodes.<kind>`, or use `device: auto`.

## E77xx: reel guards, framing and build integrity

`cutwright check` runs these checks; open `docs/findings/<code>.md` for the exact message and fix.

| Code               | Meaning                                                        | Fix                                                                                |
| ------------------ | -------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| `CR-E7701`–`E7702` | Edit-list line lacks in/out frames or a camera layout          | Give each line a usable span and a shot layout such as `F` or `S`.                 |
| `CR-E7703`–`E7704` | Edit-list line lacks a graphic block or motion                 | Place a block cue with a motion effect on the line.                                |
| `CR-E7705`–`E7706` | Edit-list line lacks a sound cue or caption/kinetic block      | Anchor a `sound.sfx` cue and add a caption block or caption overrides on the line. |
| `CR-E7707`         | Graphic block placed with no variables                         | Set the block variable values the manifest needs.                                  |
| `CR-E7708`         | Reel folder ships its own `render.mjs`                         | Delete it and render through `cutwright run`.                                      |
| `CR-E7709`         | Rendered final has no current review sign-off                  | Approve the final's variant in `review_notes.json` after its render hash matches.  |
| `CR-E7710`–`E7712` | Block covers matte, labels overlap labels, or label hits panel | Move the box clear of the person, other labels and panel shapes.                   |
| `CR-E7713`–`E7714` | Label text under 36 px or panel text under 32 px               | Raise the font size or shorten the text.                                           |
| `CR-E7715`–`E7717` | Band fills under half the safe zone, or lip/head gap too small | Widen the band; keep captions 30 px below the lip and panels 40 px above the head. |
| `CR-E7718`–`E7719` | One layout at two matte scales, or two background treatments   | Use one matte scale per layout and one background treatment per reel.              |
| `CR-E7720`         | Consecutive takes splice at the same punch zoom                | Reframe one take wide or at a different zoom.                                      |
| `CR-E7721`–`E7723` | Frame 0 off full scale, static hold over 3 s, or motion jerk   | Open at scale 1, move the held element before 3 s, and ease the motion.            |
| `CR-E7724`–`E7726` | Unspoken caption number, cue before cut, or no highlight       | Speak the number, start the cue earlier or after the cut, and highlight a keyword. |
| `CR-E7727`         | Picture layer follows audio outside its picture window         | Clip `back`, `wall` and `full` layers to the picture; only `front` follows audio.  |
| `CR-E7728`         | Still differs from its video frame                             | Re-capture the still or fix the render so it shows the still's frame.              |
| `CR-E7729`         | Check browser crashed during still capture                     | Fix Chrome, then run `cutwright check` again; missing stills are never skipped.    |

## E9xxx: machine, doctor, server and factory

| Code       | Meaning                                     | Fix                                                                                                                  |
| ---------- | ------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| `CR-E9001` | Required tool missing or too old            | Run the install command in the finding, then `cutwright doctor`.                                                     |
| `CR-E9002` | Doctor check could not run                  | Run `bash setup.sh --check-only --json` and fix the reported problem.                                                |
| `CR-E9101` | Process exceeded its memory cap             | Raise the node memory limit in the preset, or split the work into smaller steps.                                     |
| `CR-E9110` | Node.js missing or below minimum            | Install the Node.js version in the finding, then `cutwright doctor`.                                                 |
| `CR-E9111` | pnpm missing or below minimum               | Install the pnpm version in the finding, then `cutwright doctor`.                                                    |
| `CR-E9112` | uv missing or below minimum                 | Install uv with the command in the finding, then `cutwright doctor`.                                                 |
| `CR-E9113` | Python environments do not match uv.lock    | Run `uv sync --all-packages` in `py/`, or `cutwright doctor --fix`.                                                  |
| `CR-E9114` | ffmpeg missing or below minimum             | Install the ffmpeg version in the finding, then `cutwright doctor`.                                                  |
| `CR-E9115` | ffmpeg missing a required encoder           | Install an ffmpeg build with `libx264`, `libvpx-vp9`, `aac` and `prores_ks`; run doctor.                             |
| `CR-E9116` | HyperFrames missing or wrong version        | Run `pnpm install --frozen-lockfile`, or `cutwright doctor --fix`.                                                   |
| `CR-E9117` | HyperFrames headless browser does not start | Run `pnpm --filter @cutwright/render exec hyperframes browser ensure`.                                               |
| `CR-E9118` | Pinned font missing or wrong hash           | Run `bash setup.sh --fonts-only`, or `cutwright doctor --fix`.                                                       |
| `CR-E9122` | No memory cap mechanism works               | Install systemd and util-linux on Ubuntu, then `cutwright doctor`.                                                   |
| `CR-E9123` | Free disk below doctor minimum              | Free disk space, for example remove old cache files under `~/.cache/cutwright`, then run `cutwright doctor`.         |
| `CR-E9125` | Lock directory cannot be created or written | Create the named lock directories writable, then `cutwright doctor`.                                                 |
| `CR-E9220` | Bench fixture or report data is invalid     | Fix `bench/fixtures.yaml` or delete the invalid report, then rerun `cutwright bench`.                                |
| `CR-E9221` | Bench report could not be written           | Fix the `bench/` path and permissions, then rerun `cutwright bench`.                                                 |
| `CR-E9230` | GPU queue job is invalid or unsafe          | Submit an allowlisted kind with typed params and workspace-relative paths; never put a shell command in a job.       |
| `CR-E9231` | GPU queue file could not be read or written | Check the `.cutwright/gpu-queue.jsonl` path and permissions, then run the command again.                             |
| `CR-E9232` | GPU queue job failed to run                 | Read the job failure finding in `cutwright gpu status`, fix the tool or its inputs, then resubmit.                   |
| `CR-E9301` | Agent changed a file outside its station    | Change only station files: `edit.yaml`, `script.yaml`, `edit/choices.json`, `edit/segments.yaml`, caption overrides. |
| `CR-E9350` | Unknown action                              | Run `cutwright action` with no name to list registry action names.                                                   |
| `CR-E9351` | Invalid action input                        | Match the input to the action schema from `GET /api/actions`.                                                        |
| `CR-E9352` | Action role too low                         | Ask a project member with the action's minimum role.                                                                 |
| `CR-E9353` | Action not allowed for an agent             | Let a person approve a station, request changes or decide a proposal.                                                |
| `CR-E9354` | Action needs a person's confirmation        | Ask a person to confirm the proposed action.                                                                         |
| `CR-E9355` | Action confirmation is not valid            | Confirm only a proposed destructive or publish action that is still waiting.                                         |
| `CR-E9356` | Action could not run                        | Read the finding message, fix the action plan or target, then retry.                                                 |
| `CR-E9501` | Sign-in required                            | Sign in at `POST /api/auth/login` and send the session cookie with the request.                                      |
| `CR-E9502` | Role too low for this route                 | Ask a project owner or admin to raise your role, or use an allowed route.                                            |
| `CR-E9503` | Sign-in failed                              | Check the account name and password, then sign in again.                                                             |
| `CR-E9504` | Too many failed sign-in attempts            | Wait for the lockout window to pass, then sign in again.                                                             |
| `CR-E9505` | Invalid request                             | Fix the request field named in the message, then resend the request.                                                 |
| `CR-E9506` | CSRF token missing or wrong                 | Send the `csrfToken` from sign-in in the `x-csrf-token` header on mutating requests.                                 |
| `CR-E9507` | User not found                              | Run `cutwright user list` to see existing account names.                                                             |
| `CR-E9508` | User already exists                         | Pick another name, or run `cutwright user password <name>`.                                                          |
| `CR-E9509` | Route not found                             | Check the path against `GET /api/openapi.json`.                                                                      |
| `CR-E9510` | Accounts file unreadable or corrupt         | Fix or remove the named file, then recreate accounts with `cutwright user add`.                                      |
| `CR-E9511` | Accounts file lock timed out                | Stop the lock holder or remove the stale lock file, then run again.                                                  |
| `CR-E9512` | Invalid Last-Event-ID                       | Send the numeric id of the last event received, or omit the header to start live.                                    |
| `CR-E9513` | Sync server did not accept data             | Check the server URL and `CUTWRIGHT_TOKEN`, then sync again; unsent events stay pending.                             |
| `CR-E9514` | Sync file unreadable or corrupt             | Fix or remove the line named in the message, then sync again.                                                        |
| `CR-E9515` | Sync event id belongs to another author     | Push with the account that first sent it, or fix the event id and push again.                                        |
| `CR-E9601` | Job failed after 3 attempts                 | Open the named issue event, fix the cause, then requeue the job from the Queue page.                                 |
| `CR-E9602` | Scheduler configuration is invalid          | Fix the named scheduler setting, then restart `cutwright serve`.                                                     |
| `CR-E9603` | Worker job or configuration is invalid      | Fix the named job field or worker setting, then requeue the job.                                                     |
| `CR-E9604` | Worker could not mirror run state           | Check the database connection and retry the mirror from the run record.                                              |
| `CR-E9610` | Media object not found                      | Check the SHA-256 against the completed upload, then read the media again.                                           |
| `CR-E9611` | Range not satisfiable                       | Ask for a byte range inside the object, such as `bytes=0-999` for a 1000 byte object.                                |
| `CR-E9612` | Invalid media request                       | Send one `bytes` range and a 64 character lowercase SHA-256.                                                         |
| `CR-E9613` | Not enough free disk above reserve          | Free disk or lower `disk_reserve_gb` in `factory.yaml`, then declare the upload or job again.                        |
| `CR-E9614` | Upload session not found                    | Declare the upload again with `POST /api/uploads` and use the returned `tusId`.                                      |
| `CR-E9615` | Upload offset mismatch                      | Send `HEAD` to the tus URL for the confirmed offset, then resume the chunk there.                                    |
| `CR-E9616` | Chunk checksum mismatch                     | Resend the unchanged chunk with its `sha1` or `sha256` `Upload-Checksum` header.                                     |
| `CR-E9617` | Upload size does not match declared length  | Declare the exact byte length with `POST /api/uploads` and send no more bytes.                                       |
| `CR-E9618` | Media storage failed                        | Check the named media disk for space and permissions, then retry.                                                    |
| `CR-E9619` | Upload is not receiving chunks              | `HEAD` the tus URL for its offset, or declare a new upload if this one ended or was cancelled.                       |
| `CR-E9620` | Station not found                           | Run `cutwright station status <edit> --server <url>` to list station ids, then retry.                                |
| `CR-E9621` | Station state does not allow this change    | Send only the change allowed by the state named in the message.                                                      |
| `CR-E9622` | Another person holds this station           | Wait for the holder to release it, or take over after 10 idle minutes in the app.                                    |
| `CR-E9623` | Direct change conflicts with earlier change | Read the earlier change, then resend with `confirm: true` to keep yours.                                             |
| `CR-E9624` | Edit not found                              | Check the edit id against the edit list, then retry.                                                                 |
| `CR-E9625` | Invalid station request                     | Fix the named note scope field, direct-change target or station line, then resend.                                   |
| `CR-E9630` | Version not found                           | List versions of the edit or format, then retry with a known version id.                                             |
| `CR-E9631` | Push base version is stale                  | Pull the edit again, reapply your changes, then push the new base version.                                           |
| `CR-E9632` | Invalid version request                     | Pass a non-empty reason and valid author, and undo a version that has a parent.                                      |
| `CR-E9633` | Format not found                            | List formats with `GET /api/formats`, then retry with a known format id.                                             |
| `CR-E9634` | Export or import folder failed              | Check the path and permissions, fix any invalid exported file, then rerun.                                           |
| `CR-E9635` | Git mirror export failed                    | Point `export.git_mirror` at a writable git tree with an origin, or set it to null.                                  |
| `CR-E9636` | Pulled edit folder missing or ambiguous     | Run `cutwright pull <edit-id> <dir>`, then push that edit folder or workspace folder.                                |
| `CR-E9640` | Project not found                           | Run `cutwright project list --server <url>` to see project ids, then retry.                                          |
| `CR-E9641` | Invalid project request                     | Fix the named project name, daily slot limit, member or assignee field, then resend.                                 |
| `CR-E9642` | Project role too low                        | Ask a project owner to add or raise the named membership, then retry.                                                |
| `CR-E9643` | Edit not found in any project               | Check the edit id against the edit list, then retry with a known edit id.                                            |
| `CR-E9701` | The app could not complete the request      | Check the connection, then try again.                                                                                |
| `CR-E9801` | Judge output is invalid                     | Return one JSON object with score 0 to 10 and problems naming `startFrame`, `endFrame` and rule.                     |
| `CR-E9802` | The judge found a problem in the draft      | Fix what breaks the named playbook rule, then draft the station again.                                               |
| `CR-E9901` | Extension configuration or module invalid   | Fix the `extensions` entry in `factory.yaml` to a package exporting a valid extension.                               |
| `CR-E9902` | Extension registration was refused          | Register only the declared extension points, once per point, at a supported API version.                             |
| `CR-E9903` | Storage backend operation failed            | Check the named storage endpoint, bucket and credentials, then retry.                                                |
| `CR-E9904` | Theme is invalid                            | Fix the named token, font or language; color tokens need hex values with enough contrast.                            |

Doctor warnings `CR-W9119` to `CR-W9126` and info findings `CR-I9001` and `CR-I9002` do not fail a command; fix them when they affect your job.

## Next

- Return to `../cutwright/SKILL.md` for core terms and the command map.

## Related

- `../cutwright-review/SKILL.md` for QA, stills and review notes.
- `../cutwright-actions/SKILL.md` for server action errors and `../cutwright-presets/SKILL.md` for preset and format fixes.
