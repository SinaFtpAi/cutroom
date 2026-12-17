# Generic Cutwright judge rubric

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

- Return a score from 0 to 10 in whole or half points. A draft with no
  problems scores 9 or 10: 10 when it meets every rule with margin, 9
  when it is clean but close to a rule. A draft with problems scores 8 or
  below.
- Weigh each problem by its impact on the viewer: a guard break or an
  unusable draft scores near 0, and a problem that covers many frames or
  repeats across the draft lowers the score more than a brief local one.
  Weight problems in the score only; the output has no severity field.
- Report every real problem as an item with a message, a frame range and
  the playbook or rubric rule it breaks. Prefer a few precise problems
  over one vague complaint.
- A score never approves a draft. Only a person approves a station. The
  problems are the actionable result; the score summarizes them for the
  person and the agreement report.

## look

- Skin tones stay natural across the draft.
- Brightness and white balance match between shots from the same take.
- Framing keeps the head and face in frame; a jump, flicker or unsteady
  framing is reported only from a QA finding that shows it.

## captions

- Caption text is whole, unclipped and readable where a still shows it;
  the bundle carries no transcript or audio, so spoken-word match is not
  scored.
- Caption groups break at phrase ends and read at a glance at phone width.
- Captions stay inside the safe zone and clear the speaker's face.
- At most one key word or number is highlighted per caption group.
- Persian text keeps correct ZWNJ, uses the preset's digit style, has no
  thousands separator inside a Persian number, and isolates each Latin run
  as one LTR run.

## graphics-sound

- Only one graphic idea runs at a time.
- Each graphic sits on the word or beat it explains and stays long enough
  to read.
- Graphics and text stay inside the safe zone and clear the face.
- Music stays under the voice, ducks or fades where the format asks, and
  never hides a spoken word; the bundle has no audio, so report this only
  from a QA finding that shows it.

## final

- The opening and last frames are clean, with no black or frozen frame the
  guard forbids.
- Every caption, graphic and cover keeps the safe zone at phone and grid
  sizes.
- The draft still makes sense with the sound off and matches the format's
  playbook for the final station.

## Evidence limits

The judge scores what the stills, notes and QA reports show. The bundle
holds no transcript and no audio, so the judge cannot check whether a
caption matches the spoken words or report a spoken-word mismatch. A
still proves picture, text, contrast, framing and placement inside its
frame range, not audio, sync, motion between frames or timing outside its
range; report those only from a QA finding that shows them, and do not
invent a problem the evidence cannot show. A guard or error QA finding is
confirmed evidence and is never dropped: anchor a finding with a frame to
`[frame, frame + 1)`, and anchor a file-level finding to the exact range
of the earliest still that shows its cause. A file-level error finding
that no still shows cannot take a frame range without inventing one; fail
the output naming its code so the server records `CR-E9801` instead of a
score.
