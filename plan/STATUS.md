# Cutroom status

Owner: root. Updated after every merge, phase event and pause. Shape: `templates/status.md`.

- **Updated:** 2026-12-17 22:42 (+03:30) — **P15.03, P15.04, P15.05 DONE** (`train/53`): wired/tested all advertised config keys (`scripts/test/config-coverage.test.ts`), removed Studio/Siavash constants & provenance from `packages/*/src`, and reduced/documented Python `type: ignore` lines with `test_type_ignores.py`; starting **P15.06** (local mode)
- **Phase:** P15 endgame (`P15.01`..`P15.05` complete; starting `P15.06` local mode)
- **How to resume:** `ember/cr_task.py` on `OpenCode Go 2` (`opencode-go/deepseek-v4.1-flash#high`, cap <= 6 concurrent workers); root on `agy pink` (`gemini-4-neon-medium`); Codex/Opus on hold until Sina asks; `w1:pCB` notified after P15.01-P15.06.

## Setup
- Repo remote: `https://github.com/SinaFtpAi/cutroom.git` (`origin/integration` and `origin/main` synced at `train/51`; tags: `phase-0`..`phase-4`, `phase-6`, `phase-9`, `phase-13`)
- Fixtures root: `/home/sina/projects/studio` (75/75 `fixtures.manifest.yaml` entries verified)
- GPU: RTX 4070 Ti SUPER (16 GiB)
- HyperFrames pin: `0.10.42` (`D-47`, `updateAvailable: false`)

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
| P11 | 20/21 | 1 | `P11.20` and `P11.21` landed; only human tail `P11.12` remains |
| P12 | 8/9 | 1 | Human tail `P12.07` |
| P13 | 10/10 | 0 | All tasks merged |
| P14 | 7/11 | 4 | `P14.04` (`R-26`), `P14.08` (`R-27`), and `P14.11` landed; only human tail `P14.03/05/06/07` remains |
| P15 | 5/9 | 4 | `P15.01`..`P15.05` done; starting `P15.06` (local mode) -> `P15.07` (`w1:pCB` review loop) -> `P15.08` (Reel 16) -> `P15.09` (UI review) |

## Active workers (0 / 6 cap)
- None (all P0-P14 agent tasks complete; executing `P15.01`..`P15.09` in order).

## Next
1. Land `P11.21`, `P14.04`, `P14.11`, and resolve `P14.08` (Cutroom findings 2-7 + handover split).
2. Execute `plan/tasks/P15.md` strictly in order: `P15.01` (phase gates + `main` fast-forward) -> `P15.02` (`P7.11` + <1k-line file splits) -> `P15.03` (config key audit + test) -> `P15.04` (core genericity) -> `P15.05` (Python `type: ignore` reduction) -> `P15.06` (local mode) -> `P15.07` (`w1:pCB` review loop) -> `P15.08` (Reel 16 real-world proof) -> `P15.09` (UI review fixes).

## Waiting on Sina
- Codex / Claude Opus dispatch remains on hold per Sina's instruction until explicitly unheld (`w1:pCB` handoff at `P15.07` is explicitly authorized by `D-54`).
