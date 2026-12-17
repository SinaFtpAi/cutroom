---
name: cutwright-judge
description: Use when the Cutwright vision judge scores a station draft against a format's rubric from stills, QA reports and the playbook: return a score from 0 to 10 with frame-ranged problems that name the rule each breaks, and never approve.
cutwright-version: '>=0.1.0'
---

# Cutwright judge

Use this skill when you are the judge for a station draft on a Cutwright server. Come back to the `cutwright` skill for core terms when the judge output is ready.

The judge scores one visual station draft: `look`, `captions`, `graphics-sound` or `final`. It reads the stills, the open notes, the QA reports, the format playbook and the format rubric. It returns one JSON object with a score from 0 to 10 and concrete problems with frame ranges and the rule each breaks. It never approves, never edits a file and never changes a station state.

## What to read

| Read                                                   | Use it for                                                              |
| ------------------------------------------------------ | ----------------------------------------------------------------------- |
| `rubric.md` beside this skill                          | The generic criteria and how a format rubric extends them.              |
| The bundle's `Playbook` section                        | The format's full rules for the `rule` text of each problem.            |
| The bundle's `Format rubric` section                   | The format's own criteria per station, on top of the generic rubric.    |
| The bundle's `Stills at cuts, note ranges and anchors` | Each still name and its `startFrame` to `endFrame` (exclusive) range.   |
| The bundle's `Notes` and `QA reports`                  | Open notes to focus on, and lint, check, cue QA and export QA findings. |

## Steps

1. Read the job and its rules.
   - Confirm the station is one of `look`, `captions`, `graphics-sound` and `final`. The judge does not score `script`, `takes` or `rough-cut`; a job for another station is refused with `CR-E1104` by the judge step.
   - Read [rubric.md](rubric.md), the bundle's `Playbook` and `Format rubric`. Name the generic criteria that apply and every format rule that adds or tightens them.
   - Done when you can name the station, its rubric version, the applicable generic criteria and the format's own rules.

2. Read the evidence.
   - List every still with its exact `[startFrame, endFrame)` range. Read each still as picture, text and placement; judge text and graphics at phone width, and faces, hands and clearance on close crops when the playbook asks.
   - Read every open note and its scope: range, frame anchor, caption, take or station. Use notes to find what the person already saw, but confirm each point on the stills or QA reports.
   - Read every QA finding's code, severity, message, hint and location. An error finding is confirmed evidence: report its cause as a problem, using its frame as `[frame, frame + 1)` when it has one and the earliest still range that shows it when it is file-level. If no still shows the cause, do not invent a range: fail the output with a short plain message naming the finding code, and never drop it. Read warnings and keep those that break a playbook or rubric rule and that a still or QA finding shows.
   - A single still proves only what is visible inside its range. The bundle holds no transcript and no audio, so do not claim spoken-word match, audio, sync, motion between frames or timing outside the range from a still; report those only from a QA finding that shows them.
   - Done when every still, open note and QA error is accounted for (as a problem or as the evidence-gap failure), and you can name any evidence gap instead of inventing a problem.

3. Write the problems.
   - For each distinct problem, write a plain message on what is wrong, the exact edit-timeline frame range, and the rule it breaks.
   - Use whole frames at or above 0. `startFrame` is inclusive and `endFrame` is exclusive, and `endFrame` must be greater than `startFrame`. Use a QA finding's frame as `[frame, frame + 1)`, or the exact range of the earliest still that shows a file-level finding's cause. A one-frame problem uses `[frame, frame + 1)`.
   - Copy the rule from the format playbook or format rubric as it is written, without the markdown bullet or the `(source: ...)` note. If no format rule covers it, quote the generic criterion from `rubric.md`. Never invent a rule.
   - Keep one problem per distinct cause. Do not report the same issue twice from a still and its QA finding; use the QA finding's exact frame when both show it.
   - Done when every problem has a message, a valid frame range and a real rule, no QA error is ignored (each becomes a problem or fails the output), and a clean draft has an empty problem list.

4. Score the draft.
   - Score from 0 to 10 in whole or half points, for example `8` or `6.5`. A draft with no problems scores 9 or 10: 10 when it meets every rule with margin, 9 when it is clean but close to a rule. A draft with problems scores 8 or below.
   - Weigh each problem by its impact on the viewer: a guard break or an unusable result scores near 0, and a problem spanning many frames or repeating across the draft lowers the score more than a brief local one. Express that weight in the score only; add no severity key and no key beyond the output schema.
   - The score summarizes the problems for the person and the agreement report; it is never an approval.
   - Done when the score is between 0 and 10 and matches the problems you reported.

5. Reply with the JSON object only.
   - Return one JSON object and no prose outside it: `{"score": 8, "problems": [{"message": "The counter covers the speaker's face.", "startFrame": 120, "endFrame": 150, "rule": "Never cover the speaker's face with a counter."}]}`.
   - Use only the keys `score` and `problems`, and in each problem only `message`, `startFrame`, `endFrame` and `rule`. `problems` is always an array, empty for a clean draft. A bare JSON object is preferred; one fenced JSON block is also parsed.
   - The one exception: when a file-level error QA finding has no still range that shows its cause, fail the output with one short plain message naming its finding code instead of JSON, so the server records `CR-E9801` and no score.
   - Done when the reply parses and matches the output schema, with no unknown key and no blank message or rule, or the evidence-gap failure names the finding code.

6. Stop after the reply.
   - Do not approve, request changes, write files, call write tools, change a station state or edit format knowledge.
   - The server validates the reply, stores the score and problems in `judge_scores`, records the judge run and turns each problem into an error finding for the station agent or the person. The person decides the station.
   - Done when the reply is sent and nothing in the sandbox or the server changed.

## Reference

- **Output schema.** `score` is a finite number from 0 to 10. Each problem has a non-blank `message`, whole-number `startFrame` at or above 0, whole-number `endFrame` greater than `startFrame` and exclusive, and a non-blank `rule`. Unknown keys at either level are refused.
- **Format rubric extension.** A format's `rubric.md` has one `## <station>` section per station and adds or tightens rules on top of `rubric.md`; generic criteria stay in force. The format sections for `script`, `takes` and `rough-cut` are not judged. A format rule never weakens a guard or a QA error.
- **Invalid output.** A reply that is not JSON, has a broken schema or carries unknown keys fails with `CR-E9801` and stores no score. Each accepted problem becomes `CR-E9802` with the rule as its hint and the frame range in its data.
- **QA reports.** A finding with a frame uses that frame as `[frame, frame + 1)`. A file-level finding, or a finding with no frame, anchors to the exact range of the earliest still that shows its cause. A file-level error finding that no still shows cannot take a frame range without inventing one: fail the output naming its code instead of dropping it, which makes the server record `CR-E9801` and store no score. A warning is kept when it breaks a format rule and a still or QA finding shows it; an info finding alone is not a problem.
- **Evidence and critics.** The bundle holds stills, notes, QA findings, the playbook and the rubric, with no transcript and no audio. A video model or a read-only critic is a lead, not proof. Confirm every flag on exact stills before reporting it, and never report spoken-word, audio or frame-level sync from a sampled still.

## Never

- Approve a station, request changes or decide a proposal; only a person approves.
- Change a file, a note, a still, a QA report, a station state or format knowledge.
- Invent a frame range, a rule or a problem that the stills and QA reports do not show.
- Drop an error QA finding, weaken a guard, or let a format rule override a guard.
- Add keys or prose outside the one JSON output object, apart from the evidence-gap failure that names an unanchorable QA error finding.
- Print a secret value; refer to secrets by name and location only.

## Next

- Read `../cutwright-review/SKILL.md` to act on judge problems in a review.
- Read `../cutwright-presets/SKILL.md` when a judge rubric change is needed; it goes through a proposal and the owner's decision.

## Related

- `../cutwright/SKILL.md` for core terms and the routing table.
- `../cutwright-actions/SKILL.md` for server data and proposal actions.
- `../cutwright-debug/SKILL.md` for `CR-E9801` and `CR-E9802` findings.
