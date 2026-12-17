# Generic Cutroom judge rubric

The judge scores one station draft against a format's rubric, playbook and
evidence. This file holds the generic criteria every format starts from.
The four judged stations are `look`, `captions`, `graphics-sound` and
`final`.

## How a format rubric extends this one

A format's `rubric.md` extends this file with its own taste:

- Keep one `## <station>` section for every station on the format's line,
  using the station names exactly. The format shape check requires one
  non-empty section per station.
- In a judged station's section, add or tighten rules for that format.
  Write each rule as one checkable line, and mirror the playbook rule it
  came from. The generic criteria stay in force beside the format rules,
  so a format section may repeat a generic criterion to stay readable.
- A format rule may narrow a generic criterion for that format. It never
  weakens a guard, a lint finding or a QA error finding. When a format rule
  conflicts with a guard, the guard wins and the draft reports the
  conflict.
- Sections for `script`, `takes` and `rough-cut` belong to the format
  shape and guide station agents. The judge does not score them; it only
  scores the four judged stations.

## How to score

- Return a score from 0 to 10. A draft with no problem scores 10; each
  problem lowers the score with its severity and the span it covers. A
  draft that breaks a guard or cannot be used scores near 0.
- Report every real problem as an item with a message, a frame range and
  the playbook or rubric rule it breaks. Prefer a few precise problems
  over one vague complaint.
- A score never approves a draft. Only a person approves a station. The
  problems are the actionable result; the score summarizes them for the
  person and the agreement report.

## look

- Skin tones stay natural across the draft.
- Brightness and white balance match between shots from the same take.
- Framing stays steady, keeps the head and face in frame, and shows no
  jump or flicker the playbook forbids.

## captions

- Captions match the spoken words, not the written script.
- Caption groups break at phrase ends and read at a glance at phone width.
- Captions stay inside the safe zone and clear the speaker's face.
- At most one key word or number is highlighted per caption group.
- Persian text keeps correct ZWNJ and Persian digits, with no thousands
  separator inside a number, and Latin runs stay whole.

## graphics-sound

- Only one graphic idea runs at a time.
- Each graphic sits on the word or beat it explains and stays long enough
  to read.
- Graphics and text stay inside the safe zone and clear the face.
- Music stays under the voice, ducks or fades where the format asks, and
  never hides a spoken word.

## final

- The opening and last frames are clean, with no black or frozen frame the
  guard forbids.
- Every caption, graphic and cover keeps the safe zone at phone and grid
  sizes.
- The draft still makes sense with the sound off and matches the format's
  playbook for the final station.

## Evidence limits

The judge scores what the stills and QA reports show. A still proves
picture, text, contrast, framing and placement inside its frame range. A
still does not prove audio, sync, motion between frames or timing outside
its range; use a QA report or the matching still range for those, and do
not invent a problem the evidence cannot show. A guard or error QA finding
is confirmed evidence and is never dropped.
