# Cutroom glossary

One word per concept in code, CLI text, findings, docs and skills (quality
section 2 rule 8). The glossary check (`node scripts/check-glossary.mjs`,
run in CI) fails when a banned synonym appears in CLI text, finding messages
or docs.

## Core words

| Word          | Meaning                                                                                                                                               |
| ------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| **edit**      | One reel, story or YouTube project folder: `edit.yaml`, its footage, script and renders. A server-side edit is the same thing stored in the database. |
| **segment**   | One kept time range from a source, with an id such as `L04`. Segments live in `edit.yaml` or its `segments.yaml`.                                     |
| **shot**      | One framing run inside a segment, with its own layout and zoom (for example `{at: 79.20, layout: S}`).                                                |
| **take**      | One recorded attempt at a script line, matched to the script and selected at the picks gate.                                                          |
| **line**      | One numbered spoken sentence in `script.yaml`. A line maps to takes, not to segments.                                                                 |
| **cue**       | One timed placement of a graphics block on a layer, such as a counter at a word. Cues live under `cues` in `edit.yaml`.                               |
| **block**     | One reusable graphics composition with a `block.yaml` manifest, such as `series/counter`.                                                             |
| **layer**     | One compositing plane of the picture: `back`, `front`, `wall` or `full`.                                                                              |
| **preset**    | One creator's YAML defaults for a kind, resolving through its `extends` chain over a base preset.                                                     |
| **workspace** | One folder holding `cutroom.workspace.yaml`, its presets, blocks, creators and edits.                                                                 |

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

Use the canonical word in user-visible text. The checker ignores code spans
and fenced code blocks, and allows the technical cut-detection terms
`scene-change` and `--scene-threshold`.

| Banned            | Use instead | Note                                                                     |
| ----------------- | ----------- | ------------------------------------------------------------------------ |
| `clip`, `clips`   | `segment`   | The verb `clipped` (cut off) is fine.                                    |
| `scene`, `scenes` | `cue`       | For a graphics placement, use `cue`. Cut detection may say scene-change. |
