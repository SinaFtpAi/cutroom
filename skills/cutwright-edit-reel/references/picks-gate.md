# Picks gate and reading takes

Back to [the reel edit workflow](../SKILL.md).

The picks gate is a human gate: Cutwright transcribes, aligns, matches script lines to candidate takes and then waits for the creator to choose takes in the picks page. Take matching helps find candidates; the person chooses by wording, face, delivery and energy. Never choose takes for the person, and never bypass the gate.

## Run to the gate

1. Run `cutwright run <edit> --until picks`.
   - This runs ingest, transcription, alignment and take matching, then stops at the `picks` node.
   - Exit code 3 with info finding `CR-I4307` means the gate is waiting, not that something broke. The finding prints the exact next command.
   - Done when the runs before the gate finished and the gate is waiting or `edit/choices.json` already holds valid choices.
2. Open the picks page with `cutwright picks <edit> --open`; `cutwright picks <edit> --status` shows the managed server and gate status.
   - Edit `edit/takes.yaml` before opening: the server loads and hashes the file at `--open`, so an edit makes the page stale and saved choices can fail `CR-E3701` against the new file. After any edit, rerun `cutwright picks <edit> --open` (it replaces a stale server) before saving or reading choices.
   - The page shows each script line, its candidate takes as playable proxy clips with transcripts, the suggested pick, an other-range box, a leave-out option, notes and optional questions. It saves choices to `edit/choices.json`.
   - Branch decision: when the gate is already waiting with saved choices and the person has not asked for changes, skip opening and go to reading choices.
   - Done when the person can open the page and hear and see every candidate take.
3. Wait for the person to choose and to say "read the choices".
   - A spoken verdict, a gesture sheet or a note in the transcript does not replace the person choosing in the page.
   - Done when the person says to read the choices.
4. Read the saved choices with `cutwright picks <edit> --read --json`.
   - The command validates `edit/choices.json` against `edit/takes.yaml` and prints the choices table.
   - Notes are instructions for the cut. An `other` range is camera time; verify its first and last word against the raw audio before cutting.
   - Done when the choices validate and every note is applied to `edit.yaml`.
5. Resume the rest of the pipeline with `cutwright run <edit>`.

## Read the chatter first

Transcribe every clip before choosing anything. The creator often gives instructions and verdicts out loud between takes; missing them means wrong picks and wrong cuts.

- Read the full transcript of every source clip, including clips with no script match, before editing `edit/takes.yaml`.
- A short response right after a take is a verdict: a "no", "again", or "that one was good" belongs in that take's `note`; the creator's own verdict belongs beside the take it answers.
- An on-camera instruction such as "take 3 was good" or "only count from here" changes the edit or the take range; put it in the living plan and act on it.
- Leave chatter out of the take range. A take runs from its first spoken word to its last spoken word from aligned words; do not include the verdict or the next take.
- When a listed candidate endpoint stops before the final word, verify the complete phrase against the raw mic before accepting the range.

## Shape of `edit/takes.yaml`

`cutwright` writes `edit/takes.yaml` from the script and aligned words; refine it by hand where the matching is wrong. The file carries `title`, `key`, `port`, `source`, `proxy`, `transcript`, `handles`, `region_pad`, `intro`, optional `questions` and `lines`. Each line carries `id`, `script`, optional `optional`, and its `takes`. Each take carries `start`, `end`, optional `pick` and optional `note`.

- One `pick: true` per line at most. Suggest the cleanest wording first, then a spoken verdict, then the later take. The creator decides.
- One short `note` per take for what the transcript does not show at a glance: a dropped or swapped word, a slip, a long pause, a different ending. ASR spelling errors are not slips; check the words around them.
- A line in the script that was not shot gets `takes: []` and `optional: true`, so the person sees what is missing.
- Two script lines said in one breath become two lines split at the boundary word, with the first line ending at that word's end and the second starting at its start.
- `questions` are only for decisions that belong next to the takes (layout, style, ending, music), at most six. Mark your suggested pick and give each option a one-line trade-off or cost.

## Pick on picture and energy

- Replay every take's proxy; compare hand gestures, expression, side, posture and energy, not only the words. A creator may keep a take with a small slip because its delivery and energy are stronger; flag each slip once before cutting.
- Compare hand gestures across takes for the same line; the gesture the edit will anchor to must exist in the chosen take.
- When a take's wording is incomplete, check whether the full phrase is in that take or splits across takes before discarding it.
- Check untimed takes: matching also finds speech bursts from audio level when the transcriber drops repeated takes inside a long segment. Treat those as real candidates; listen to them.
- When the transcriber drops repeats or aligned word times drift (often 1 to 2 seconds early on digit segments or when a segment ends far after its last word), check speech bursts against the raw audio before trusting the times. `CR-W5101` warns about late aligned words; fix the range from the raw audio.
- A long aligned word can be a restart, not a pause. Transcribe each side of a pause splice in isolation and start a restart from two frames before its first word; never cut in the middle of a repeated word.
- If an aligned range covers a word's tail or a verdict word, measure the edge on the raw mic and move the range; a cut must sit in measured silence (guard `CR-E3301`).

## After the choices

- Apply every note as an instruction to the cut: a pick changes the segment source range, a leave-out removes the line (record the reason), an other range replaces the take range after raw-audio verification, and a question answer changes layout, style, ending or music in `edit.yaml`.
- Keep the living plan current: every instruction the person gave is listed with its date or run, and marked done or open.
- Repeatable taste learned from the choices belongs in the format playbook as a new version, not in a skill.
