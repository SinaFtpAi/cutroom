# Cut craft for reels

Back to [the reel edit workflow](../SKILL.md).

These rules are generic craft: they hold for every creator. The format playbook adds the creator's taste for palette, type, density, length, hook shape and what may appear on screen. Guards in `cutwright lint`, `cutwright check` and `cutwright qa` enforce the mechanical parts; this reference tells you what the guards cannot see.

## Start from the footage and the brief

- Read every clip, including clips with no transcript, and open every screen, prop and shot at full size before planning. The best beat is often already on the monitor with no added text.
- Start from approved formats and a real decision, observable consequence or measured result. Use the researched reference and the current brief, not an old heuristic. Open on one particular scene, state the problem or promise early, and give the viewer something to predict or check.
- Build the arc at breath points: keep the incident, examples, reasoning and landing. Keep one example through all the beats instead of a flat line-by-line reading of the script.
- Close every open loop in the same reel; vary the retention device across a batch of reels.
- After an answer lands, raise the next concrete question and give the measured answer before a sequel tease.
- One idea per reel. The feeling sets the length for a mood reel: do not force a shorter duration; hold each action through its landing. For a spoken reel, use the format's length target and the current brief, not an old heuristic. Do not speed up a build or a light change to fit a duration.
- The main model does the edit itself: frame picks, cut list, grade, beat grid, mix and review. Delegate only mechanical chores with exact specs. Nothing reaches the creator before the quality gate.
- Handing an edit to another agent means one brief run end to end with every decision up front and exact pick rules.
- Keep a living plan file beside the edit: every instruction the person gives is added the moment they say it, and checked before each planning or revision step.

## Every cut needs a reason

Before choosing a shot, write why it follows the last one. A shot that only fills time is cut.

- Cause and effect: from the person at work to the screen they see, or to the reaction.
- Cut on action: cut while the hand, body or object is moving, with the motion going the same way on screen.
- Eye line: the look leads to the next subject.
- Cut into a close-up on the hand's movement; find the movement frames in both shots first.
- Match direction and screen speed across the cut. Never join near-identical framings.
- Start each shot after anything that repeats or contradicts the shot before (a second lock screen clock, a repeated posture, a prop in the wrong hand).
- A shot from behind followed by a front close-up in another posture reads as a jump; cut screen-to-screen to the face, or give the change a reason.
- Two different takes never meet at the same zoom and layout. Every take change is a deliberate punch, a layout change or a graphic wipe.
- Cut a line that restates the one before it. Pauses read as thinking; short gaps read as certainty.
- A repeated line lands as a cut, never as a drifting stack of floating repeats.
- Tightening: cut dead time inside a long held action with a punch in on the cut frame only. Check the action still lands and that later beats (a drop, reveal or turn) did not move unintentionally.
- End shots before clutter enters frame (a mop, bucket, cable or passer-by); do not rely on a crop to hold clutter out through a whip.
- Solve a continuity break with the matching take or a mirrored profile shot. Check hands, ears, sides, clothing and props across every cut.

## Cuts, silence and pauses

- Cut edges sit in measured silence on the raw mic, never on transcript times alone: no clipped onset or tail, no breath, click or verdict word across a join, and short fades at every join (guard `CR-E3301`).
- Set each segment's `expect` range and the preset cut handles (`cut.handle_in_s`, `cut.handle_out_s`) from measured silence (guard `CR-E3201`). Check speech bursts against the raw audio wherever the transcript is uncertain.
- When a speaker turns or laughs after a line, cut on the last word plus 1 to 2 frames; check character through the cut. A hook held 8 frames too long can catch the speaker turning back; check the last word plus 2 to 4 frames on `f-1` and `f`.
- Never fill a pause with held or cloned frames or digital silence: take pauses from the speaker's own footage and room tone. Cover every splice with an alternating punch: every jump cut inside a line changes the zoom.
- A long aligned word is a restart, not a pause. Transcribe each side of the pause splice in isolation and play the restart whole from two frames before its first word; never cut in the middle of a repeated word.
- A word stays or goes by the same shrunk speech times the cut used, not its original midpoint. Check word counts in and out of the cut match.
- Find exact frames on numbered sheets, coarse then single frame, and check every in and out on one sheet before building. Frame numbers start at zero; when making a sheet with ffmpeg, seek to frame/fps minus a little so the sheet shows the intended frame.

## Camera, zoom and speed

- Hard cuts only. No animated camera move at or between cuts: no scale kick, blur mask or zoom glide before a cut.
- Change zoom on the cut frame only. Use three zoom levels at most from the preset; do not zoom back out mid thought; no blur transitions.
- Drift linearly from the take start; a slow drift zoom-in while the speaker talks is fine.
- Punches are hard cuts on the stressed word and only upward (closer) inside a line.
- Describe camera moves in plain words ("cut to a closer framing", "slow push in"), not jargon.
- A crop so tight the face leaves the frame loses the action. Keep the eyes or glasses edge and the hand in the action in frame; the reframe guard `CR-W3601` protects the face zone.
- Do not fake a speed change with dropped, held or blended frames. The generic cut path has no retime node; cut on action instead, and record a retime wish as an issue.
- For a music-led cut, fit the beat grid of the section actually used and find the bar's "one" from its accents; never cut to a tempo guess. Cut on one accent only and check cuts within one frame of an onset.
- Accelerate into each cut on a bar and ease out after it. Give a long stretch of one object a callback move rather than one small page for six seconds.

## Opening, ending and loop

- The hook must read at 360 px wide on its first frame. Put the strongest visual and any hook text there; no fade up from black on a short that leaks its first frame.
- Open on a particular scene, problem or promise, not on a greeting, title or install steps.
- End on the action the opening shows with a hard cut; a fade out or held wide kills the loop.
- End the last shot before clutter enters and cut into motion.
- If the format playbook defines a hook shape, CTA or sign-off, follow it; do not add one it does not ask for.

## What on-screen text may say

- Captions are what was actually said, timed to speech. Build them from aligned transcript words, never from the written script; the speaker does not say lines exactly as written.
- On-screen text uses only words the speaker said or facts present in the brief and sources. Never invent a fact, number, price, city, name or artifact. If the speaker says a price or number, show that value as said; never add one they did not say.
- No emoji, em dashes or en dashes in caption or on-screen text (guard `CR-E5202`). Write Persian four-digit numbers without the thousands separator (guard `CR-E5201`).
- Caption chunks stay 3 to 5 words by the preset, keeping a multi-word term in one chunk. `CR-E5301` pins a caption override to the segment's word count; count words from the aligned transcript, not the script.
- Follow the `cutwright-captions` skill for Persian, RTL, mixed Latin runs, ZWNJ and digit rules, and `cutwright-graphics` for cue placement and blocks.
- A caption and a cue never leak across a cut: caption starts round up and ends down to frames, and cue anchors resolve to integer frames.
- Judge screen text at full size before using a shot. An angled monitor filmed at high ISO blooms and tilts unreadable; use a clean screen recording or a shot straight on. Judge every graphic and hook at phone width and on 2x crops for hand clearance.

## Before showing a draft

- Inspect `f-1` and `f` on both sides of every cut and shot change on the assembled timeline, not standalone renders; check take boundaries for a one-frame flash. Review close frame sequences around each action and cut before sending.
- Run the sound-off, eyes-closed test on the first 3 s and each graphic moment: picture and text alone say the idea; voice alone says the same idea.
- Watch the final once on a phone with sound. Act on the format's quality checklist and on person notes tied to frames.
- Keep the living plan current and close every item before handoff.
