# Chapters and the thumbnail

Reference for `cutwright-edit-youtube`, generated from the live schemas, the
base YouTube preset, the chapter and thumbnail nodes and their tests.

## Edit keys

- `kind: youtube` selects the long-form 16:9 path and is the only kind that
  allows `chapters`.
- `chapters`: non-empty list of `{title, at}`. `at` is output-timeline seconds
  (not source seconds); the first entry starts at `0` and starts strictly
  increase. The chapter ends at the next start, and the last ends at video end.
- `export` names the `youtube` profile or a preset profile whose format
  `export` is `youtube`.

## Preset keys

- `format.width`, `format.height`, `format.fps`: the base YouTube preset uses
  1920x1080 at 30 fps.
- `graphics.safe_zone: youtube`: 16:9 safe margins for cues and captions.
- `youtube.chapters_enabled` (default `true`): when true, compile requires a
  valid chapter list and the encode tail runs the `chapters` node.
- `youtube.thumbnail_width` (default `1280`), `youtube.thumbnail_height`
  (default `720`): exact PNG size; the frame is scaled to fit and padded.
- `youtube.thumbnail_at_s` (default `0`): output-timeline second converted to
  the nearest whole frame for the `thumbnail` node.

## Guards and hints

- `CR-E3003`: the chapter list is empty, a title is blank, the first chapter
  does not start at frame 0, starts do not strictly increase, or a start lies
  at or beyond the video end. Fix the chapter list in `edit.yaml`; never drop
  guards or disable chapters just to pass.
- `CR-E1104`: an invalid kind, export or preset value; use the values the
  schema and `preset explain` report.
- `CR-E3301`: a cut edge did not land in measured silence; move the segment
  edge into the silence, and let `cut.chapter_gap_s` set the longer chapter
  beat.

## Rough-cut and final facts

- The rough-cut station shows the chapter list in order at their starts so a
  reviewer can check topic changes before the final render.
- The final station shows the thumbnail asset produced from the finished video
  at `thumbnail_at_s`; check framing, faces and legibility before approval.
- The encoded video carries chapter metadata; the chapters node also stamps a
  JSON list with YouTube description timestamps.
- `chapters` and `thumbnail` outputs are written by temp sibling rename, so an
  interrupted run leaves no partial output under the final name.
