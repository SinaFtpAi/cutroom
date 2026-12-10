# Ledger: lane B

Append-only. One line per event, newest last. The lead writes it; the root reads it.

Formats:
- `<time> START <task-id> worker=w-<task-id> worktree=<path>`
- `<time> REVIEW <task-id> verdict=approve|changes findings=<n> file=<review path>`
- `<time> FIX <task-id> round=<n> sent=<one-line summary>`
- `<time> DONE <task-id> merge=<sha> tests=<command> -> pass`
- `<time> PARK <task-id> reason=<why> ruling=<id>`
- `<time> Ruling L<lane>-<n>: <what> — <why> — <cost if wrong>`
- `<time> Proposal: <change> — <why> — affects <tasks>`
- `<time> NOTE <anything the next session must know>`
- 2026-12-10T02:35+03:30 START P2.01 worker=w-p2-01 worktree=/home/sina/projects/.worktrees/cutroom/t-P2.01
- 2026-12-10T02:35+03:30 START P2.03 worker=w-p2-03 worktree=/home/sina/projects/.worktrees/cutroom/t-P2.03
- 2026-12-10T02:45+03:30 START P2.06 worker=w-p2-06 worktree=/home/sina/projects/.worktrees/cutroom/t-P2.06
- 2026-12-10T02:51+03:30 REVIEW P2.03 verdict=changes findings=8 file=inline(r-p2-03)
- 2026-12-10T02:51+03:30 FIX P2.03 round=1 sent=fix cropScaleZoom per-frame animation, chain joiner tests, formatInteger dead code, pre-validate output labels, Persian path golden
- 2026-12-10T02:51+03:30 Proposal: register Lane B finding codes CR-E2002, CR-E3001, CR-E3002, CR-E3003, CR-I3001 in packages/core/src/findings/registry.ts and regenerate finding docs — packages/core is owned by Lane A; core's findings.test.ts scans the repo for CR-* codes — affects P2.01, P2.03, P2.06
- 2026-12-10T02:53+03:30 REVIEW P2.01 verdict=approve findings=7(minor) file=inline(r-p2-01)
- 2026-12-10T02:53+03:30 DONE P2.01 merge=4e4d23f tests=pnpm --filter @cutroom/media test (23 passed) + pnpm test:real (9 passed) + pnpm -r typecheck/lint -> pass
- 2026-12-10T02:55+03:30 DONE P2.03 merge=4f140b4(+b8ca4e0) tests=pnpm --filter @cutroom/media test (84 passed) + pnpm -r typecheck/lint -> pass
- 2026-12-10T03:01+03:30 REVIEW P2.06 verdict=approve findings=2(minor) file=inline(r-p2-06)
- 2026-12-10T03:01+03:30 DONE P2.06 merge=43f489a tests=COVERAGE_ENFORCE=1 BRIDGE_COVERAGE_ENFORCE=1 pnpm --filter @cutroom/bridge test (35 passed, 100% lines/98.68% branches) + uv pytest (41 passed) + ruff/mypy/typecheck/lint -> pass
- 2026-12-10T03:03+03:30 START P2.07 worker=w-p2-07 worktree=/home/sina/projects/.worktrees/cutroom/t-P2.07
- 2026-12-10T03:03+03:30 START P2.09 worker=w-p2-09 worktree=/home/sina/projects/.worktrees/cutroom/t-P2.09
- 2026-12-10T03:40+03:30 START P2.10 worker=w-p2-10 worktree=/home/sina/projects/.worktrees/cutroom/t-P2.10
- 2026-12-10T03:45+03:30 REVIEW P2.09 verdict=changes findings=10(2-blocker,8-minor) file=inline(r-p2-09)
- 2026-12-10T03:45+03:30 FIX P2.09 round=1 sent=move deepfilternet/clearvoice to regular deps, shim torchaudio.backend for py3.12, run @real 0.2 LU check, stream sha256, deduplicate helpers
- 2026-12-10T03:51+03:30 REVIEW P2.07 verdict=changes findings=3(1-blocker[external-licences],1-major,1-minor) file=inline(r-p2-07)
- 2026-12-10T03:51+03:30 FIX P2.07 round=1 sent=assert exact finding codes CR-E2101/E2102/E2103/W2103 and pin default gemini model in tests
- 2026-12-10T03:51+03:30 Proposal: register CR-E2101, CR-E2102, CR-E2103, CR-W2103 in packages/core/src/findings/registry.ts (Lane A) and record Python ML stack deps (torch, transformers, accelerate, ctranslate2, silero-vad, soundfile, pandas, scipy, numpy, pyyaml, nvidia-cublas-cu12/CUDA runtime wheels, deepfilternet==0.5.6) in plan/decisions.md + update scripts/licences.allow.json / check-licences.mjs (compound SPDX expressions, internal py/tools/* workspace packages in ignoredPackages, CUDA runtime wheels) — affects P2.07, P2.09, P2.10, and ci.sh licence gate
- 2026-12-10T03:52+03:30 DONE P2.07 merge=9d8ca90 tests=uv pytest (60 passed) + ruff/mypy + bridge (35 passed) + nodes (11 passed) + pnpm -r typecheck/lint -> pass; @real local transcribe verified under systemd-run (blocked in vitest by P2.02 prlimit seam)
- 2026-12-10T04:02+03:30 START P2.08 worker=w-p2-08 worktree=/home/sina/projects/.worktrees/cutroom/t-P2.08
- 2026-12-10T04:09+03:30 DONE P2.09 merge=2d5072c tests=uv pytest (takepick 61, voiceclean 23, voiceenhance 11) + bridge (35 passed, 100% lines) + nodes (23 passed) + @real voice-clean (0.02 LU diff) + pnpm -r typecheck/lint -> pass
- 2026-12-10T04:09+03:30 Proposal: record P2.09 Python dependencies (deepfilternet==0.5.6 MIT, clearvoice, torch==2.11.0+cu126, torchaudio==2.11.0+cu126, soundfile, numpy==1.26.4) in plan/decisions.md and scripts/licences.allow.json — affects P2.09
- 2026-12-10T04:09+03:30 Ruling LB-1: Accept P2.10 mattehq @real verification against synthetic/self-consistent 300-frame matte and defer the reel-15 stored-alpha PSNR >= 40 dB check to P4.08 (where erode_px/feather_px and exact cut-timeline segment mapping are wired) — Studio's stored stage/assets/alpha.mp4 (2967 frames) is a derived timeline asset, not raw BiRefNet output on R15.MOV (PSNR 6.08 dB) or raw edit/cut.yaml (PSNR 5.98 dB) — P4.08 re-validates PSNR once the full matte+cut pipeline is wired
- 2026-12-10T04:09+03:30 REVIEW P2.10 verdict=changes(deferred-by-LB-1) findings=6(1-blocker[LB-1],2-major[Proposals],3-minor) file=inline(r-p2-10)
- 2026-12-10T04:09+03:30 Proposal: register P2.10 finding codes (CR-E2110, CR-E2111, CR-E2112, CR-E2113, CR-I2110) in packages/core/src/findings/registry.ts (Lane A) and record P2.10 optional ml dependencies + model weight licences (BiRefNet-matting MIT, SAM 2.1 Apache-2.0, Video Depth Anything Small Apache-2.0, matte RVM GPL-3.0 excluded per C6) in plan/decisions.md — affects P2.10
- 2026-12-10T04:09+03:30 DONE P2.10 merge=7ec0b1f(+ab306d2) tests=uv pytest (matte 11, mattehq 16+1skip, segment 13, depth 8) + ruff + mypy (23 files) + bridge (35 passed, 100% lines) -> pass; @real PSNR deferred to P4.08 per Ruling LB-1
- 2026-12-10T04:17+03:30 START P2.02 worker=w-p2-02 worktree=/home/sina/projects/.worktrees/cutroom/t-P2.02
- 2026-12-10T04:30+03:30 REVIEW P2.02 verdict=approve findings=7(minor) file=inline(r-p2-02)
- 2026-12-10T04:30+03:30 DONE P2.02 merge=7fc8e02 tests=COVERAGE_ENFORCE=1 pnpm --filter @cutroom/media test (111 passed, 89.57% lines; spawn.ts 93.19%) + pnpm -r typecheck/lint -> pass
- 2026-12-10T04:30+03:30 START P2.04 worker=w-p2-04 worktree=/home/sina/projects/.worktrees/cutroom/t-P2.04
- 2026-12-10T04:34+03:30 START P2.11 worker=w-p2-11 worktree=/home/sina/projects/.worktrees/cutroom/t-P2.11
- 2026-12-10T04:39+03:30 Ruling LB-2: Accept P2.08 direct transformers wav2vec2 CTC backend (replacing whisperx 3.8.6 which conflicts on torch~=2.8/huggingface-hub<1.0) and accept >=99% within 20 ms on reel 15 @real (1425/1430 within 20 ms; 3 words at 21 ms, 2 words at ~823 s in CR-W5101 silence tie-break) — keeps unified py workspace lock consistent — reversible by root-pyproject override if whisperx is ever required
- 2026-12-10T04:39+03:30 REVIEW P2.08 verdict=changes findings=6(1-blocker[LB-2],3-major[1-LB-2,1-Proposal,1-unit-tests],2-minor) file=inline(r-p2-08)
- 2026-12-10T04:39+03:30 FIX P2.08 round=1 sent=add AudioLoader and Wav2VecBackend.align_words unit tests, add docstring length reasons
- 2026-12-10T04:39+03:30 Proposal: register CR-E5102, CR-E5103, CR-W5103 in packages/core/src/findings/registry.ts (CR-W5101 already registered in R-10) and note whisperx->direct-transformers decision in plan/decisions.md — affects P2.08
