# Cutwright constitution

These rules override every other file in this plan, every task and every prompt. A task that conflicts with one of
them is a broken task: park it and raise a ruling (`orchestration.md` → Rulings). Each rule has its reason, so you
can apply it to cases it does not name.

## C1. Agents write data, not code

A routine edit (a reel or a story for a creator who has a preset) is a spec file of at most about 200 lines and
zero lines of code. Code is written only to add a new capability to Cutwright itself (a node, a block, a check), and
then it lands in the Cutwright repo with tests, never in a reel folder.
*Why: the real bottleneck measured in Studio is 1,100 to 10,400 lines of one-off code per reel.*

## C2. One pipeline

Every creator on every instance uses the same engine, the same commands and the same quality gates. Differences
between creators live only in presets, playbooks and block packs.
*Why: two pipelines drift; every fix must reach every creator.*

## C3. Deterministic and frame-exact

The same inputs, presets and Cutwright version give the same output bytes for every deterministic node (everything
except cloud transcription and other declared non-deterministic nodes). Time is integer frames internally
(rational frame rate); seconds exist only at the edges (input files, human-facing text). Graphics are a pure function
of the frame number: no wall clock, no unseeded randomness, no network during render.
*Why: caching, parallel rendering, resumable runs and frame-accurate QA all depend on it.*

## C4. Fail early, clearly and kindly

Every error a user or agent can cause is caught by `cutwright lint` or `cutwright check` before heavy work starts, and
reported as a typed finding with a code, the exact location (file, line, key path, frame or time), what is wrong,
and how to fix it. No stack trace reaches a user unless `--debug` is passed. No command leaves a half-written output
behind: outputs are written to a temp path and renamed on success.
*Why: "it must not feel hard to use, give errors or have conflicts".*

## C5. Tested before it is trusted

Every task follows test-first: write the failing test, watch it fail for the right reason, write the code, watch it
pass. Nothing is "done" on a worker's word: the lead runs the checks itself, and the phase gate runs real-world
tests on the maintainer's real footage. A failing check is fixed, never skipped, loosened, marked expected-fail or deleted.
*Why: the main documented failure of agent teams is trusting a claim instead of a test.*

## C6. Licences

- Allowed to depend on and to copy code from, with its notice kept: MIT, BSD, ISC, Apache-2.0 (keep `NOTICE`),
  Unlicense, CC0, OFL for fonts, MPL-2.0 as an unmodified dependency only.
- Never copy, import or vendor code from Remotion (`remotion`, `@remotion/*`): its licence forbids derivatives and
  the company pipeline uses Cutwright. Learning from its documentation and behaviour is fine.
- Never depend on GPL, AGPL, LGPL-linked native code, or non-commercial licences (for example MMAudio weights,
  Rescript). ffmpeg is called as a separate program, never linked.
- `pnpm licenses` and `uv pip licenses` style checks run in CI (task P0.07) and fail on a banned licence.
*Why: company use must stay clean.*

## C7. Secrets and media stay out of git

API keys live in `.env` files that are gitignored; code reads them by name and never prints a value. Footage,
renders, audio masters, model weights and caches are never committed; fixtures are referenced by a manifest with
their SHA-256. A file over 5 MB never enters git.
*Why: the repo is pushed after every task.*

## C8. Persian and right-to-left text are first-class

Cutwright works in any language its transcription engines support, and Persian with right-to-left layout is a
first-class case, never an afterthought. Persian user-visible text follows Persian typography: correct ZWNJ
(نیم‌فاصله), Persian digits where the creator preset says so, no thousands separator inside Persian numbers (it
renders reversed), mixed Latin runs isolated as one LTR run, and no em dash or en dash in caption and card text when
the preset's text rules ban them (built as a global rule in P5; P14.08 turns it into a preset key that is on by
default for Persian). Every caption and text path has golden tests with Persian, mixed and English text. The app is
translated into English and Persian with RTL layout (P10). Developer text (code, comments, logs, errors, docs) is
English.
*Why: Persian bidi bugs were the most repeated caption lesson in Studio.*

## C9. Small, kind to the machine, CPU first

The run computer is shared: no command may decode more than one 4K stream at a time unless the node declares it;
heavy work takes the heavy lock; every test and render runs under a memory cap; GPU use takes the GPU lock. Every
node has a CPU path that meets its time budget on the factory server (`factory.md` §8); a GPU only makes it faster,
never makes it possible. Analysis runs on proxies, and matte, depth and segment run only on the frame ranges a cue
needs. On a shared machine every Cutwright process stays inside its resource slice, and the scheduler stops claiming heavy
and background work while the host is under pressure (`factory.md` §4a). Caches have a size limit and
a prune command.
*Why: an uncapped job took the machine down on 2026-12-06; a 30-input still sheet used 16.9 GB on 2026-11-03;
Studio lost its GPU on 2026-12-10, and many teams have no GPU (D-21).*

## C10. Kit rules apply

Cutwright is a product in agent-kit. Its rules (`rules/global/*.md`: coding standards, code comments, technical debt,
git workflow, safety, durable work) apply to every change, and the product file `products/cutwright.md` names its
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

## C13. A person approves every station

In the factory (`factory.md` §3), no station's result moves to the next station, and nothing is published, until a
person with the approver role approves it in the app. Agents draft, revise and check; they never approve. Approving
must stay cheap: one click, or notes on time ranges in plain words; a person never has to edit a file or name a
technical setting. Auto-approve exists only as a per-station, per-format switch that an instance's owner turns on;
it is off everywhere until then.
*Why: Sina wants the factory to run on its own and still approve every step (2026-12-12).*

## C14. The factory learns only through tested proposals

Format knowledge (presets, playbooks, golden sets, station skills, the judge rubric) changes only through a
proposal that carries its evidence (feedback event ids) and its replay-test numbers (`factory.md` §6), and only on
the instance owner's yes. Engine code changes only through the normal Cutwright development flow with review and a regression test
(`factory.md` §7). No agent on a production server edits Cutwright code, a preset, a playbook or a skill directly.
*Why: a loop that changes itself without a test drifts; every change must be measurable and reversible.*

## C15. Improvement data stays on the server

Feedback events, issues, proposals, evaluations, judge scores, usage and metrics live in the instance's own database
and, in standalone mode, in the workspace's `.cutwright/` files. Cutwright never sends them to a third-party telemetry,
error-tracking or analytics service. Content goes to a model provider only as an agent's or the judge's working
input, through the accounts the instance's owner configured. Every bundled tool's telemetry, feedback, usage and
publish features (HyperFrames included) are switched off in every call Cutwright makes, and `cutwright doctor` checks it.
*Why: an instance's footage, notes and taste are its main asset (2026-12-12).*

## C16. The server is a live system

A production `cutwright serve` and its database are live systems, and the database may sit on shared
infrastructure. Deploying a new Cutwright version, running a database migration, changing its units, or restoring a
backup happens only when the instance's owner asks (for Studio: Sina, kit `rules/global/safety.md`). Database
migrations are forward-only and tested on a copy first. The build run never touches a production server.
*Why: the factory holds every reel in progress and runs day and night.*

## C17. Generic first

Cutwright is a generic product that anyone could self-host and that may be published. Nothing in its code, built-in
blocks, base presets, examples, skills, docs, app or defaults names a person, a company, a creator, a host, a
database instance, a storage provider or a private path, or assumes one language: people, taste, servers, storage,
branding and language defaults are configuration, data or extensions. Company-specific work goes to an instance repo
(Studio, `studio.md`), built only after Cutwright's P14 gate. The app ships English and Persian with right-to-left
support built in, and any instance picks its default. A CI check (P14.08) fails on banned names and private paths
outside `plan/`, `tests/fixtures/` manifests and the maintainer's real-footage suite.
*Why: Sina may publish Cutwright, and it must be easy for others to use (2026-12-12).*

## C18. Structure is guarded (Sina's most important rule)

Cutwright's and Studio's structure must stay organised and scalable for years: every package, folder, table, public
interface and extension has one clear home and one owner, and growth adds new homes instead of stretching old ones.
Structure is checked by machines on every commit, not kept by good intentions (`architecture.md` §20, P7.11): the
structure map, package boundaries and direction, no cycles, no deep imports, no dumping-ground folders, size budgets,
no dead code, and versioned public surfaces. A structural change (new package, top-level folder, dependency edge,
extension point, table or public interface) lands only with an ADR and the structure map updated in the same commit.
A fix that would bend the structure is done properly or parked with a ruling; never a shortcut "for now". When speed
or convenience conflicts with structure, structure wins.
*Why: Sina, 2026-12-13: "the structure must be extremely organised and scalable and in the long run must not be
ruined".*
