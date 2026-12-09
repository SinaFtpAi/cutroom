# Cutroom testing

Five kinds of tests. A task names which kinds it adds; a phase gate runs all of them.

## 1. Unit tests
- vitest per package (`packages/<p>/test/*.test.ts`), pytest per Python tool (`py/tools/<t>/tests`).
- Test-first: the task report shows the failing run before the passing one.
- Coverage floor (enforced in CI from P1; `bridge` enforced from P2.06): `schema`, `core`, `text`, `bridge` 95% lines and 90% branches; other
  packages 85% lines. Coverage is a floor, not a goal: a test must assert behaviour, not only execute lines.
- Property tests (fast-check) for: time conversions and rounding, preset merge, caption chunking, cut gap rules, cache
  key canonicalisation, timeline invariants (no overlaps in a track, nested durations).

## 2. Contract tests
- TS zod schema JSON vs pydantic JSON Schema for every Python node (P2.06).
- CLI `--json` envelopes validate against the `Envelope` schema for every command.
- `.otio` exports load in OpenTimelineIO's Python reader (a pinned `opentimelineio` in the Python test env).
- HyperFrames: every built-in block passes `hyperframes lint` and Cutroom's `blocks lint`.

## 3. Golden tests (deterministic outputs)
- Synthetic media made by ffmpeg in `tests/fixtures/media/make.sh` (committed script, outputs gitignored and
  regenerated in CI): test patterns with burnt frame numbers, a sine tone with measured silences, a clap track at
  known frames, a fake talking head (a moving ellipse) with a known matte.
- Golden stills in `tests/golden/<suite>/*.png` (small, under 200 KB each) compared with the frame comparator
  (port of `compare_frames.py`): exact for deterministic CPU paths, PSNR >= 45 dB for browser paths. Updating a
  golden needs `--update-golden` and a ledger line saying why.
- Audio goldens compare loudness, peak, and onset frames, not bytes.

## 4. Persian corpus (C8)
`tests/fixtures/persian/corpus.yaml` lines, each rendered in every caption style and both caption engines, with
golden stills and a DOM order check:
- plain Persian; ZWNJ words (می‌خواهم، نسخه‌ی); Arabic yeh and kaf input normalised; Persian digits (۱۴۰۰) and Latin
  digits; a number with a thousands separator (must be a lint error); Latin terms inside Persian («hard code»,
  «skill Superpowers» with one word highlighted); Persian suffix after a Latin word (Dockerـه style); emoji after
  Persian text; trailing punctuation (؟ ! .); an em dash and an en dash (must be lint errors); a two-line wrap at reel
  width.

## 5. Real-world tests (run on the GPU PC; tag `@real`, `pnpm test:real`)
Fixtures live under `$CUTROOM_FIXTURES` (default `/home/sina/projects/studio`), listed in `fixtures.manifest.yaml`
with SHA-256 (task P0.08 writes it). Never copied into the repo. Each real test writes its outputs to
`~/.cache/cutroom/real/<test>/` and a short report.

| Id | Fixture | What it proves | Pass when |
|---|---|---|---|
| RW-1 | Sina reel 15 (`creators/sina/reels/15-twenty-times-faster`) | full reel path: migrate, choices, cut, base, matte, captions, series blocks, sound, export | export QA pass; duration within 1 frame of the old variant B cut; cue QA pass; loudness -14 ± 0.5; 12 stills at cuts reviewed by the root against the old final (layer order, framing, captions) |
| RW-2 | Sina reel 14 | second series reel, two variants (cut-a, cut-b) | same as RW-1 for both variants |
| RW-3 | Sina reel 11 | Apple Log night grade | face luma in preset range on 5 key frames; no clipped highlights on the face |
| RW-4 | Sina reel 06 | matte behind the person, bench scenes, music beat grid | stills show graphics behind head and hands; beat period fit within 1 ms of the recorded fit |
| RW-5 | Sina reel 10 | old cut format migration | `cutroom migrate` then `lint` clean; render passes export QA |
| RW-6 | a Sina reel picked by the root that no task used | generalisation | spec written by a fresh worker with skills only (Usability below) passes export QA |
| RW-7 | Siavash story 01 (only if its footage is on the run machine; otherwise a story cut from reel 15's footage) | story path, no GPU (`CUTROOM_NO_GPU=1`) | export QA pass; captions golden check; card timing within 1 frame |
| RW-8 | 30 minutes of mixed reels | stability | `cutroom run` on 3 edits in a row under memory caps; no leak above caps; resume after a forced kill |

## 6. Usability test (the point of the project)
A fresh Muse Ember worker gets only: the workspace, a reel's footage and script, the Cutroom skills, and the task
"edit this reel to the creator's preset". It may not read Cutroom source. Measure and record in the phase report:
- lines it wrote (target: edit spec under 200 lines, zero code files);
- commands it ran and findings it hit; every finding it could not fix from the hint is a bug to file;
- time to a passing export QA.
Pass: zero code files, spec under 200 lines, export QA pass, and no finding whose hint failed it.

## 7. Phase gates (root runs these itself; never accepts a lead's output)

| Phase | Gate |
|---|---|
| P0 | `./setup.sh` on a clean checkout; `bash setup.sh --check-only --json` green; CI script runs |
| P1 | all unit, property and P1 contract tests (OTIO + CLI envelopes); coverage floors (except `bridge` until P2.06); `cutroom doctor` (stub); `lint` budget; invalid fixtures give expected codes |
| P2 | bridge contract tests and coverage floor; machine-guard tests; doctor real; ingest of every real fixture |
| P3 | story goldens; RW-7 (export QA verified via Studio `export_qa.py` until P6 TS parity) |
| P4 | RW-5 `migrate` + `lint`; RW-1 up to the base and matte nodes; RW-3 |
| P5 | Persian corpus; `blocks lint`; RW-1 to the layer render; RW-4 uncomposited layer stills |
| P6 | RW-1 and RW-2 complete; RW-4 composited stills and beat grid; export QA parity with the Python tool on all reel finals |
| P7 | Playwright preview and review tests; check finds every seeded fault; MCP smoke test |
| P8 | Usability test on reel 13 |
| P9 | Final system test |

## 8. Final system test (root, end of P9)
1. Fresh clone on the GPU PC, `./setup.sh`, `cutroom doctor` green.
2. `pnpm -r test`, `pnpm test:real` (RW-1..RW-5, RW-7, RW-8), Python test suites, CI script: all pass.
3. Usability test on RW-6 with a reel no task used.
4. Root edits one reel end to end itself using only the CLI and skills, and writes what felt hard.
5. Kill-and-resume test on a full reel run.
6. Licence check and secret scan clean.
7. Morning report (`templates/morning-report.md`) lists every result with paths to outputs.
