# Formats

A **format** is one creator and one kind (`reel`, `story` or `youtube`). It has two halves:

- **Numbers:** a preset that inherits a built-in base preset and sets only what differs.
- **Words:** a playbook of taste rules, a judge rubric, a golden set and worked examples.

A format is versioned. Files are the authoring and export shape. The app's format pages edit
versions, and the nightly export writes versions back to files. The demo formats under
`demo/formats/demo-en/` and `demo/formats/demo-fa/` are complete worked examples to copy.

## Where a format lives

One format is one folder, `formats/<creator>/<kind>/`:

| Path                                   | Required | Purpose                                                                |
| -------------------------------------- | -------- | ---------------------------------------------------------------------- |
| `formats/<creator>/<kind>/preset.yaml` | yes\*    | Preset numbers; `presets/<creator>/<kind>.yaml` is the export location |
| `formats/<creator>/<kind>/playbook.md` | yes      | Plain-word taste rules, one section per station on the format's line   |
| `formats/<creator>/<kind>/rubric.md`   | yes\*\*  | Judge criteria, one section per station on the format's line           |
| `formats/<creator>/<kind>/golden.yaml` | no       | Approved edits that set the bar, each with a line of why               |
| `formats/<creator>/<kind>/examples/`   | no       | Short approved extracts that station agents read as worked examples    |

\* `cutwright import --formats` accepts either `formats/<creator>/<kind>/preset.yaml` (the demo
layout) or the export layout `presets/<creator>/<kind>.yaml`. The export command writes the
preset to `presets/<creator>/<kind>.yaml` and the words to `formats/<creator>/<kind>/`.

\*\* A standalone `rubric.md` is the normal shape. Without it, the playbook's `## rubric`
section is the rubric instead (see [Rubric](#rubric)).

Folder names are exact:

- `<creator>` is a path-safe slug: lowercase ASCII letters and digits joined by single hyphens,
  for example `demo-en`. A folder with uppercase letters, spaces or dots fails import.
- `<kind>` is one of `reel`, `story` or `youtube`. Any other folder name fails import.
- The preset's `creator.id` must equal the creator folder name.

For a new creator in a workspace, add the creator slug to `creators` in `cutwright.workspace.yaml`.
For the demo workspace, also add it to `creators` in `demo/cutwright.workspace.yaml` so
`cutwright init --demo` includes it.

## Preset

The preset holds numbers: delivery size, language, cut gaps, camera, grade, captions, sound,
transcription, stations and engine choices. Start from the base preset for the kind and write only
the keys that differ. Comment every non-base value with why it is set, as the demo presets do:

```yaml
# Demo creator preset for one English reel host.
# Every value that differs from base/reel has a comment saying why; any key
# not written here is inherited from the base preset unchanged.
version: 1
extends: base/reel

creator:
  # Folder name under formats/ and the id the editor uses as demo-en/reel.
  id: demo-en
  # Viewer-facing name, written in the creator's language.
  display_name: Demo English Host
  # Social handle without the leading at sign.
  handle: demo_en

language:
  # Non-base overrides: base/reel is Persian-first, while this host writes
  # English UI text and uses Latin digits in captions and cards.
  ui: en
  digits: latin
  # Latin terms stay as written, matching the base preset.
  latin_terms: latin
```

The built-in base presets are `presets/base/reel.yaml`, `presets/base/story.yaml` and
`presets/base/youtube.yaml`. A creator preset must set `version: 1`, `extends: base/<kind>`, and
`creator.id`. It may set any section of the preset schema; unset keys inherit from the parent.
`null` deletes an inherited key; objects merge, arrays and scalars replace.

### Stations

The station line decides which playbook and rubric sections a format needs. Each kind has a
default line:

| Kind      | Default station line                                                          |
| --------- | ----------------------------------------------------------------------------- |
| `reel`    | `script`, `takes`, `rough-cut`, `look`, `captions`, `graphics-sound`, `final` |
| `story`   | `script`, `rough-cut`, `captions`, `graphics-sound`, `final`                  |
| `youtube` | `script`, `takes`, `rough-cut`, `look`, `captions`, `graphics-sound`, `final` |

A preset may set `stations:` to a different ordered list. The playbook and rubric must then have
sections for exactly that list.

### Language

`language.ui` names the preset's user-visible language code, `language.digits` is `persian` or
`latin`, and `language.latin_terms` says how Latin terms sit inside other languages (for example
`latin` keeps them as written). The base presets are Persian-first (`fa`, `persian`, `latin`), so
an English creator writes the `language` block shown above. A Persian creator keeps Persian digits,
correct ZWNJ, no thousands separator inside Persian numbers, and no em dash or en dash in
caption or card text.

### Schema and explanation

- `cutwright schema preset --json` prints the full JSON Schema for a preset.
- `cutwright preset explain <creator>/<kind> --key <keyPath>` shows each effective key and the
  layer that set it. The preset must be findable where a workspace keeps presets, normally
  `presets/<creator>/<kind>.yaml`.
- `cutwright lint <preset file or workspace>` checks the preset schema, its `extends` chain and
  engine choices. `cutwright lint` does not classify `formats/<creator>/<kind>/preset.yaml` as a
  preset file by itself; run it on the workspace copy under `presets/`, or validate the format
  folder with `cutwright import --formats <dir> --dry-run` as shown below.

## Playbook

The playbook holds the creator's taste in plain words: preferences that are not hard guards.
Lint, check and QA already enforce limits; the playbook tells editing agents what this format
likes ("state the point in the first line", "no words on cards"). It is not a place for engine
facts or craft that is true for every creator; those belong in the station skills.

The importer enforces the playbook shape. Shape errors are finding `CR-E9638` and block the
whole import:

1. The playbook has one level-2 heading per station on the format's station line, for example
   `## script` and `## captions`. Each station section appears once and holds at least one
   bullet rule (`- rule`, `* rule` or `1. rule`).
2. Every rule cites where it came from with `(source: ...)`, such as
   `(source: creator note, 2026-12-01)` or `(source: format guide)`.
3. Level-2 and deeper headings may only be station names or `## rubric`. A level-1 title such as
   `# demo-en reel playbook` is allowed. Any other heading fails the shape check.
4. The rubric is a standalone `rubric.md`, or a `## rubric` section in the playbook with one
   non-empty `### <station>` subsection per station. See [Rubric](#rubric).

A minimal reel playbook looks like this (all seven reel stations, one rule each):

```markdown
# demo-en reel playbook

Neutral taste rules for one English reel format. These are preferences, not
hard guards. Copy the shape, then replace the rules with the creator's taste.

## script

- Open with the single point in one short spoken line. (source: demo format guide)

## takes

- Pick the take where the speaker finishes the thought without restarting. (source: demo format guide)

## rough-cut

- Give every cut a reason: a new thought, a fresh setup, or a removed pause. (source: demo format guide)

## look

- Keep skin tones natural and match brightness between shots. (source: demo format guide)

## captions

- Caption what was said, word for word, and fix only casing and punctuation. (source: demo format guide)

## graphics-sound

- Use one graphic idea at a time and wait for it to leave before the next one enters. (source: demo format guide)

## final

- Watch the opening frame and the last frame before approving. (source: demo format guide)
```

A story format uses only the five story stations. A YouTube format uses all seven and can name
chapter and thumbnail taste in the playbook. Station agents read only their own station section.

## Rubric

The rubric is what the judge scores drafts against. It lives in `rubric.md` by default. The demo
formats each have a `rubric.md` with one `## <station>` section per station on the line:

```markdown
# demo-en reel rubric

Score each station from 0 to 10. Report every problem with a time range and
the playbook rule it breaks; a station with no problems scores 10.

## script

- The opening line states the single point in one short sentence.

## takes

- The chosen take finishes each thought without a restart.

## rough-cut

- Every cut has a visible reason in the timeline.

## look

- Skin tones stay natural across the reel.

## captions

- Captions match the spoken words.

## graphics-sound

- Only one graphic idea runs at a time.

## final

- The reel still makes sense with the sound off.
```

Shape rules for the rubric (`CR-E9638`):

- `rubric.md` needs one section per station on the line. Use `## <station>` headings with at
  least one bullet or one line of body text. Missing, duplicate or empty station sections fail.
- If `rubric.md` is absent, the playbook needs a `## rubric` section with one `### <station>`
  subsection per station, each non-empty.
- When `rubric.md` exists and the playbook also has a `## rubric` section, both are checked.

The judge reads the rubric and the playbook. It scores visual stations (`look`, `captions`,
`graphics-sound`, `final`) from stills and QA reports, returns a score from 0 to 10 and lists each
problem with a frame range and the rule it breaks. It never approves. Every station still needs a
rubric section because the importer checks the whole station line.

## Golden set and worked examples

`golden.yaml` is a YAML list of approved edits that set the bar, each with a line of why:

```yaml
- edit: 07-example-reel
  why: Opening line lands the point, captions match speech, music stays under the voice.
- edit: 09-example-reel
  why: Clean cut rhythm and no words on cards.
```

The importer validates only that `golden.yaml` is a YAML list. A non-list value is finding
`CR-E9637` and blocks import. An absent file, a blank file and an empty list `[]` all mean the same
empty golden set. The importer counts the entries and stores the exact YAML text on the format
version. A changed golden set creates a new version on import; an unchanged set writes nothing.
Export writes the stored text back unchanged, and keeps a curated workspace golden file when the
stored set is empty.

Golden sets are the bar that later proposals and judge changes are scored against. Add an entry
when the owner approves an edit that sets the bar, and say why in one line.

`examples/` holds short approved extracts that station agents use as worked examples, such as an
approved caption list or cut list. Keep them small text files, not media. The importer reads and
counts every file below `examples/`, and export treats the folder as workspace-owned data and
preserves it.

## Validate, load and export

Run these from the repository root. The examples use `./packages/cli/bin/cutwright`; an installed
`cutwright` command works the same way. Every command accepts `--json`; exit code 0 is ok, 1 means
findings, 2 is a usage error.

1. **Check the playbook and rubric shape.**

   ```bash
   node scripts/test-playbooks.mjs --dir demo
   ```

   It prints every `CR-E9638` finding with file and line, then `playbook shape: 0 errors, ...`.
   Point `--dir` at any workspace or formats folder. CI runs the same checker against `demo/`.

2. **Validate and plan the import without writing.**

   ```bash
   ./packages/cli/bin/cutwright import --formats demo --dry-run --json
   ```

   This reads every `formats/<creator>/<kind>/` folder and checks the preset schema, creator id,
   kind folder name, golden list and playbook/rubric shape. It reports each format's action
   (`created`, `updated` or `unchanged`), creator names, golden entries and example files, and
   writes nothing.

3. **Load the formats.**

   ```bash
   ./packages/cli/bin/cutwright import --formats demo --json
   ```

   This writes each creator and format as a first version with author `import`. A second run over
   unchanged files reports every format `unchanged` and writes nothing. A changed format gains one
   new version. Any error finding (for example `CR-E9637` or `CR-E9638`) blocks the whole import
   and writes nothing, so one repair pass never leaves a half-imported set. `--formats` takes a
   workspace folder holding `formats/` or the formats folder itself.

4. **Lint and explain the preset.**

   `cutwright lint` and `cutwright preset explain` read presets from a workspace's `presets/` folder.
   For the demo, materialize a workspace first (`cutwright init <dir> --demo` copies each demo
   preset to `presets/<creator>/<kind>.yaml`), then run:

   ```bash
   ./packages/cli/bin/cutwright lint <workspace> --json
   ./packages/cli/bin/cutwright preset explain <creator>/<kind> --workspace <workspace> --json
   ```

   `cutwright lint` must report no findings and `preset explain` lists each effective key with its
   origin layer.

5. **Export back to files.**

   ```bash
   ./packages/cli/bin/cutwright export --dir <dir> --json
   ```

   Export writes `cutwright.workspace.yaml`, `presets/<creator>/<kind>.yaml` and
   `formats/<creator>/<kind>/{playbook.md,rubric.md,golden.yaml}` for every format, plus edits.
   Importing that export into a fresh store reproduces the same preset, playbook, rubric and
   golden content. In server mode, format pages edit versions in the app and the nightly export
   writes the same files; do not hand-edit files behind a running server.

## Worked example: add a third demo format

To add a third creator's demo format, for example `demo-de/reel`, copy the nearest demo format and
change its creator and taste. The complete set of files is:

1. Add `demo-de` to `creators` in `demo/cutwright.workspace.yaml` (for a new creator).
2. Create `demo/formats/demo-de/reel/preset.yaml`:

   ```yaml
   # Demo creator preset for the German-speaking reel host.
   # Every value that differs from base/reel has a comment saying why; any key
   # not written here is inherited from the base preset unchanged.
   version: 1
   extends: base/reel

   creator:
     # Folder name under formats/ and the id the editor uses as demo-de/reel.
     id: demo-de
     # Viewer-facing name, written in the creator's language.
     display_name: Demo German Host
     # Social handle without the leading at sign.
     handle: demo_de

   language:
     # Non-base overrides: base/reel is Persian-first, while this host writes
     # German UI text and uses Latin digits in captions and cards.
     ui: de
     digits: latin
     # Latin terms stay as written, matching the base preset.
     latin_terms: latin
   ```

3. Create `demo/formats/demo-de/reel/playbook.md` with the seven reel station headings
   (`script`, `takes`, `rough-cut`, `look`, `captions`, `graphics-sound`, `final`), at least
   one rule per heading, and `(source: ...)` on every rule. Reuse the rules in
   `demo/formats/demo-en/reel/playbook.md` for a working start and replace them with the new
   creator's taste.
4. Create `demo/formats/demo-de/reel/rubric.md` with one `## <station>` section per reel station,
   copying `demo/formats/demo-en/reel/rubric.md` as a start.
5. Optionally add `demo/formats/demo-de/reel/golden.yaml` as a YAML list of approved edits with a
   `why` line each, and `demo/formats/demo-de/reel/examples/` with short text extracts.

Then prove it:

```bash
node scripts/test-playbooks.mjs --dir demo
./packages/cli/bin/cutwright import --formats demo --dry-run --json
```

The shape check prints `0 errors`, and the dry run lists `demo-de/reel` with action `created` and
findings `[]`. To check lint and explanation, materialize the demo workspace and lint it:

```bash
./packages/cli/bin/cutwright init <new-dir> --demo --json
./packages/cli/bin/cutwright lint <new-dir> --json
./packages/cli/bin/cutwright preset explain demo-de/reel --workspace <new-dir> --json
```

Lint reports no findings and `preset explain` lists the effective keys with origins. A new kind
cannot be added to the three kinds; a new format always uses one creator slug and one of `reel`,
`story` or `youtube`.

## Let the taste loop improve the format

Formats learn from real edits in the factory. No agent edits a format directly; every change goes
through a proposal with evidence, a replay test and the owner's yes.

1. **Feedback events.** Every note, direct change, redo and approval on a station becomes a
   feedback event: format, station, frame range, topic, text, the spec diff the agent made in
   response, and whether that revision was approved next. People write notes and direct changes
   in the app; each one is recorded automatically. Notes are the main source of format taste.
2. **Learning pass.** A scheduled job runs weekly, or after 20 new open feedback events for one
   format. The learning agent reads the format's open events, its preset, playbook and rejected
   proposals, groups repeated notes and writes proposals. Each proposal is one of: `preset` (a
   value change), `playbook` (a new, edited or removed rule), `golden` (a golden example),
   `skill` (a station skill change), `judge-rubric`, `block-request` (a new or changed block) or
   `engine-issue`. Every proposal carries the evidence event ids it rests on. Ideas already in the
   format or already rejected are not proposed again.
3. **Replay test.** For a preset, playbook or skill proposal, the server re-runs the affected
   station's agent on the last approved edits of that format (default 5), once with the proposal
   and once without. It compares both drafts with what the approver approved: cut points in frames
   off, caption text edit distance, take-pick agreement and a pairwise judge preference. A
   proposal is shown to the owner with those numbers.
4. **The owner decides.** In the app's Proposals page the owner approves, rejects with a reason or
   asks for a change. Approval writes a new format version whose reason names the proposal id and
   its evidence. Rejection stores the reason so the idea is not proposed again. Nothing changes a
   format without the owner's yes.
5. **Engine issues go to the engine loop.** An `engine-issue` proposal becomes an issue event for
   triage and the normal Cutwright fix flow, not a format change. A person still decides the issue
   verdict.

To add a golden edit by hand in an exported workspace, add its entry to `golden.yaml` and import
the folder again; the import writes a new version. In server mode, use the format page or an
approved `golden` proposal instead. Export the version back to files so the workspace stays in
step with the database.

## Finding codes and fixes

| Code       | Meaning                                                               | Fix                                                                                      |
| ---------- | --------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| `CR-E9637` | Invalid format import: folder name, preset, creator id or golden list | Rename the folder to a safe slug and kind; fix the preset; write `golden.yaml` as a list |
| `CR-E9638` | Playbook or rubric shape error                                        | Add the missing station section; add `(source: ...)` to every rule; fix the rubric       |

`cutwright import --formats --dry-run` reports every problem at once with file, line and fix hint.
Fix all of them and rerun; an error finding blocks the entire import.

## Checklist

- The folder is `formats/<creator>/<kind>/` with a safe creator slug and a kind of `reel`, `story`
  or `youtube`.
- `preset.yaml` or the workspace `presets/<creator>/<kind>.yaml` sets `version: 1`,
  `extends: base/<kind>` and `creator.id` equal to the creator folder, and comments every
  non-base value.
- `playbook.md` has one section per station on the station line, sourced rules, and no other
  level-2 headings besides stations and `## rubric`.
- `rubric.md` has one non-empty section per station, or the playbook has a matching `## rubric`.
- `golden.yaml`, when present, is a YAML list with a why line per entry; `examples/` holds small
  text extracts only.
- The format is generic: no real person, company, creator, host, private path or secret appears
  in it. No media, render or cache enters git. No em dash or en dash appears in user-visible text.
- `node scripts/test-playbooks.mjs --dir <dir>`, `cutwright import --formats <dir> --dry-run`,
  `cutwright lint <workspace>` and `cutwright preset explain <creator>/<kind>` are clean before the
  format is loaded.
