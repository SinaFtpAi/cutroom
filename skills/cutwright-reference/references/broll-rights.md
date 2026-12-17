# B-roll library and rights

Back to [the reference skill](../SKILL.md).

Use this page when indexing a B-roll library, searching for a rights-cleared candidate, or adding B-roll to an edit. A media file without a valid rights record never enters the index, never becomes a search candidate and never belongs in an edit.

## Rights sidecars

Each media file needs a rights record in one of two places:

- A sibling file named `<media-file>.rights.json` (for example `typing-night.mp4.rights.json`), or
- A `rights.json` in the same folder whose keys are media file names and whose values are rights records (for example `{ "typing-night.mp4": { ... } }`).

The record fields the index reads are:

| Field         | Type     | Meaning                                                                                     |
| ------------- | -------- | ------------------------------------------------------------------------------------------- |
| `allowed`     | boolean  | Must be `true` for the item to be indexed. Anything else excludes it as rights not cleared. |
| `license`     | string   | Non-empty licence name that is not `unknown` (for example `owned` or `CC BY 4.0`).          |
| `source`      | string   | Where the media came from, written into search candidates.                                  |
| `tags`        | string[] | Search terms; tag matches carry the highest weight.                                         |
| `description` | string   | Human description; parsed in search after the filename.                                     |
| `duration`    | number   | Clip duration in seconds. When absent or not a number, the index probes it with ffprobe.    |

Example sidecar:

```json
{
  "license": "owned",
  "allowed": true,
  "source": "camera archive",
  "tags": ["typing", "keyboard", "night"],
  "description": "Close-up of hands typing on a keyboard at night",
  "duration": 8.5
}
```

Indexed media extensions are `.mp4`, `.mov`, `.mkv`, `.webm`, `.avi` and `.m4v` (case-insensitive). A sidecar that resolves outside the selected roots through a symlink is ignored. A malformed JSON, unreadable or non-UTF-8 sidecar excludes only that media file with its reason; it never kills the whole index.

## Index folders

Run `cutwright broll index <folders>` from a workspace (or with `--workspace <dir>`). Each folder must exist; `CR-E8002` names a missing folder. The command passes the resolved folders to the Python `broll` tool, which scans read-only in sorted path order, keeps only rights-cleared media inside the selected roots, and writes the index to `<workspace>/.cutwright/broll-index.json`.

The result reports `indexFile`, `indexedCount` and `excludedCount`. Every excluded media file is saved with its reason: `missing rights record`, `malformed rights JSON`, `unreadable rights record`, `rights not cleared` or `outside selected roots`. A clear-always policy: never edit the index file by hand to force an item in; fix the sidecar or remove the file.

Reindex after adding, removing or changing rights sidecars. The index stores resolved roots and paths, so moving a library means running `broll index` again on the new folders. A failed index run is `CR-E2150`; a workspace or index write failure is `CR-E8004`.

## Search candidates

Run `cutwright broll search "<query>" [--folder <dir>]... [--top <n>] [--duration <seconds>]` from a workspace.

- With no `--folder`, search uses the saved index at `.cutwright/broll-index.json`; a missing index is `CR-E8002` with the fix `cutwright broll index <folders>` first (and the underlying `CR-E2151` family covers an unusable search input). With one or more `--folder` values, search scans those folders directly and never writes media or an index.
- `--top` is a whole number from 1 to 20 and limits candidate count; the default is 3. `--duration` is the wanted trim length in positive seconds; the default is 3.0 seconds and values below 0.5 are clamped to 0.5.
- Query and asset text are tokenized into lowercase words and Persian/Arabic tokens, dropping common English stopwords and one-character tokens. Tags weigh 2.0 per hit, the filename stem 1.5 and the description 1.0, normalized by the query token count. A candidate with no shared token is omitted.
- Each candidate carries `path`, `score`, `matchedTerms`, `trimStart` (0.0), `trimEnd` (the wanted duration clamped to the clip duration, or the wanted duration when duration is unknown), `license`, `source`, `tags`, `description` and `duration`. Ties sort by path.
- The result also carries `indexedCount` and the `excluded` list with reasons. A search never writes media and never returns an item without cleared rights.

Treat the score as a shortlist, not a verdict. Watch the candidate at the proposed trim window, check the picture for the edit's reason, then choose the actual in and out points by eye.

## Using B-roll in an edit

1. Keep the selected file reachable from the edit as the edit's media layout expects (inside the edit's workspace or media store). Do not move or delete its rights sidecar; the licence evidence stays with the media until delivery.
2. Add one `asset_sources` record in `edit.yaml` with:
   - `path`: the asset path as the edit uses it,
   - `kind: b-roll`,
   - `url`: the source page, when the sidecar names one (omit only for own work),
   - `author`: the credit author, when known (omit only for own work),
   - `licence`: the licence name from the sidecar, such as `owned` or `CC BY 4.0`,
   - `credit`: the credit line exactly as the author or licence asks for it,
   - `licence_url`: the licence text URL, when the source gives one.
3. For a block `media` variable, the cue value is a 64-character lowercase hex media-store hash, never a path; the generator stages the asset. See `../cutwright-blocks/SKILL.md`.
4. Run `cutwright lint <edit> --json` before heavy work, then `cutwright qa <edit> --json` after the run for export QA (`CR-E7001` to `CR-E7005`). The `credits` node's asset-source check reports a missing or incomplete source record (`CR-E7006`) and a licence outside its allowed list (`CR-E7007`), and writes the final `credits.txt` from those records.

Only licences the preset allows pass; the default sound and asset policy accepts own work, CC0 and CC BY, and a stricter format can refuse others. A licence code or spelled-out name is written from the source page, never guessed or copied from memory. Non-commercial model weights and unlicensed media are banned (C6). When the rights are unclear, leave the item out and report the missing asset with `cutwright report missing "<text>" --edit <edit>` instead of adding it.

## Done checklist

- Every indexed and searchable media file has a valid sidecar with `allowed: true` and a cleared licence; every excluded file's reason is known.
- The chosen candidate's licence, source, author and credit line come from its sidecar and its trim window was verified by watching the clip.
- The edit carries a complete `asset_sources` record with `kind: b-roll`; `cutwright lint` is clean and the `credits` node check reports no `CR-E7006` or `CR-E7007`.
- The rights sidecar stays with the media until delivery, and no unlicensed or unclear-rights file entered an edit, render or commit.
