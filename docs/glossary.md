# Cutroom glossary

One word per concept in code, CLI text, findings, docs and skills (quality
section 2 rule 8). The glossary check (`node scripts/check-glossary.mjs`,
run in CI) fails when a banned synonym appears in user-visible package text
(CLI strings, finding messages and hints, schema descriptions) or docs prose.
It ignores code spans, fenced code blocks and technical identifiers such as
paths, reason codes and the OTIO `Clip` model name.

## Core words

| Word          | Meaning                                                                                                                                            |
| ------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| **edit**      | One reel, story or YouTube edit folder: `edit.yaml`, its footage, script and renders. A server-side edit is the same thing stored in the database. |
| **segment**   | One kept time range from a source, with an id such as `L04`. Segments live in `edit.yaml` or its `segments.yaml`.                                  |
| **shot**      | One framing run inside a segment, with its own layout and zoom (for example `{at: 79.20, layout: S}`).                                             |
| **take**      | One recorded attempt at a script line, matched to the script and selected at the picks gate.                                                       |
| **line**      | One numbered spoken sentence in `script.yaml`. A line maps to takes, not to segments.                                                              |
| **cue**       | One timed placement of a graphics block on a layer, such as a counter at a word. Cues live under `cues` in `edit.yaml`.                            |
| **block**     | One reusable graphics composition with a `block.yaml` manifest, such as `series/counter`.                                                          |
| **layer**     | One compositing plane of the picture: `back`, `front`, `wall` or `full`.                                                                           |
| **preset**    | One creator's YAML defaults for a kind, resolving through its `extends` chain over a base preset.                                                  |
| **workspace** | One folder holding `cutroom.workspace.yaml`, its presets, blocks, creators and edits.                                                              |

## Related words

| Word        | Meaning                                                           |
| ----------- | ----------------------------------------------------------------- |
| **source**  | One input media file named in an edit's `sources` list.           |
| **footage** | The raw recorded video files on disk.                             |
| **format**  | One creator's stored preset, playbook and stations on a server.   |
| **station** | One approval step of the factory pipeline for an edit.            |
| **project** | A server grouping of edits and members.                           |
| **node**    | One step in a compiled run plan, such as `encode-final`.          |
| **finding** | One typed problem report with a code, message, hint and location. |

## Banned synonyms

Use the canonical word in user-visible text. The checker ignores code spans,
fenced code blocks and technical identifiers (bare tokens, paths, reason
codes and markup attributes), and allows the technical cut-detection terms
`scene-change` and `--scene-threshold`.

| Banned            | Use instead | Note                                                                     |
| ----------------- | ----------- | ------------------------------------------------------------------------ |
| `clip`, `clips`   | `segment`   | The verb `clipped` (cut off) is fine.                                    |
| `scene`, `scenes` | `cue`       | For a graphics placement, use `cue`. Cut detection may say scene-change. |

## Quality section 2 walk (task P7.07)

Every command was walked against the ten rules of `plan/quality.md` section 2.
The fixes this task landed are marked `(P7.07)`; the rest already held and are
pinned by the tests named in the evidence column. Rules 4 and 9 are deferred to
P7.08 because they depend on the cache commands and performance budgets that
task owns, so this table is not all pass yet.

| Rule                           | Verdict                  | Evidence                                                                                                                                                                                                                                                                                                                                                  |
| ------------------------------ | ------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1. Lint before work            | pass                     | `cutroom lint` reports every finding at once, sorted by file and line (`sortFindings` in `packages/cli/src/render.ts`, applied in `lint.ts`).                                                                                                                                                                                                             |
| 2. Every finding is actionable | pass                     | Usage errors print `error CR-E8001: <mistake>` plus an exact `Hint:` line in human mode too (P7.07, `packages/cli/src/main.ts`); registry hints name the exact fix.                                                                                                                                                                                       |
| 3. Suggestions                 | pass                     | `suggest()` backs unknown keys, node kinds and ids, engines and presets; block names (P7.07, `blocks.ts`) and creators (P7.07, `new.ts`) now suggest the nearest valid name.                                                                                                                                                                              |
| 4. No surprises                | fail (deferred to P7.08) | `run` prints the plan summary, including estimated time, before any node starts (P7.07, `run.ts`). Destructive `cache prune --yes` is not implemented yet: `cache stats`, `cache prune` and `cache verify` are metadata entries in `packages/cli/src/commands.ts`, and P7.08 owns `packages/cli/src/commands/cache.ts` and the `--yes` confirm behaviour. |
| 5. Progress                    | pass                     | Human progress repaints one updating line with frames done, total and ETA (P7.07, `run.ts`); `--json` streams progress events as JSON lines on stderr.                                                                                                                                                                                                    |
| 6. Resumable and atomic        | pass                     | Outputs publish by temp file plus rename (`publishFileAtomic` in `run.ts`); the executor cache and resume behaviour is pinned by core tests.                                                                                                                                                                                                              |
| 7. Helpful defaults            | pass                     | An edit created by `cutroom new` passes `lint` untouched (pinned in `packages/cli/test/new.test.ts`).                                                                                                                                                                                                                                                     |
| 8. Same words everywhere       | pass                     | This glossary and `scripts/check-glossary.mjs`, which scans docs and package text (CLI strings, finding messages and schema descriptions), wired into `scripts/ci.sh` (P7.07).                                                                                                                                                                            |
| 9. Performance budgets         | fail (deferred to P7.08) | The lint budget is pinned by a median-under-1000-ms test (`packages/cli/test/lint.test.ts`). The `plan`, CLI start and `check` budgets of `plan/quality.md` section 2 rule 9 are P7.08 work and are not measured yet.                                                                                                                                     |
| 10. Doctor knows               | pass                     | `cutroom doctor` prints the hint of every failing check (`doctor.ts`), and `setup.sh --check-only` lists the exact install hints.                                                                                                                                                                                                                         |
