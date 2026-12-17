Read-only Lane C P3 review — fetching origin and reading the reviewer prompt, product file, and ledger.
Fetched origin; lane history shows P3.03–P3.06 merges. Now reading always-on rules and task specs, then auditing the diff for cross-task drift.
Lane diff is `packages/text`, story block, goldens, corpus. Checking finding-code registry and cross-task interfaces next.
Registry now has E5201/E5202/W5203/E5301 on integration, but lane code widely reuses CR-E1001. Auditing each text module for that and for duplication.
CR-E1001's registry title is “Invalid time value” yet ASS/DOM/timing use it for colours, ranges, phrases, and unknown segments. Verifying how other packages use it before rating severity.
Preset highlight swatches are unset in base presets, so hardcoded ASS/CSS defaults are the de facto palette. Checking package direction and frozen interfaces.
ASS deliberately rejects phrases absent from stripped text (tested). Checking whether a generic invalid-value code exists for ASS style errors.
Render golden test reaches into `text/node_modules` by relative path (deferred in LC-3). Checking dependency decisions and remaining test files.
Block manifest conforms to schema. Scanning the remaining tests for gaps task reviews may have missed.
Found triplicated digit-range logic across bidi/digits/rules. Checking unused fields and the DOM/ASS highlight-type duplication.
HEAD is 2b4d250 over origin/integration 3421804. One last check on package-direction enforcement for text→schema.
# Review: lane C, phase P3, round 1

- Reviewer: OpenCode headless (Ember lane reviewer, read-only dispatch), model Muse Ember 1.1 Free (`opencode/muse-ember-1.1-free`), date 2026-12-10.
- Inputs read: `/home/sina/agent-kit/AGENTS.md`, `/home/sina/agent-kit/products/cutwright.md`, always-on rules (`rules/global/safety.md`, `coding-standards.md`, `code-comments.md`, `technical-debt.md`, `rules/stacks/creator/tools.md`, `rules/stacks/creator/editing.md`; path rules via `scripts/rules-for.sh cutwright packages/text/src/bidi.ts`), `plan/prompts/lane-reviewer.md`, `plan/templates/review.md`, `plan/ledger/C.md`, `plan/tasks/P3.md` (P3.03–P3.06), `plan/constitution.md`, `plan/quality.md` §4, `plan/architecture.md`, `plan/testing.md` §7, all lane sources under `packages/text/src/`, `blocks/captions/story/`, key tests, `packages/core/src/findings/registry.ts`, `docs/findings/CR-E1001.md`.
- Commit range: `origin/integration..HEAD` = `34218048f49e149b2a70f73c5301cc1e9dcc1f89..2b4d25094cdc5e52494a8147dd1cc68458c62519` (branch `lane/p3-c`).

Section 4 checks: (1) no task in the lane lacks a lead-run test output in `plan/ledger/C.md` — P3.03 line 16, P3.04 line 21, P3.06 line 26, P3.05 line 36 all record command + pass counts. (4) `CR-E5201`, `CR-E5202`, `CR-W5203`, `CR-E5301` are registered with docs pages on `integration` (`registry.ts:466-485`); `CR-E5302` is the LC-3 gate proposal (ledger lines 27–28), not yet registered. (5) Package direction holds: `text` imports only `@cutwright/core`/`@cutwright/schema` (lower tiers per `eslint.config.js:11-19`), and no frozen interface in `architecture.md` drifted; new deps are already recorded (decisions R-08..R-10). Root's visual sign-off on `tests/golden/ass/` is logged at ledger line 32.

## Findings

1. [minor] `packages/text/src/ass.ts:210`, `packages/text/src/highlight-phrase.ts:61`, `packages/text/src/caption-times.ts:64` — `CR-E1001` (registry title “Invalid time value”, `packages/core/src/findings/registry.ts:70-74`; `docs/findings/CR-E1001.md`) is reused for ASS style/colour/range problems, empty/absent highlight phrases, and unknown-segment/missing-word timing problems; per-occurrence messages are correct, but the code and its docs link are wrong, and only the phrase case is covered by the LC-3/`CR-E5302` gate proposal, not ASS or caption-times (whose single hint at `caption-times.ts:66` also mismatches its structural errors) — register `CR-E5302` for phrases at the P3 gate and use `CR-E1104` or new caption codes for ASS style and structural timing errors, updating `dom.test.ts:275`/`ass.test.ts:149`/`caption-times.test.ts:82` accordingly.
2. [minor] `packages/text/src/chunk.ts:314-325` — `overrideError` passes no hint, so since `CR-E5301` registered (`registry.ts:481-485`, hint only about word-count sums) the phrase-not-in-text error (`chunk.ts:374-379`) and count-below-one error (`chunk.ts:351-355`) now carry a word-count hint that does not fit — pass a per-occurrence hint in `overrideError`, or broaden the registry hint when the gate registers the fallback text at `rules.ts:81`.
3. [minor] `packages/text/src/chunk.ts:374` — an empty highlight phrase passes `text.includes('')` (and empty override text passes unchecked), so validation the chunk layer owns is deferred to the engines' `CR-E1001` throw (`highlight-phrase.ts:84-89`) or a silent empty DOM line — reject empty phrases and empty override text in `groupsFromOverrides` with `CR-E5301`.
4. [minor] `packages/text/src/dom.ts:75-80` vs `packages/text/src/ass.ts:613-620` — the same highlight contract diverges across engines: DOM emits any tone as `data-tone`, but `blocks/captions/story/style.css:98-112` styles only four tones, so an unknown tone renders silently unstyled in HyperFrames while ASS throws; the identical `{text, tone?}` shape is also declared three times (`chunk.ts:67-72`, `dom.ts:22-27`, `highlight-phrase.ts:29-34`) — validate tones against the palette when it lands (LC-3/P5 deferral) and alias one shared highlight type.
5. [minor] `packages/text/src/rules.ts:19-22`, `rules.ts:39-42`, `rules.ts:51-82`, `rules.ts:137-140` — comments and the local fallback still describe the pre-registration state, but `CR-E5201`/`CR-E5202`/`CR-W5203`/`CR-E5301` are now registered (`registry.ts:466-485`), making the fallback dead in production with differing hints, and `packages/text/test/chunk.test.ts:435` “falls back while unregistered” no longer removes the code first (unlike `rules.test.ts` `withUnregisteredCode`) — update the comments, remove the fallback at the gate or isolate the chunk test the same way.
6. [minor] `packages/text/src/bidi.ts:170-177`, `packages/text/src/digits.ts:38-52`, `packages/text/src/rules.ts:182-201` (separator constant duplicated at `digits.ts:30`/`rules.ts:170`) — digit-system classification is implemented three times with identical ranges, a drift risk across the three P3.03 modules — export one digit helper from a single module and reuse it in the other two.
7. [minor] `packages/render/test/story-captions.test.ts:19-24` — the golden test reaches `@cutwright/text` by relative path and `yaml` through `../../text/node_modules/yaml/...` because `packages/render/package.json` declares neither, and its `psnrAverageDb` duplicates `packages/text/test/ass.test.ts:640-666` — declare the workspace devDependencies (already noted in LC-3) and share one PSNR helper.
8. [minor] `packages/text/src/bidi.ts:304` — the lone plain `throw new Error(...)` in lane sources violates the CutwrightError-only rule (`plan/quality.md` §1) even though currently unreachable — throw `CR-E0003` via `finding()` instead.

## Commands run and results

- `git -C /home/sina/projects/.worktrees/cutwright/lane-p3-c fetch -q origin` — no output (success).
- `git log --stat --oneline origin/integration..HEAD` — P3.03 (`7052ad4`), P3.04 (`b270f4d`), P3.06 (`87e17af`), P3.05 (`63fa47b`, fixes `0a80d45`, `feae31c`) merges present, matching ledger DONE lines.
- `git diff --stat origin/integration..HEAD` — `68 files changed, 7044 insertions(+), 1 deletion(-)` (text package, story block, corpus, goldens; largest golden 110,975 bytes, under the 200 KB ceiling).
- `git rev-parse HEAD` / `origin/integration` — `2b4d25094cdc5e52494a8147dd1cc68458c62519` / `34218048f49e149b2a70f73c5301cc1e9dcc1f89`.
- Lane suite / real-world tests (`quality.md` §4 item 2) — not run: this dispatch permits only reading files and read-only git; relied on the lead-run outputs recorded in `plan/ledger/C.md` lines 16, 21, 26, 36.

## Result
done: complete read-only lane review returned in template shape; test execution was prohibited by dispatch limits, so suite evidence rests on ledger lead-run outputs

## Changes
- none

## Checks
- git fetch -q origin: PASS (no output)
- git log/diff origin/integration..HEAD: PASS (68 files, 7044 insertions; HEAD 2b4d250)
- full lane test suite and P3 real-world tests: not run (dispatch limits this run to reading files and read-only git; ledger lead-run outputs cited instead)
- ASS golden visual inspection: PASS per root sign-off logged in plan/ledger/C.md:32 (not re-performed)

## Open questions
- At the P3 gate, register CR-E5302 for highlight-phrase errors and decide the replacement codes for ASS style and caption-timing structural errors currently using CR-E1001 (Lane A owns the registry)?
- Should the CR-E5301 registry hint be broadened to cover its phrase and count-below-one cases, or should chunk.ts pass per-occurrence hints instead?

VERDICT: approve
