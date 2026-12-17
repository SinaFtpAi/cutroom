# Cutwright Root Session Report (2026-12-10)

- **Root pane:** `w1:p5F` (`gemini-4-neon-xhigh`, account `pink`, full access)
- **Stopped at:** 2026-12-10 00:41 (+03:30) / `2026-12-09T21:11Z`
- **Reason for stop:** Stop condition hit before P0.01 — **§9 step 1 prerequisite missing** (`STATUS.md` → Setup `Repo remote` is unset; `gh auth status` is logged out; `ssh -T git@github.com` returns `Permission denied (publickey)`), plus `pnpm` is not installed on Linux PATH (global install outside plan requires Sina).

## What is done

1. **Readiness verified on GPU PC:**
   - `/home/sina/projects/studio` is at `e715f93` (`main`, clean), with `creators/siavash/stories/01-first-story/`, Sina reels `01`–`15` and `20`, and `system/tools/openrouter/.env` present.
   - Hardware & tools: RTX 4070 Ti SUPER (14.7 GB free VRAM), 21 GB RAM free, 541 GB disk free, `node v22.22.3`, `uv 0.13.5`, `python3.12`, `ffmpeg N-127222`, `agy 1.5.27`, `herdr` TUI (`panes.py available`).
   - Agy accounts: `pink` (10% 5h / 3% weekly) and `sinafathpourai` (0% 5h / 79% weekly) both logged in (`accounts.py list`). Recorded Ruling R-01 to use `pink` + `sinafathpourai` instead of `cutwright`.
   - OpenCode worker ladder: all 4 models listed; Rung 1 (`opencode-go/muse-ember-1.1-free#max`) and Rung 2 (`opencode/muse-ember-1.1-free#max`) tested and verified with `[max]`.
2. **K.02 built locally (uncommitted kit edits on `user/SinaFtpAi`):**
   - Added `products/cutwright.md` (placeholder remote until §9 step 1, `stacks: [python, creator, persian]`, worktree setup, commands, done/merge gates, path table, hazards C6/C7/C9).
   - Added 5 regression cases to `scripts/tests/kit-cases.tsv`.
   - Checks: `bash scripts/gates.sh cutwright --all --list` OK; `bash scripts/rules-for.sh cutwright packages/text/src/x.ts` OK; `scripts/doctor.sh` 20 OK / 1 unrelated WARN / 0 FAIL; `scripts/sync-adapters.sh --check` clean; `scripts/kit-test.sh` 99 PASS (all 5 new cutwright cases pass; 1 pre-existing isolation failure in `scripts/tests/test_features.py` when `AGENT_KIT_REAL_HOME` is set — passes 20/20 when unset).
3. **K.03 dry run passed (`plan/reviews/K03-dry-run.md`):**
   - Ran full 4-agent tree on a scratch TypeScript repo with bare remote: Neon xhigh root (`w1:p5F`) → Hydrogen high lead (`w1:p5H`, `--account pink`, `--access full`) → Muse Ember `#max` rung 1 worker (`w1:p5J`) → Muse Ember `#max` rung 2 read-only reviewer (`w1:p5K`) → lead verify & `--no-ff` merge → root independent verify.
   - Completed in **99 seconds**, quota delta `+1%` 5h / `+1%` weekly on `pink`, zero rate limits.
   - Caught one real kit defect: `scripts/worker_access.py:190` omits `trustedWorkspaces` for `agy --access full`, causing new lead worktrees to stop on `"Yes, I trust this folder"` until confirmed (root workaround: `herdr pane send-keys <pane> enter`).
   - Cleaned up `/tmp/cutwright-k03-dryrun` and closed all panes.

## What is running

- **Panes:** none (`python3 -I scripts/panes.py list` empty).
- **Worktrees:** none created by this session.
- **Uncommitted kit edits in `/home/sina/agent-kit`:** `products/cutwright.md` (new), `scripts/tests/kit-cases.tsv` (modified). Personal files under `users/SinaFtpAi/` synced to `origin/user/SinaFtpAi`.

## Exact blockers before P0.01

1. **Private GitHub remote + push auth (§9 step 1):**
   - `gh auth login` (or add a GitHub SSH key) so `git ls-remote <remote>` succeeds non-interactively.
   - Create private repo `cutwright` on GitHub.
   - Put the remote URL in `users/SinaFtpAi/tasks/studio/cutwright-engine/plan/STATUS.md` → `## Setup` → `Repo remote:` (and update `remote:` in `products/cutwright.md`).
2. **`pnpm` missing on Linux PATH:**
   - Enable via the existing `corepack` (`/home/sina/.hermes/node/bin/corepack`) or install globally (`npm install -g pnpm`), then verify `pnpm -v`.

## Optional pre-resume kit fixes (discovered during K.02/K.03)

- `scripts/worker_access.py:190`: pass `--settings '{"trustedWorkspaces": all_read_folders}'` for `agy --access full` so leads never pause on the folder-trust prompt.
- `scripts/tests/test_features.py`: unset `AGENT_KIT_REAL_HOME` and `AGENT_KIT_AGY_ACCOUNT` in `Fixture.setUp()` so `kit-test.sh` passes 100/100 inside named agy accounts.

## Command to resume

Once the two blockers above are done, start or prompt the root pane from `/home/sina/agent-kit` (on account `pink` or `sinafathpourai` with `--access full`):

```bash
Read /home/sina/agent-kit/users/SinaFtpAi/tasks/studio/cutwright-engine/RUN-PROMPT.md and carry it out. It is your full task.
```
