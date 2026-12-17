---
name: cutwright-captions
description: Use when writing, fixing or checking captions or any on-screen text in Cutwright, in any language. Covers what may appear on screen, caption text and overrides, chunking, timing, highlights and the text, check and QA findings; read references/persian.md for Persian and right-to-left rules.
cutwright-version: '>=0.1.0'
---

# Cutwright captions

Use this skill when an edit's captions or on-screen text need work. Come back to the `cutwright` skill for core terms and the rest of the pack when the job is done or moves to another area.

Captions are what the speaker actually said, timed to the aligned words. The format playbook holds the creator's taste for style, highlight colours, density and what may appear on screen. This skill holds generic craft and the guards that apply to every format.

## What to read

| Read                                                             | Use it for                                                                                                     |
| ---------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| [references/persian.md](references/persian.md)                   | Persian and right-to-left rules: ZWNJ, letters, digits, punctuation, Latin runs, suffixes and rendered checks. |
| `cutwright schema edit` and `cutwright schema preset`            | The exact keys for `captions.overrides` and the preset `captions` section.                                     |
| `formats/<creator>/<kind>/playbook.md`                           | The format's taste rules for the caption style, highlights and on-screen text.                                 |
| `cutwright preset explain <creator>/<kind> --key captions.words` | The effective caption values and the layer that set each one.                                                  |

## Live commands

These commands read schemas and example edits and change no files. Run them from `examples/` (or prefix paths with `examples/` from the repo root).

```bash
cutwright schema edit
cutwright schema preset
cutwright lint reel-min
cutwright lint story-min
```

## Steps

1. Read the live truth and the format's taste.
   - Read the edit's `captions.overrides`, the resolved preset caption values (`engine`, `style`, `font`, `weight`, `words`, `position`, `highlights`), the preset digit style (`language.digits`) and the format playbook's caption rules.
   - Keep captions clear of the face inside the format's caption zone, keep graphics above them, and keep a word plain in the caption when a block already shows it as a headline (2026-11-27). The format playbook sets the exact zone and values.
   - Treat the playbook as the creator's taste and this skill as generic craft and guards. A guard or finding wins over taste; when a playbook rule conflicts with a guard, fix the data and report the conflict.
   - Done when you can name the caption engine, style, word range, position settings, highlight swatches, digit style and the playbook rules for this edit.

2. Check that on-screen text is what was said.
   - Captions and cards use only words the speaker actually said, on their speech, or facts present in the brief and sources. Never add a fact, number, price, city, name or artifact the speaker did not say. Keep emoji out of caption and on-screen text unless the format playbook asks for them.
   - Read the aligned transcript and the chatter, not only the written script. The speaker does not say script lines exactly as written (2026-10-21), and on-screen text that adds facts becomes invented content (2026-11-16).
   - Word membership follows the shrunk speech times the cut used, not original word midpoints. A word cut out is not captioned, and word counts before and after a rebuild must match (2026-10-21).
   - Done when every on-screen word traces to spoken words or a source fact, and no word removed by the cut remains.

3. Let chunking and timing follow the preset and the cut.
   - Automatic grouping runs a dynamic program per segment over the preset `captions.words` range (3 to 5 words in the base reel preset) and follows only that word range; automatic groups carry no highlights. Deliberate overrides in step 4 control multi-word terms and highlighted phrases. Greedy chunking leaves one-word groups, so prefer the automatic grouping or a deliberate override, and fail a bad group rather than accepting it (2026-10-21).
   - A group never crosses a cut. Times are integer frames: starts round up and ends down so a caption cannot leak across a cut (2026-11-06). Judge the on-screen span, first word start to the group's real end including the tail and the next group's start, not single word spans (2026-10-21).
   - Inspect the final at `f-1` and `f` on both sides of every take boundary to catch a one-frame caption flash (2026-11-06).
   - Done when every group sits inside one segment, stays near the preset word range and has no frame overlap, and any multi-word term or highlighted phrase is kept whole in a deliberate override.

4. Fix text with `captions.overrides`.
   - Add `captions.overrides.<segmentId>` as an ordered list of groups shaped `[wordCount, displayText]` or `[wordCount, displayText, { highlight: { "<phrase>": <swatch> } }]`. Word counts must add up to the segment's aligned word count and each group needs at least one word (`CR-E5301`, raised by the captions node during `cutwright run`, not by `cutwright lint`).
   - Override text is shown verbatim after Persian normalisation and digit conversion, so write the spelling you want: keep ZWNJ, use Persian letters, follow `language.digits`, and keep Latin terms as Latin. Never put a thousands separator inside a Persian number (`CR-E5201`); write four-digit numbers without one, such as ۱۴۰۰ not ۱٬۴۰۰, and check every number in the final at full size (2026-11-27).
   - No em dash or en dash in caption or on-screen text (`CR-E5202`); use a comma, colon, space or plain hyphen.
   - Each highlight phrase must occur in its group text (`CR-E5301`). Highlight only what the format playbook says to highlight, and keep a highlighted phrase inside its group text. In a Latin run, keep the whole run together and colour spans inside it; a highlight covering only part of a Latin run raises the warning `CR-W5203` as a reminder not to emit separate elements (2026-11-16).
   - Done when every override's word counts add up to the segment's aligned word count, every group has at least one word, every highlight phrase appears in its group text (verified against the aligned transcript), `cutwright lint <path> --json` exits 0 with no error findings, and every override reads naturally at phone width.

5. Keep every language and mixed line in the right order.
   - Follow [references/persian.md](references/persian.md) for every Persian or mixed line.
   - Cutwright renders each RTL line with `dir="rtl"` and each Latin run as one isolated LTR run (`bidiRuns`, `captionLinesToHtml`); the ASS engine uses auto base direction and direction isolates. Built-in caption blocks do this for you; custom HTML or ASS must match it. Never split a Latin run into separate elements or colour runs in a way that reorders the words (2026-11-06, 2026-11-16).
   - Check the rendered order at phone width and on a 2x crop of every mixed line, and check every number at full size in the final, not only on stills (2026-11-06, 2026-11-27).
   - Done when Persian, mixed and numeric lines read in the intended order on rendered frames.

6. Run the guards before render and after.
   - `cutwright lint <path> --json` catches text problems before heavy work: `CR-E5201` thousands separator in a Persian number, `CR-E5202` em or en dash, and `CR-W5203` highlight splits a Latin run. Lint does not check override word counts or highlight phrases; the captions node raises `CR-E5301` during `cutwright run` for a zero-word group, a count mismatch or a missing highlight phrase, so verify those against the aligned transcript in step 4.
   - `cutwright check <path> --json` runs the page audits: `CR-E7501` text overflows its box, `CR-E7502` element leaves the safe zone, `CR-E7503` caption contrast is too low, `CR-E7504` Persian caption run order is wrong, `CR-E7505` caption boxes overlap, `CR-E7506` page font is missing.
   - `cutwright qa <path> --json` checks the finished export. `cutwright stills <path> --at cut --at 0.5 --json` captures stills for the visual checks in steps 2 and 5.
   - Fix the source text, override, preset value or block, then rerun from the affected node. Never patch rendered output or suppress a finding. Read `docs/findings/<code>.md` or use `cutwright-debug` when the fix is unclear.
   - Done when lint, check and qa report no error findings and the stills pass steps 2 to 5.

7. On a server, change captions through the registry.
   - Use `fix-caption-word`, `merge-captions` and `split-caption` through `cutwright-actions`, or fix `edit.yaml` on a local workspace. A one-chunk change saves a new version and re-renders only its frame range; a person approves every station and an agent never approves.
   - The actions return different fields: `fix-caption-word` returns `{stationId, target, versionId}`, `merge-captions` returns `{stationId, captionId}` and `split-caption` returns `{stationId, captionIds}`. None returns a frame range; check the action state and the station or action rows for the changed caption and frame range.
   - Done when the action result matches the action's fields, the action and station state show the change on the intended caption and frame range, and no station was approved by an agent.

## Reference

- **Engines.** The preset `captions.engine` picks `hyperframes` (caption blocks under `blocks/captions/`: `band`, `highlight`, `karaoke-box`, `pop`, `bold-stack`, `minimal` and `story`) or `libass` (ASS burn-in, auto base direction and trailing neutral punctuation stripped by default). Change the preset for a format-wide choice, never one line's engine.
- **Highlights.** Preset `captions.highlights` names the colour swatches (`bad`, `safe`, `blue`, `brand`); a highlight in an override names the phrase and one swatch. The playbook decides which words earn a highlight.
- **Style and placement.** `captions.style`, `font`, `weight`, `words` and `position` are preset data. Fix layout through the preset or block, not by editing rendered text. `captions.position` accepts only whole-number `marginV`, `marginL`, `marginR` (0 or more) and `alignment` (1 to 9); compile refuses other keys, and the libass style consumes them, while HyperFrames caption blocks take their layout from the block. Leave exact values to the format's taste.
- **Server actions.** `fix-caption-word` takes `{stationId, caption, text}`, `merge-captions` takes `{stationId, captions: [first, second]}`, and `split-caption` takes `{stationId, caption, frame}`. Run them through the same action registry as every other server change.

## Never

- Invent on-screen text, facts, numbers, prices, names or artifacts the speaker did not say and no source supports.
- Put an em dash or en dash in caption or on-screen text; use a comma, colon, space or plain hyphen.
- Put a thousands separator inside a Persian number.
- Split a Latin run into separate elements or let a highlight break its order; keep one run and colour spans inside it.
- Change a preset threshold, block or check to pass a finding; fix the data or cause and report it.
- Edit rendered caption files, `captions.json` or ASS output by hand; change the edit spec or preset instead.
- Print a secret value; refer to secrets by name and location only.

## Next

- Read `../cutwright-graphics/SKILL.md` for cards, title cues and motion text placed by blocks.
- Read `../cutwright-review/SKILL.md` for stills, review pages and acting on notes about captions.

## Related

- `../cutwright/SKILL.md` for core terms and the command map.
- `../cutwright-edit-reel/SKILL.md` and `../cutwright-edit-story/SKILL.md` for the edit flows that own caption overrides in context.
- `../cutwright-spec/SKILL.md` for `edit.yaml` keys and `../cutwright-presets/SKILL.md` for caption preset values.
- `../cutwright-debug/SKILL.md` for finding codes and failed commands.
