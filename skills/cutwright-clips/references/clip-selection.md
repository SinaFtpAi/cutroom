# Clip selection reference

Reference for `cutwright-clips`, drawn from the clip finder tool, the
`clips` node and the `make-clips` builder contracts.

## What the finder reads

- An aligned transcript (`words` asset) with word text, start and end seconds
  and alignment confidence. Words with confidence below the alignment gate
  make a window ineligible instead of producing a badly timed clip.
- An optional face-track or shot JSON with classified visual spans. Without
  classified spans every candidate is marked `editor-override-needed` for a
  manual crop check.
- The frame rate of the long edit, used to derive `startFrame` and `endFrame`;
  source edges themselves stay in seconds and are converted to frames once by
  the edit compiler.

## How candidates are chosen

- Words are grouped into sentences on sentence-ending punctuation across Latin
  and Persian scripts. Candidate windows are contiguous sentence windows that
  fit inside the requested duration window.
- Each window is scored from 0 to 1 on five parts: hook strength of the opening
  sentence, how well the window stands alone, speech density, payoff in the
  closing sentence, and alignment clarity. The weighted total and the hook
  component are emitted with a readable `reason` string listing the parts.
- Cut edges are padded outside the first and last boundary words into the gap
  so an edge never lands inside a word. Windows below the minimum score are
  dropped, and the rest are accepted greedily by descending score while
  skipping overlaps. The result is at most `topN` non-overlapping candidates.
- `minDurationSeconds` must be strictly below `maxDurationSeconds`; defaults are
  25 to 50 seconds, `topN` 3 and `minScore` 0.5.

## Candidate manifest fields

| Field                        | Meaning                                                                      |
| ---------------------------- | ---------------------------------------------------------------------------- |
| `id`                         | Candidate id such as `short-01`.                                             |
| `startSeconds`, `endSeconds` | Padded source-time bounds of the clip.                                       |
| `durationSeconds`            | Length inside the accepted window.                                           |
| `startFrame`, `endFrame`     | Bounds at the finder's frame rate.                                           |
| `score`, `hookScore`         | Five-part rubric total and hook component, 0 to 1.                           |
| `hookWindow`                 | Opening sentence bounds when scored.                                         |
| `safeZone9x16`               | 1080x1920 canvas, reserved top and bottom bands, crop and manual-check flag. |
| `reason`                     | Readable score breakdown such as `hook=0.95, standalone=0.90`.               |
| `result`                     | Finder selection state; chosen candidates carry `selected`.                  |
| `text`                       | Spoken words inside the window.                                              |
| `segmentIndices`             | Transcript segment indexes the window covers.                                |
| `selectedCrop`               | Chosen crop mode or `editor-override-needed`.                                |
| `sentences`                  | Ordered sentence spans with start, end and text.                             |

## Crop choices

- `face-track 9:16`: a talking-head window with enough face coverage; keep the
  face and hands inside the vertical safe zone and above the reserved bottom
  band.
- Full-frame fit: a screen or B-roll window with little talking-head coverage;
  fit the picture to the vertical canvas without cutting off text.
- `editor-override-needed`: no classified visual spans or an uncertain window;
  a person confirms the crop before the clip is cut.

## Making clip reels

- When a task supplies an aligned transcript fixture and no clip command or
  `make-clips` action exists, write the candidate manifest `clip-candidates.json`
  and the chosen `clips/<candidate-id>/edit.yaml` directly from this contract;
  record the missing command with `cutwright report missing`.
- The `make-clips` builder takes the chosen candidates and the long edit's
  preset, source id and source media path.
- It builds one reel edit per candidate: segments are the candidate's sentence
  spans in order, or one segment over the candidate range when sentences are
  absent; the title is the opening sentence.
- Every built edit is parsed with the edit schema and records the entry station
  as station 2 (`takes`). The clip range, hook and crop are already decided
  upstream, so the reel skips the script station.
- Choices must be non-empty, have unique ids, nonnegative positive ranges,
  non-overlapping candidates and sentences inside their candidate (within the
  finder's 0.001 second rounding tolerance); otherwise the builder refuses with
  `CR-E4307`.

## Common fixes

- `CR-E4307`: fix the duration window, chosen candidate ids, ranges, sentence
  spans, preset or source fields, then build again.
- `CR-E2110`: wire the aligned transcript asset to the finder; there is no
  fallback transcript.
- `CR-E2001` / `CR-E2002`: read the process output or timeout in the finding
  data, fix the failing tool input, or split a very long transcript run.
