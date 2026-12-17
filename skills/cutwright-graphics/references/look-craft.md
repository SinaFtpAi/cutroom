# Look and motion craft

Back to [the graphics skill](../SKILL.md).

This reference is generic craft that holds for any Cutwright format. The format playbook sets the creator's taste (palette, density, layout, sizes, what may appear on screen); read it first. When a playbook rule conflicts with a guard, fix the data; never talk around a guard.

## Restraint and selection

- Default to no graphic. The face, the hands and the spoken idea carry the reel; a graphic must earn its screen time.
- **Select, don't illustrate.** Draw costs, changes, comparisons, structure or feelings. Never illustrate every noun: no code editor, terminal, session chip or fake file because a word was spoken. If a graphic explains something the sentence already says clearly, delete it (2026-11-27).
- Density, duration and the allowed graphic types belong to the format playbook. A common starting point is 5 to 6 graphic moments per minute at most, each 1.5 to 3.5 seconds, with the face clear most of the time; a dense band format may instead ask for motion on every spoken phrase (2026-11-27). Follow the playbook, not the default.
- One picture or idea per block: no numbered labels unless the playbook asks, every line needs a clear subject, and no earlier line repeats (2026-10-27).
- Animation cards do not need text; captions already carry the words. Use text on a card only when it adds meaning or the UI itself is the action (2026-10-28).
- **Be concrete.** When a reference to an earlier reel or a spoken tool matters, show the real cover image or asset through a media variable and name the specific tool the speaker named (2026-11-27). Never fake code, invented artifacts or invented numbers.
- A long stretch of one object gets a callback move or state change instead of one small plan page running for six seconds (2026-11-16).
- The series or format look is a base, not the whole edit. A new device is shown to the owner as a few stills or a 10 s test first and kept only after a yes (2026-11-27). Never ship an untested device into a final while the owner is away. "Use your own imagination" means new motion and graphics inside the format and palette, never a new format; unused layouts stay unused (2026-11-27).

## Face, hands and layout

- Never cover the face or gesturing hands. A card under the chin fails when the hands gesture; put placement on the wall above the head or inside the panel the layout gives (2026-11-14). Placement choices are format taste; the guard is clearance.
- The middle 60 percent of a 1080 px frame (x 216 to 864) is the face zone. An object to the right of the head starts at x 866 or more. Give a sheet its real width and check clearance with numbers, not by eye (2026-10-22).
- Keep the chosen camera layout. Switching from a split layout to a full-frame face can move the face by hundreds of pixels; put the graphic in the face panel or card instead of moving the layout (2026-11-06).
- Clamp room and wall objects to the visible top of a zoomed frame (`O * (z - 1) / z`, where `O` is the frame origin) and measure ink with `alphaextract` (threshold 13) before placing words near edges (2026-10-21).
- For a band drawn on a 960 px zone and scaled 1.12 about (540, 420), keep scene content inside x 96 to 984 so scaled edges stay clear. Check edges on a full-size band crop, not a 360 px sheet (2026-11-16).
- Measure placement on the actual frame, not a remembered offset: a fingertip label uses the fingertip position on that gesture frame, never an old pixel offset reused across shots (2026-11-06). A room tag at head-top plus 430 px landed on a hand while plus 290 px cleared it; check hands on a full-resolution crop (2026-10-22).
- Confirm gestures on a frame sheet before anchoring a graphic: the fastest optical-flow frame can pick up a small chest movement, not the gesture (2026-11-11).

## Typography and contrast

- Judge type at phone size. Small labels and thin nodes vanish: a generic floor is about 36 px for tray or label type and 20 px for nodes and strokes; exact sizes are format taste. Render stills at 360 px wide before a full render (2026-11-27).
- Never ship a graphic not judged at 360 px wide. Subtle depth and faint effects read as low quality at phone size, while bold readable type reads as premium (2026-10-21). Check hand and text clearance on 2x crops, not only 540 px stills (2026-10-21).
- Avoid monospace panels and terminal windows as a default look; use them only when the format playbook asks or the real UI is the subject (2026-10-21).
- Measure Persian and Latin widths, and long mixed lines, in headless Chrome with `getBoundingClientRect` after `document.fonts.load`, against the card padding at the real font size. A line that fits by guessing can overflow by tens of pixels (2026-10-21, 2026-10-22). Overflow is `CR-E7501`.
- Persian ink sits about 0.5 em below the CSS row centre. Place rows from measured ink on the alpha plane, not from the box centre (2026-10-22). Follow [the captions skill](../../cutwright-captions/SKILL.md) for ZWNJ, digits and bidi order.
- Bright walls eat light or accent-coloured text. Keep contrast against the real background: darken the background through the matte for the moment, or use a tone-map fill where bright background pixels turn ink, built from a clean matte plate (2026-10-22). The built-in pack has no tone-map block yet; author one through `cutwright-blocks` or choose placement and ink that read on the frame.
- Wall type must be sharp, bold, whole and coloured for the background; a blurred wall word read as barely visible at phone size (2026-10-22). Never put a number or word behind or on a room object; it reads as a mistake, not depth (2026-11-27).
- No emoji, and no em dash or en dash in user-visible text (`CR-E5202`). Keep cities, prices and numbers out unless a source or the speaker provides them.

## Colour and surface

- The format's `graphics.palette` is the single source of colour tokens, read from `window.__CUTWRIGHT__.palette` or set in a block's colour variables. Do not scatter ad-hoc hex colours through cues or blocks.
- A client's or creator's reel takes the look of its trade and subject, not a generic dark UI. Put the palette in one place; if brand colours are unknown, say the palette is a guess in the hand-off (2026-11-27).
- Graphics are flat and crisp 2D by default: no pseudo-3D boxes, painted shading, yaw drift, depth tricks or blur masquerading as depth (2026-11-27, 2026-12-08). A playbook may explicitly allow a real modelled prop; show it as a still or 10 s test first.
- No type painted on or behind a room object, no prop running off the band edge, and no small monospace labels on props (2026-12-08). A logo or prop behind the head appears on the word that names it and leaves at the cut; never park it across face shots (2026-11-11).
- Never let a `full` layer replace a talking face mid-sentence for a graphic; one layout holds for the reel unless the playbook changes it on a cut (2026-11-27).

## Motion

- **One thing moves at a time.** Rank motion: hero gets the boldest, slowest, most eased move; support gives way with a smaller, faster move; texture stays quiet. If two elements compete for the eye, demote one (motion art direction).
- Keep one motion language per format: one easing family, one base timing unit, one transition family. Use at most two eases (an in and an out); justify a third. Cutwright's `smooth` spring is critically damped and settles without overshoot; avoid bounce for serious content and use it only when the playbook asks.
- Materialize with opacity, a clearing blur and scale 0.96 to 1 together over 6 to 10 frames, and leave in about 8 frames. Keep a slow drift or tilt so nothing looks frozen, but keep one element moving at a time (EDITING_PLAYBOOK section 2).
- Pick the easing for the read. Good easings ease out for entrances and ease in-out for transitions between visible states. A GSAP `power1.in` fade sits near full opacity for most of its window; use `power1.inOut` when the fade should read across the window (2026-10-22). With the Cutwright runtime, `EASINGS.easeInOut` or a sampled `cubicBezier` curve does the same job.
- Put a drop shadow on animated text as `text-shadow`, or on a wrapper, when a GSAP `filter` tween is involved: a filter tween replaces the CSS `filter` on the element and the shadow vanishes (2026-10-21).
- For sprite or stepped artwork, sprite frames may run on twos, but positions, squash and rotation tween at the timeline rate with named eases and anticipation, overshoot and settle keys where the playbook allows (2026-10-27).
- Clear the outgoing element before a new label moves through its space: leave about 7 frames after a title clears before the next move starts (2026-11-27). Do not stack two moves on one element without a rest.
- Format energy sets the scale. A kinetic band format may need larger shapes and thicker lines, something moving in every frame, a hero number slam in about 5 frames with no bounce plus a quiet sound, a colour flood on a turn, a slow band push, no empty band at a cut and no hold over 6 frames (2026-11-11, 2026-11-27). A calm format holds still and lets the face carry. Do not mix both paces in one piece without a reason.
- The band push runs per line in the engine so a face punch does not snap the graphic; do not add a second push per cue (2026-11-17).

## Geometry and overlap discipline

- Zero-overlap geometry: no placeholder box intersects a revealed number, no column label switches while the old bar is still up, and no merging chips scramble overlapping letters (2026-11-27).
- Verify each revealed state and every changed scene, not only the final resting frame. A scene's container changes size on the cut frame, not by growing over its contents (2026-11-19).
- Check the final cut pairs `f-1` and `f` at every shot change where a graphic enters, leaves or changes state, especially when a cue is anchored near a cut (2026-11-19).
- `blocks check` maps HyperFrames layout, contrast and motion findings with their `Fix:` line. Page audits report `CR-E7501` overflow, `CR-E7502` safe zone, `CR-E7503` contrast, `CR-E7504` Persian order, `CR-E7505` caption overlap and `CR-E7506` missing font. Fix the block, cue or preset, then rerun.

## Review checklist

- Every cue has a reason; no moment illustrates a noun or duplicates the caption.
- Face and hands are clear; placement is measured on the actual frame and inside the safe zone.
- Type is readable at 360 px wide; mixed Persian and Latin lines fit the real font metrics and read in order.
- Palette comes from the format; surfaces are flat and crisp; wall type reads sharp and bold against the real background.
- One thing moves at a time, with critically damped no-bounce motion unless the playbook asks otherwise; no frozen page and no empty band at a cut.
- No overlap in any revealed state; cut pairs `f-1` and `f` are checked.
- Checks are clean and no guard was weakened; a new device has the owner's yes.
