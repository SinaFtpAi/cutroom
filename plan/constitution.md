# Cutroom constitution

These rules override every other file in this plan, every task and every prompt. A task that conflicts with one of
them is a broken task: park it and raise a ruling (`orchestration.md` → Rulings). Each rule has its reason, so you
can apply it to cases it does not name.

## C1. Agents write data, not code

A routine edit (a reel or a story for a creator who has a preset) is a spec file of at most about 200 lines and
zero lines of code. Code is written only to add a new capability to Cutroom itself (a node, a block, a check), and
then it lands in the Cutroom repo with tests, never in a reel folder.
*Why: the real bottleneck measured in Studio is 1,100 to 10,400 lines of one-off code per reel.*

## C2. One pipeline

Sina's reels and the company's creators use the same engine, the same commands and the same quality gates.
Differences between creators live only in presets.
*Why: two pipelines drift; every fix must reach every creator.*

## C3. Deterministic and frame-exact

The same inputs, presets and Cutroom version give the same output bytes for every deterministic node (everything
except cloud transcription and other declared non-deterministic nodes). Time is integer frames internally
(rational frame rate); seconds exist only at the edges (input files, human-facing text). Graphics are a pure function
of the frame number: no wall clock, no unseeded randomness, no network during render.
*Why: caching, parallel rendering, resumable runs and frame-accurate QA all depend on it.*

## C4. Fail early, clearly and kindly

Every error a user or agent can cause is caught by `cutroom lint` or `cutroom check` before heavy work starts, and
reported as a typed finding with a code, the exact location (file, line, key path, frame or time), what is wrong,
and how to fix it. No stack trace reaches a user unless `--debug` is passed. No command leaves a half-written output
behind: outputs are written to a temp path and renamed on success.
*Why: "it must not feel hard to use, give errors or have conflicts".*

## C5. Tested before it is trusted

Every task follows test-first: write the failing test, watch it fail for the right reason, write the code, watch it
pass. Nothing is "done" on a worker's word: the lead runs the checks itself, and the phase gate runs real-world
tests on Sina's real footage. A failing check is fixed, never skipped, loosened, marked expected-fail or deleted.
*Why: the main documented failure of agent teams is trusting a claim instead of a test.*

## C6. Licences

- Allowed to depend on and to copy code from, with its notice kept: MIT, BSD, ISC, Apache-2.0 (keep `NOTICE`),
  Unlicense, CC0, OFL for fonts, MPL-2.0 as an unmodified dependency only.
- Never copy, import or vendor code from Remotion (`remotion`, `@remotion/*`): its licence forbids derivatives and
  the company pipeline uses Cutroom. Learning from its documentation and behaviour is fine.
- Never depend on GPL, AGPL, LGPL-linked native code, or non-commercial licences (for example MMAudio weights,
  Rescript). ffmpeg is called as a separate program, never linked.
- `pnpm licenses` and `uv pip licenses` style checks run in CI (task P0.07) and fail on a banned licence.
*Why: company use must stay clean.*

## C7. Secrets and media stay out of git

API keys live in `.env` files that are gitignored; code reads them by name and never prints a value. Footage,
renders, audio masters, model weights and caches are never committed; fixtures are referenced by a manifest with
their SHA-256. A file over 5 MB never enters git.
*Why: the repo is pushed after every task.*

## C8. Persian is first-class

User-visible text follows Persian typography: correct ZWNJ (نیم‌فاصله), Persian digits where the creator preset says
so, no thousands separator inside Persian numbers (it renders reversed), mixed Latin runs isolated as one LTR run, and
**never an em dash or en dash** in any user-visible text. Every caption and text path has golden tests with Persian
and mixed text. Developer text (code, comments, logs, errors, docs) is English.
*Why: Persian bidi bugs were the most repeated caption lesson in Studio.*

## C9. Small, kind to the machine

The run computer is shared: no command may decode more than one 4K stream at a time unless the node declares it;
heavy work takes the heavy lock; every test and render runs under a memory cap; GPU use takes the GPU lock and has a
CPU fallback. Caches have a size limit and a prune command.
*Why: an uncapped job took the machine down on 2026-12-06; a 30-input still sheet used 16.9 GB on 2026-11-03.*

## C10. Kit rules apply

Cutroom is a product in agent-kit. Its rules (`rules/global/*.md`: coding standards, code comments, technical debt,
git workflow, safety, durable work) apply to every change, and the product file `products/cutroom.md` names its
gates. Where this constitution is stricter, it wins.

## C11. Every step is saved

Every task ends in a commit that is pushed at once; every orchestrator writes its progress into the plan files it
owns and pushes them. A run can be stopped at any moment and resumed from `STATUS.md`, the ledgers and `git log`,
with no memory of the chat.
*Why: Sina wants to pause and continue at any part.*

## C12. The four stops

The run never waits on a human except for:
1. an irreversible or destructive action (deleting data outside the repo, force-pushing, rewriting history);
2. anything touching a secret value;
3. a side effect outside the repo and its worktrees (installing system packages, pushing to another repo,
   posting anything);
4. a plan so broken that every way forward is a guess.
Everything else is decided by a ruling (`orchestration.md` → Rulings) and the run continues.
