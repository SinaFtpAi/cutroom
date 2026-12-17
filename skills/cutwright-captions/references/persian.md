# Persian and right-to-left text in Cutwright

Back to [the captions skill](../SKILL.md).

Cutwright treats Persian and right-to-left text as a first-class case (constitution C8). The text helpers in `@cutwright/text` and the guards in `cutwright lint`, `cutwright check` and `cutwright qa` enforce the mechanical rules. This reference lists them in the order you meet them while writing or fixing caption and on-screen text.

## Orthography

- Write Persian letters, not Arabic lookalikes: Persian yeh `ی` (U+06CC) and kaf `ک` (U+06A9). Cutwright folds Arabic yeh `ي` and kaf `ك` during normalisation, but author the Persian forms in overrides and text.
- Keep ZWNJ (U+200C, نیم‌فاصله) exactly where Persian spelling needs it: `می‌شود` not `می شود`, `کتاب‌ها` not `کتاب ها`, `بزرگ‌تر`, `خانه‌ام`, `به‌عنوان`. Normalisation always keeps ZWNJ because removing it changes spelling. Never letter-space Persian text, which breaks letter joining, and never fake bold or italic.
- Use Persian digits `۰۱۲۳۴۵۶۷۸۹` when the preset sets `language.digits: persian`, and Latin digits when it sets `latin`. Cutwright converts digits outside protected Latin terms and version numbers; it never emits Arabic-Indic digits `٤٥٦`.
- Persian punctuation is `،` `؛` `؟` and `«گیومه»`: no space before, one space after. Do not use em dash or en dash in user-visible text; use a comma, colon, space or plain hyphen (`CR-E5202`).
- Keep the speaker's actual words and register. Captions are what was said, not a formal rewrite, translation or summary.
- Where you control the wording, lead a Persian sentence, bullet or caption with a Persian word rather than a Latin one. A Persian line that opens with Latin text can flip direction in contexts outside the caption block, and it reads better in right-to-left layout.

## Digits, numbers and thousands separators

- Never put a thousands separator inside a Persian number (`CR-E5201`). Write four-digit numbers without one: `۱۴۰۰`, not `۱٬۴۰۰` and not `1,400` in Persian text. The Persian separator and the grouped form came out reversed in a rendered caption (`۴۰۰,۱`), so check every number in the final at full size, not only on stills (2026-11-27).
- During digit conversion Cutwright drops a comma or U+066C between unprotected digits, because Persian numbers are written without a separator. Authored override text is still linted, so write the separator-free form yourself.
- Keep Latin terms as Latin (`language.latin_terms: latin`). Digits glued to a Latin letter (`SQLite3`, `4K`) and a version number directly after a Latin word (`Windows 11`, `Python 3.12`) stay Latin. A quantity after a Latin word (`Docker 1,000 کاربر دارد`) is a quantity, so conversion turns its digits Persian and drops the grouping separator.
- Do not convert or localise Latin product names, commands or version numbers; do not add a Persian suffix with a space where a ZWNJ attaches it.

## Mixed Persian and Latin runs

- A Persian caption line reads right to left, so every maximal Latin sequence (Latin words, spaces and Latin punctuation or digits between them) must travel as one isolated left-to-right run. Two neighbouring Latin words split into separate elements read reversed (`hard code` becomes `code hard`); keep the whole sequence in one run and check the rendered order at phone width (2026-11-06).
- Cutwright builds runs with `bidiRuns` and renders them with `captionLinesToHtml`: each line carries `dir="rtl"` and each Latin run is one `<bdi dir="ltr">`. The ASS engine uses Unicode direction isolates (LRI/PDI) and Encoding -1 for auto base direction. Use these helpers or the built-in caption blocks; do not write one element per Latin word yourself.
- Highlights stay inside the run. A highlight on one word of a Latin run (`skill Superpowers`, only `Superpowers` coloured) must remain spans inside the single `<bdi dir="ltr">`; splitting the run into two elements lets the RTL line reorder and glue the words (`Superpowersskill`). `CR-W5203` warns when a highlight covers only part of a Latin run because of that failure mode (2026-11-16).
- A Persian suffix attached to a Latin word stays outside the Latin run, beside its own word: `agent plan‌ت` puts `ت` by `plan`, not by `agent`. Cutwright starts a new run at a Latin word with an attached Persian suffix (direct letter, after ZWNJ, or after tatweel), and an explicit RLM (U+200F) forces a break between two Latin words that must stay separate. The case `یه agent plan‌ت رو` must not be one run, or the suffix lands beside the wrong word; break it with an RLM in the caption text (2026-11-06, 2026-11-16).
- Verify mixed lines on pixels, not by eye alone: render a 2x crop at phone width, and when a style changes, colour the first and last word differently and confirm their order in the rendered frame.

## Rendered checks and engine details

- `CR-E7504` (Persian caption run order is wrong) fails `cutwright check` when a rendered RTL line does not isolate its Latin runs. The fix is a block or render path that emits `dir="rtl"` lines with one isolated `dir="ltr"` run per Latin sequence, not changing the text.
- In the ASS (`libass`) path, auto base direction is Encoding -1 on every Persian style. Encoding 1 lays out a colour-split Persian line left to right; if a custom ASS style changes it, colour the first and last word differently and confirm the first word's x sits right of the box centre on the rendered file (2026-12-09). The ASS generator strips trailing neutral punctuation by default because libass places it on the wrong side in an RTL line; keep internal commas and question marks. Take caption times from speech islands on the final audio when transcript phrase times compress a long line into a short window (2026-12-09).
- `CR-E7501` (text overflows its box), `CR-E7502` (element leaves the safe zone), `CR-E7503` (caption contrast is too low), `CR-E7505` (caption boxes overlap) and `CR-E7506` (page font missing) are layout and font guards on rendered pages. Fix the preset, style, block or font setup, not the rendered pixels.
- Vazirmatn and the other pinned caption fonts load from `assets/fonts/` (SIL OFL). Run `bash setup.sh` when that folder is empty, and never replace a font with a system fallback to pass a check.

## Checklist before render

- Every on-screen word traces to what the speaker said or a source fact, and no cut removed word is captioned.
- Persian letters, ZWNJ, digits, punctuation and thousands separators follow the rules above.
- Every Latin sequence stays one isolated run, with highlights as spans inside it and suffixes beside their own word.
- Mixed lines read in the intended order at phone width and on a 2x crop; every number is checked at full size in the final.
- `cutwright lint`, `cutwright check` and `cutwright qa` report no error findings, and no style or font guard was weakened.
