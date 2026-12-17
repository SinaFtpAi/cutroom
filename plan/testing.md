# Cutwright testing

Five kinds of tests, plus the factory kinds of §5a. A task names which kinds it adds; a phase gate runs all of them.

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
- HyperFrames: every built-in block passes `hyperframes lint` and Cutwright's `blocks lint`.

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
  «skill Superpowers» with one word highlighted); Persian suffix after a Latin word (Dockerـه style,
  «Production Ready‌ه», «داخل staging‌ت»); a Latin-only wrapped line keeping an RTL base; emoji after Persian text;
  trailing punctuation (؟ ! .); an em dash and an en dash (must be lint errors); a two-line wrap at reel width.

## 5. Real-world tests (run on the build machine; tag `@real`, `pnpm test:real`)
Fixtures live under `$CUTWRIGHT_FIXTURES` (default `/home/sina/projects/studio`), listed in `fixtures.manifest.yaml`
with SHA-256 (task P0.08 writes it). Never copied into the repo. Each real test writes its outputs to
`~/.cache/cutwright/real/<test>/` and a short report.

| Id | Fixture | What it proves | Pass when |
|---|---|---|---|
| RW-1 | Sina reel 15 (`creators/sina/reels/15-twenty-times-faster`) | full reel path: migrate, choices, cut, base, matte, captions, series blocks, sound, export | export QA pass; duration within 1 frame of the old variant B cut; cue QA pass; loudness -14 ± 0.5; 12 stills at cuts reviewed by the root against the old final (layer order, framing, captions) |
| RW-2 | Sina reel 14 | second series reel, two variants (cut-a, cut-b) | same as RW-1 for both variants |
| RW-3 | Sina reel 11 | Apple Log night grade | face luma in preset range on 5 key frames; no clipped highlights on the face |
| RW-4 | Sina reel 06 | matte behind the person, bench scenes, music beat grid | stills show graphics behind head and hands; beat period fit within 1 ms of the recorded fit |
| RW-5 | Sina reel 10 | old cut format migration | `cutwright migrate` then `lint` clean; render passes export QA |
| RW-6 | a Sina reel picked by the root that no task used | generalisation | spec written by a fresh worker with skills only (Usability below) passes export QA |
| RW-7 | Siavash story 01 (only if its footage is on the run machine; otherwise a story cut from reel 15's footage) | story path, no GPU (`CUTWRIGHT_NO_GPU=1`) | export QA pass; captions golden check; card timing within 1 frame |
| RW-8 | 30 minutes of mixed reels | stability | `cutwright run` on 3 edits in a row under memory caps; no leak above caps; resume after a forced kill |

## 5a. Factory tests (from P9)

- **Database tests** run against a throwaway Postgres made by `scripts/test-db.sh` (P9.01): one schema per test,
  migrations applied from empty, seeded rows through `packages/db` only. CI fails, not skips, when
  `CUTWRIGHT_TEST_DATABASE_URL` is unset.
- **API contract tests:** every route against the generated OpenAPI document; the role matrix enumerates every route
  times every role (`owner`, `approver`, `operator`, `viewer`, signed out).
- **Scheduler tests:** property tests on ordering; concurrency with 8 claimers; lease expiry; a simulated hour for fair
  share; every scheduler test runs 5 times in a row at its gate (flake check, `orchestration.md` §7).
- **App journeys:** Playwright against a test server seeded from fixtures, with the deterministic `fake` agent
  adapter (P12.01) or the manual drafter (P9.09); desktop and phone viewports; Persian RTL screenshots compared as
  goldens (PSNR >= 45 dB).
- **Agent tests:** scripted scenarios through the fake adapter; `@real` smoke jobs per real CLI on the build machine
  only.
- **Learning tests:** seeded feedback and issues with known answers (a proposal must cite the right events; a
  regression must reopen; metrics must match a hand count).
- **Server budgets:** inbox and station API p95 under 200 ms with 40 edits and 5 users; an event reaches a client
  within 1 s.

## 6. Usability test (the point of the project)
A fresh Muse Ember worker gets only: the workspace, a reel's footage and script, the Cutwright skills, and the task
"edit this reel to the creator's preset". It may not read Cutwright source. Measure and record in the phase report:
- lines it wrote (target: edit spec under 200 lines, zero code files);
- commands it ran and findings it hit; every finding it could not fix from the hint is a bug to file;
- time to a passing export QA.
Pass: zero code files, spec under 200 lines, export QA pass, and no finding whose hint failed it.

## 7. Phase gates (root runs these itself; never accepts a lead's output)

| Phase | Gate |
|---|---|
| P0 | `./setup.sh` on a clean checkout; `bash setup.sh --check-only --json` green; CI script runs |
| P1 | all unit, property and P1 contract tests (OTIO + CLI envelopes); coverage floors (except `bridge` until P2.06); `cutwright doctor` (stub); `lint` budget; invalid fixtures give expected codes |
| P2 | bridge contract tests and coverage floor; machine-guard tests; doctor real; ingest of every real fixture |
| P3 | story goldens; RW-7 (export QA verified via Studio `export_qa.py` until P6 TS parity) |
| P4 | RW-5 `migrate` + `lint`; RW-1 up to the base and matte nodes; RW-3 |
| P5 | HyperFrames on the latest stable (P5.00 ADR); Persian corpus; `blocks lint` and `blocks check`; HyperFrames parity suite and command-table check (P5.12); RW-1 to the layer render; RW-4 uncomposited layer stills |
| P6 | RW-1 and RW-2 complete; RW-4 composited stills and beat grid; export QA parity with the Python tool on all reel finals |
| P7 | `pnpm structure` passes and every seeded structural violation fails (P7.11); check finds every seeded fault; MCP smoke test including a scoped refusal; issue fingerprint and append tests |
| P8 | chunked versus whole render parity and seam tests (F-97), and a caption fix rebuilding at most 2 chunks; full `cutwright bench` on the build machine; every node has a CPU default that passed its quality check; RW-1 and RW-7 rerun with CPU engines only (`CUTWRIGHT_NO_GPU=1`) and still pass |
| P9 | database, contract, role matrix and scheduler tests (5 runs each); story fixture through every station with CLI approvals against a test server; kill-a-worker test |
| P10 | every app journey on desktop, at the Claude Code browser pane's width and on phone; full station journey with the manual drafter; Sina's review round (P10.13) closed |
| P11 | Usability test on reel 13; playbook shape test; demo formats import and export round-trip; demo reel through every station with the fake adapter in both languages |
| P12 | fake-adapter scenarios for every station; each real adapter's smoke job; `plan/reviews/P12-real.md` (reel 15 through every station with real agents) |
| P13 | learning tests; judge agreement on 20 past decisions; replay test separates a good proposal from a harmful one |
| P14 | `parity.md` has no open row and the parity suite passes; skill evals at or above the baseline (P14.11); self-host installs (container and systemd, bundled and external database); extension contract tests; genericity check passing with the banned list; stranger test; soak test (§9 row S); factory acceptance (§9 rows G1 to G5); final system test (§8) |

## 8. Final system test (root, end of P14)
0. Every phase gate from P7 on includes `pnpm structure` and the lane reviewer's fitness-report read (C18).
0a. Every phase gate from P5 on runs the parity suite and `hyperframes upgrade --check --json`; a newer stable becomes
   a lane D pin task (D-47).
1. Fresh clone on the build machine, `./setup.sh`, `cutwright doctor` green (CPU engines; a GPU only if present).
2. `pnpm -r test`, `pnpm test:real` (RW-1..RW-5, RW-7, RW-8), Python test suites, CI script: all pass, and a 60 s reel
   renders within the F-49 budget (under 10 min on the build machine).
3. Usability test on RW-6 with a reel no task used.
4. Root edits one reel end to end itself using only the CLI and skills, and writes what felt hard.
5. Kill-and-resume test on a full reel run.
6. Licence check, secret scan and genericity check clean (C17).
7. Morning report (`templates/morning-report.md`) lists every result with paths to outputs.

## 9. Factory tests (P14, on the staging VM, never production; Studio's real-shoot acceptance is `studio.md` S4)

| Id | What | Pass when |
|---|---|---|
| S (soak) | 24 hours, 3 projects, 5 scripted operators, 20 edits, fake agents, real media nodes, a worker killed every 2 hours, one server restart, two hours of simulated host pressure | no job lost or run twice; no heavy or background job claimed while pressure is above threshold; every killed job resumed without redoing finished nodes; no process over its memory cap; disk reserve never crossed; fair share between equal-priority projects within 20 percent; every urgent job claimed next; ETA within 25 percent for 90 percent of jobs; event streams reconnect; API p95 under 300 ms during the soak |
| G1 | Sina, as the tester, uploads from a phone a shoot no task used (a real-footage suite reel, or a demo shoot) | the line reaches station 1 with no other action from anyone |
| G2 | Sina takes it through every station in the app | approved at every station using only clicks, notes and direct changes; no person edits a file; agents write zero code files |
| G3 | Time | active minutes per station recorded (F-135) and shown on the dashboard with the old-way baseline for that footage; lower is better (D-38) |
| G4 | Quality | final passes export QA, cue QA and loudness; the judge lists no problem left open; Sina says it is as good as the hand-made reel of that footage; the final version is recorded and in the nightly export |
| G5 | Parallel, languages and learning | during G1 to G4 a second account, using the English interface, takes the demo story through another project; neither station waits more than 25 percent past its shown ETA; afterwards a learning pass on G2's notes writes at least one proposal with replay numbers, and Sina decides it in the app |
