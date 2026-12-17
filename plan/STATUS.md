# Cutroom status

Owner: root. Updated after every merge, phase event and pause. Shape: `templates/status.md`.

- **Updated:** 2026-12-17 18:26 (+03:30) — `train/46` (`c1ac3b1`) pushed to `origin/integration` (**171 / 185 planned P0-P14 tasks merged = 92.4%**, 46/46 green full-coverage trains; R-25 resolved; endgame plan `D-48`..`D-56` recorded in `plan/tasks/P15.md`)
- **Phase:** P14 tail + P15 endgame (Phases 0-6, 8-9, 13 all agent tasks merged; P7, P10-P12, P14 finishing; P15 queued in order)
- **How to resume:** `ember/cr_task.py` on `OpenCode Go 2` (`opencode-go/deepseek-v4.1-flash#high`, cap <= 6 concurrent workers); root on `agy pink` (`gemini-4-neon-medium`); Codex/Opus on hold until Sina asks; `w1:pCB` notified after P15.01-P15.06.

## Setup
- Repo remote: `https://github.com/SinaFtpAi/cutroom.git` (`origin/integration` = `c1ac3b1`, `main` = `a927be1` at `phase-3`)
- Fixtures root: `/home/sina/projects/studio` (75/75 `fixtures.manifest.yaml` entries verified)
- GPU: RTX 4070 Ti SUPER (16 GiB)
- HyperFrames pin: `0.10.40` (`D-47`, P5.00)

## Phase progress (P0-P14: 171 / 185 merged)
| Phase | Merged | Remaining | Notes |
|---|---|---|---|
| P0-P3 | Complete | 0 | Tagged `phase-0`..`phase-3`, `main` at `a927be1` |
| P4 | Complete | 0 | Phase gate tag pending P15.01 |
| P5 | 16/16 | 0 | Includes R-24 `P5.15` (OSM map block); 2 `@real` reel-15 PSNR regressions pending P15.01 |
| P6 | 12/12 | 0 | Includes R-24 `P6.12` (voice chain lock); R-25 resolved in `c1ac3b1` |
| P7 | 13/14 | 1 | `P7.13` (R-24) landed in `train/44`; `P7.11` (structure guard) approved, queued for P15.02 |
| P8 | 14/14 | 0 | Includes R-24 `P8.14` (`cutroom gpu`); solo re-check of `encode-final.real.test.ts` pending P15.01 |
| P9 | 13/13 | 0 | All tasks merged |
| P10 | 14/15 | 1 | Human tail `P10.13` |
| P11 | 19/21 | 2 | `P11.20` landed in `train/45`; `P11.21` in re-review; human tail `P11.12` |
| P12 | 8/9 | 1 | Human tail `P12.07` |
| P13 | 10/10 | 0 | All tasks merged |
| P14 | 4/11 | 7 | `P14.04` (fix r2), `P14.11` (fix r1), `P14.08` (escalated), human tail `P14.03/05/06/07` |
| P15 | 0/9 | 9 | Endgame hardening, local mode, `w1:pCB` review loop, Reel 16 proof, UI review (`D-48`..`D-56`) |

## Active workers (3 / 6 cap)
- `P11.21` (`Skills: cutroom-blocks, cutroom-reference, cutroom-factory`): in r1 re-review on `OpenCode Go 2`
- `P14.04` (`Soak test`): in r2 fix on `OpenCode Go 2`
- `P14.11` (`Last skills and the skill evals`): in r1 fix on `OpenCode Go 2`

## Next
1. Land `P11.21`, `P14.04`, `P14.11`, and resolve `P14.08` (Cutroom findings 2-7 + handover split).
2. Execute `plan/tasks/P15.md` strictly in order: `P15.01` (phase gates + `main` fast-forward) -> `P15.02` (`P7.11` + <1k-line file splits) -> `P15.03` (config key audit + test) -> `P15.04` (core genericity) -> `P15.05` (Python `type: ignore` reduction) -> `P15.06` (local mode) -> `P15.07` (`w1:pCB` review loop) -> `P15.08` (Reel 16 real-world proof) -> `P15.09` (UI review fixes).

## Waiting on Sina
- Codex / Claude Opus dispatch remains on hold per Sina's instruction until explicitly unheld (`w1:pCB` handoff at `P15.07` is explicitly authorized by `D-54`).
