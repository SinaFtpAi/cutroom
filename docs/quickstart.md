# Quickstart: a clean machine to a first story

This guide takes a Linux machine from a fresh Cutwright checkout to a rendered
and checked first story. It uses one placeholder creator id, `alex`; replace
it with any valid lowercase creator id.

## 1. Prepare the checkout

Cutwright runs on Ubuntu Linux (including WSL2 Ubuntu). From the root of a
Cutwright checkout, run the one-command setup:

```bash
bash setup.sh
./packages/cli/bin/cutwright doctor
```

`setup.sh` checks the required tools, asks before installing any missing
tool, installs the JavaScript and Python dependencies, and fetches the
pinned caption fonts with SHA-256 verification. It never installs anything
silently. See [setup](setup.md) for the exact tool minimums, install hints and
troubleshooting.

`cutwright doctor` reports every tool, the headless browser, fonts, the
memory-cap mechanism, free disk space, lock directories and optional GPU
support. A missing GPU is a warning, not a failure: Cutwright falls back to the
CPU. If the report names a project-local dependency or font, run:

```bash
./packages/cli/bin/cutwright doctor --fix
```

The fix command prints system install commands for you to run yourself and
never runs them. Keep the binary path in a variable so the later commands
work from any folder:

```bash
export CUTWRIGHT_CLI="$PWD/packages/cli/bin/cutwright"
```

## 2. Create a workspace and a story edit

A workspace is one folder holding `cutwright.workspace.yaml`, its presets,
blocks, creators and edits. Create one and scaffold a story inside it:

```bash
export WS="$HOME/cutwright-workspaces/first"
"$CUTWRIGHT_CLI" init "$WS"
"$CUTWRIGHT_CLI" --workspace "$WS" new story alex first-story
```

`init` writes `cutwright.workspace.yaml` plus the `presets/` and `blocks/`
folders. `new story` creates:

- `presets/alex/story.yaml`, which extends the built-in `base/story` preset
  and carries the creator id `alex`;
- `creators/alex/stories/first-story/edit.yaml`, `script.yaml`, and the
  `footage/`, `edit/`, `renders/` and `audio/` folders.

It never overwrites an existing edit or preset.

## 3. Add footage and the script

The scaffolded `edit.yaml` expects the footage at
`footage/first-story.mov`. Put your video there, replacing the example path
if you use another file name:

```bash
cd "$WS/creators/alex/stories/first-story"
cp /path/to/your-shot.mov footage/first-story.mov
```

Replace the placeholder line in `script.yaml` with the spoken lines of the
story. Then open `edit.yaml` and check that every `segments` entry fits the
footage: `in` and `out` are source times in seconds, and the starter segment
runs from `0.0` to `3.0`. The starter `export` list contains `story`.

The edit spec may use any key in the [edit spec reference](reference/spec.md).
To see the resolved preset values, including anything inherited from
`base/story`, run:

```bash
"$CUTWRIGHT_CLI" preset explain alex/story
```

## 4. Check before rendering

Run lint on the edit folder:

```bash
"$CUTWRIGHT_CLI" lint .
```

Lint reports every problem at once as a finding with a code, location and
fix hint. Fix the error findings until lint is clean; the [finding
reference](reference/findings.md) explains every code. To see the work a run
would do without starting it, run:

```bash
"$CUTWRIGHT_CLI" plan .
```

`plan` prints the edit path and one line per node with its id and kind.
Add `--explain` to print each node's cache decision. `plan` does not read
previous run state, so every node reports that it has no cached result.

## 5. Render and check the story

Run the pipeline:

```bash
"$CUTWRIGHT_CLI" run .
```

`run` executes the plan under the machine locks and memory caps, and prints
the plan summary before any node starts: nodes to run, cached count,
estimated time and estimated disk from the source footage. The first run
renders every node; later runs reuse cached results and resume after an
interruption. When the
final video node finishes, `run` publishes it under
`renders/generations/<generation-id>/final.mp4` and updates
`renders/current.json`, then prints the final video path.

Check the published final:

```bash
"$CUTWRIGHT_CLI" qa .
```

`qa .` checks the current final against the preset's width, height, frame
rate and loudness target. A passing check prints `PASS` and the file path; a
failed check prints the failed checks and returns findings with fix hints.

## Next

- To make a reel instead, use `new reel alex <slug>`; the reel template adds
  `takes: {from: auto}` and the reel preset runs the full station list.
- Read the [workstation runbook](runbook.md) before running heavy jobs on a
  shared machine.
- Use the [glossary](glossary.md) for the shared words and the [preset
  reference](reference/preset.md) when you change preset values.
