# openverse: openly licensed sound for the edits

A Cutwright Python bridge tool that searches Openverse's audio catalogue and
downloads one recording with its source record and credit line. No API key.
It is the bridge side of `cutwright sound search` and `cutwright sound fetch`
(task P6.10), ported from the old Studio `system/tools/openverse`.

## Operations

Run through the bridge (`python -m openverse.cutwright_node <operation>`):

- `search` params: `query`, `licences` (default `["cc0", "by"]`), `limit`
  (default 10, at most 20), optional `minDurationSeconds`,
  `maxDurationSeconds` and `tags`. Writes `hits.json` to `out_dir`: one
  entry per hit with id, title, author, licence, credit, source page,
  duration, tags and filetype.
- `fetch` params: `id`, `licences` (default `["cc0", "by"]`),
  `allowAnyLicence` (default false). Optional input `hits`: a saved
  search result file to take the record from when the record endpoint is
  down. Writes the audio file, `source-record.json` (path, kind `sfx`,
  url, author, licence, credit) and one `credits.txt` line to `out_dir`.

The licence gate runs before any download: a code outside `licences` is
refused with `CR-E2131` unless `allowAnyLicence` is set. API and download
failures are `CR-E2130`; an unknown id is `CR-E2132`.

## What the API does (checked in the old tool, 2026-10-27)

- Anonymous `page_size` may not exceed 20 (HTTP 401 above that).
- `license=by` and several codes in one query time out (HTTP 504 after
  about 60 s). So the search asks for `license_type=commercial` and keeps
  the wanted codes itself, which answers in about 1 s.
- Results carry `license`, `attribution`, `foreign_landing_url`,
  `duration` (milliseconds), `tags` and `url` (the file). The record
  endpoint returned HTTP 504 during the first run, hence the saved-search
  path on `fetch`.

## Files

- `src/openverse/client.py`: API calls, the hit record, the client protocol.
- `src/openverse/filters.py`: duration and tag filters.
  `src/openverse/download.py`: licence gate, file names, saving.
  `src/openverse/credits.py`: the credits file lines.
- `src/openverse/cutwright_node.py`: the bridge operations.

## Licences

Default kept: CC0 (public domain dedication) and BY (CC BY, credit
required), matching the task P6.10 default allowed licences (CC0, CC BY,
own). Other codes need an explicit `--licence` on search/fetch and a
preset that allows them at export QA.
