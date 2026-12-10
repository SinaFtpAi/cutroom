# takepick

takepick helps you choose the takes of a reel. Every line of the script gets its takes as short
preview clips, each with its transcript text. You pick one take per line in a local page, and the
page saves your choices to a file that the edit can read.

## Setup

1. Install the tool once: `cd system/tools/takepick && uv sync`.
2. Make sure `ffmpeg` and `ffprobe` are on the PATH.
3. Make a proxy of the footage by hand. It is a small copy with audio, saved at the path that
   `proxy:` names in takes.yaml. For 9:16 phone footage, run this from the reel folder:

   ```
   ffmpeg -i footage/CLIP.MOV -vf "scale=540:960" -c:v libx264 -preset veryfast -crf 26 -c:a aac -b:a 128k tmp/take-choice/proxy.mp4
   ```

4. Get a transcribe or align JSON of the footage with word times, and point `transcript:` at it.
5. Write the reel's `edit/takes.yaml` (see below), then run `build --clips`.

The page loads the Vazirmatn font from Google Fonts. Without internet it still works, with a
fallback font.

## The takes.yaml file

The file sits in the reel's `edit` folder. Paths in it are relative to the reel folder, the parent
of `edit`. Every field is checked when the file is read, and an error names the field that is
wrong.

```yaml
title: "Sepehr reel 02, the even alleys"   # page title and header
key: sepehr-02                             # names the browser draft, letters, digits and -
port: 8768                                 # the local port, 1024 to 65535
source: footage/ERNI7780.MOV               # shown in the intro only
proxy: tmp/take-choice/proxy.mp4           # the proxy from setup step 3
transcript: transcripts/ERNI7780.json      # the transcript from setup step 4
handles: 0.4                               # optional, seconds added before and after a take
region_pad: 2.0                            # optional, seconds around all takes of a line
intro: "What the owner should do."         # shown above the lines
questions:                                 # optional
  - id: layout
    text: "Which layout for the graphics?"
    multi: false                           # true gives checkboxes
    options:                               # at least 2
      - {id: split, label: "Graphic on top", note: "optional", pick: true}
      - {id: full, label: "Full frame"}
lines:
  - id: "1"                                # letters and digits, unique
    script: "the line as written"
    optional: false                        # optional, shows an "optional" tag
    takes:                                 # may be empty when the line is not in the footage
      - {start: 12.30, end: 15.80}
      - {start: 20.10, end: 24.00, pick: true, note: "short fact"}
```

Each take has a start and an end in camera seconds, with start before end. A line can have only
one take with `pick: true`, which is Claude's suggestion. A question with `multi: false` can have
only one picked option. A take cannot end after the end of the proxy.

## Commands

Run these from the tool folder, `system/tools/takepick`, with `uv run takepick`. The
takes.yaml path can be absolute or relative to the current folder.

- `build <takes.yaml>` writes the manifest and `edit/picks.html`.
  - `--clips` also renders every missing preview clip and poster. Files that already exist are
    skipped, and each line is reported when its clips are ready.
  - `--prune` deletes clip files that match the clip names but that the current manifest does not
    use. Other files in the clips folder are never touched.
- `serve <takes.yaml>` starts the page on `127.0.0.1` at the port in the file, and prints the
  address to open. It needs the proxy and the transcript, not the clips. Stop it with Ctrl+C.
- `read <takes.yaml>` prints the saved choices as a table, one row per line in file order, then one
  row per question. Without saved choices it prints `no choices saved yet` and exits with 1.

## choices.json

Saving on the page writes `edit/choices.json`, replacing the file each time. It holds one entry per
line and one per question:

- `take` means one of the takes, with its number and its start and end.
- `other` means a range that you typed, which must lie inside the proxy.
- `skip` means the line is left out.

Every entry also has a note. The server checks the whole object against the manifest before it
saves, so a choice can only point at a take or range that exists. The page keeps a draft in the
browser until you save, so a closed tab does not lose your work.

## Files

- `pyproject.toml`: the package, its dependencies and the test settings.
- `src/takepick/config.py`: reads and validates takes.yaml.
- `src/takepick/manifest.py`: builds the manifest, the transcript excerpts and the clip names.
- `src/takepick/clips.py`: renders clips and posters with ffmpeg, and prunes old clips.
- `src/takepick/page.py`: writes `edit/picks.html`.
- `src/takepick/choices.py`: validates, saves and prints the choices.
- `src/takepick/server.py`: the local server for the page, the clips and the choices.
- `src/takepick/cli.py`: the `build`, `serve` and `read` commands.
- `src/takepick/page/picks.js` and `picks.css`: the page.
- `tests/test_takepick.py`: the tests. They do not start ffmpeg or use the network.
- The generated files are `<reel>/tmp/take-choice/manifest.json`, the clips in
  `<reel>/tmp/take-choice/clips/`, `<reel>/edit/picks.html` and `<reel>/edit/choices.json`.
