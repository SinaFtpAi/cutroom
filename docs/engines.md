# Engine defaults

This page records the CPU engine choices of every node kind and the bench evidence behind them
(task P8.12, feature F-90, `factory.md` section 8). `cutwright bench` measures an engine on the fixed
fixtures of `bench/fixtures.yaml` and writes `bench/<host>.json`; `device: auto` and the no-preset
path of `packages/core/src/engines.ts` read only the report whose `host` equals this machine's key.
This page is the human summary of that report plus the parked rulings for every gap it exposes.

## Machine and command

| Field    | Value                                                                     |
| -------- | ------------------------------------------------------------------------- |
| Host key | `DESKTOP-0JAV72Q--12th Gen Intel(R) Core(TM) i7-12700K`                   |
| CPU      | 12th Gen Intel Core i7-12700K, 12 cores (20 threads), no CUDA torch build |
| Memory   | 23 GiB, shared with other workers during the run                          |
| Date     | 2026-12-14                                                                |
| Command  | `node --experimental-transform-types packages/cli/bin/cutwright bench`    |
| Report   | `bench/DESKTOP-0JAV72Q--12th-Gen-Intel-R-Core-TM-i7-12700K.json`          |
| Runs     | 135 total: 5 ok, 1 failed, 129 skipped                                    |

The bench runs one engine at a time under the heavy lock. A skipped run means the fixture does not
apply to that node, a Python tool env was not synced, a reference or key is missing, or no bench
runner exists for that engine yet. A skipped run is not evidence of quality, so it never moves a
default.

## How a CPU default is chosen

1. The first registry entry of a node kind is its registry default (`ENGINE_REGISTRY` order).
2. A bench entry for this host with `qualityPass: true` lets `device: auto` take that engine and
   device; with no preset engine, the fastest passing bench entry wins.
3. A bench entry with `qualityPass: false` is never chosen automatically.
4. An engine with no measured quality (no reference) carries no verdict and is not a pass.

## Measured engines

Seconds per input second is wall time divided by fixture length; peak memory is the highest run of
that engine. Quality is the registry metric against the registry reference.

| node        | engine               | fixture          | s per input s | peak MB      | quality                                    | verdict    |
| ----------- | -------------------- | ---------------- | ------------- | ------------ | ------------------------------------------ | ---------- |
| transcribe  | taraneh              | talking-head-10s | 10.68         | 16312        | word_error_rate 0.304 (limit 0.15)         | fail       |
| transcribe  | taraneh              | reel-60s         | not measured  | not measured | run killed (exit null) after 253.6 s       | fail       |
| align       | wav2vec2-persian-ctc | talking-head-10s | 1.11          | 1753         | words_within_20ms_ratio 0.348 (limit 0.99) | fail       |
| align       | wav2vec2-persian-ctc | reel-60s         | 0.22          | 2192         | words_within_20ms_ratio 0.541 (limit 0.99) | fail       |
| voice-clean | deepfilternet        | talking-head-10s | 0.18          | 387          | none (no quality reference)                | no verdict |
| voice-clean | deepfilternet        | reel-60s         | 0.04          | 892          | none (no quality reference)                | no verdict |

`taraneh-ct2-int8` (P8.04), `whisper`, `gemini` (no `OPENROUTER_API_KEY`), `ffmpeg-eq`,
`mossformer2`, `mattehq`, `mediapipe-face`, `matte-head`, `sam2.1-large` and
`video-depth-anything-small` recorded skipped runs: their bench runners or fixtures are not on
this base branch yet. `ffmpeg`, HyperFrames and internal kinds recorded skipped runs because no
fixture in `bench/fixtures.yaml` names their node kind and their only quality check is
`output_produced`.

## Defaults per node

Every node below ends in a parked ruling because no engine of it has a passing bench entry on this
host. The default is the registry default (first entry), which is what `doctor` prints today.

| node           | engines                                    | chosen default             | device | evidence                      | ruling |
| -------------- | ------------------------------------------ | -------------------------- | ------ | ----------------------------- | ------ |
| ingest         | ffmpeg                                     | ffmpeg                     | cpu    | none, no fixture              | R-5    |
| proxy          | ffmpeg                                     | ffmpeg                     | cpu    | none, no fixture              | R-5    |
| transcribe     | taraneh, taraneh-ct2-int8, whisper, gemini | taraneh                    | cpu    | WER 0.304, 60 s killed        | R-1    |
| align          | wav2vec2-persian-ctc                       | wav2vec2-persian-ctc       | cpu    | ratio 0.35 and 0.54           | R-2    |
| match-takes    | takepick                                   | takepick                   | cpu    | none, no fixture              | R-5    |
| picks          | picks                                      | picks                      | cpu    | none, no fixture              | R-5    |
| cut-plan       | cut-plan                                   | cut-plan                   | cpu    | none, no fixture              | R-5    |
| cut-reel       | ffmpeg                                     | ffmpeg                     | cpu    | none, no fixture              | R-5    |
| punch          | ffmpeg                                     | ffmpeg                     | cpu    | none, no fixture              | R-5    |
| voice-clean    | deepfilternet, ffmpeg-eq                   | deepfilternet              | cpu    | time only, no verdict         | R-3    |
| voice-enhance  | mossformer2                                | mossformer2                | cpu    | skipped, no wav fixture       | R-4    |
| tighten        | tighten                                    | tighten                    | cpu    | none, no fixture              | R-5    |
| grade          | ffmpeg                                     | ffmpeg                     | cpu    | none, no fixture              | R-5    |
| base           | ffmpeg                                     | ffmpeg                     | cpu    | none, no fixture              | R-5    |
| matte          | mattehq                                    | mattehq                    | cpu    | skipped, no runner            | R-4    |
| head-track     | mediapipe-face, matte-head                 | mediapipe-face             | cpu    | skipped, no runner            | R-4    |
| camera         | camera                                     | camera                     | cpu    | none, no fixture              | R-5    |
| reframe        | reframe                                    | reframe                    | cpu    | none, no fixture              | R-5    |
| captions       | hyperframes, libass                        | hyperframes                | cpu    | none, no fixture              | R-5    |
| overlay        | ffmpeg                                     | ffmpeg                     | cpu    | none, no fixture              | R-5    |
| cues           | cues                                       | cues                       | cpu    | none, no fixture              | R-5    |
| compose-layers | hyperframes                                | hyperframes                | cpu    | none, no fixture              | R-5    |
| render-layer   | hyperframes                                | hyperframes                | cpu    | none, no fixture              | R-5    |
| composite      | ffmpeg                                     | ffmpeg                     | cpu    | none, no fixture              | R-5    |
| music          | music                                      | music                      | cpu    | none, no fixture              | R-5    |
| sfx            | sfx                                        | sfx                        | cpu    | none, no fixture              | R-5    |
| mix            | ffmpeg                                     | ffmpeg                     | cpu    | none, no fixture              | R-5    |
| loudness       | ffmpeg                                     | ffmpeg                     | cpu    | none, no fixture              | R-5    |
| encode         | libx264                                    | libx264                    | cpu    | none, no fixture              | R-5    |
| audio-chain    | ffmpeg                                     | ffmpeg                     | cpu    | none, no fixture              | R-5    |
| encode-final   | ffmpeg                                     | ffmpeg                     | cpu    | none, no fixture              | R-5    |
| export-qa      | export-qa                                  | export-qa                  | cpu    | none, no fixture              | R-5    |
| cue-qa         | cue-qa                                     | cue-qa                     | cpu    | none, no fixture              | R-5    |
| stills         | ffmpeg                                     | ffmpeg                     | cpu    | none, no fixture              | R-5    |
| contact-sheet  | ffmpeg                                     | ffmpeg                     | cpu    | none, no fixture              | R-5    |
| cover          | cover                                      | cover                      | cpu    | none, no fixture              | R-5    |
| review-pack    | review-pack                                | review-pack                | cpu    | none, no fixture              | R-5    |
| segment        | sam2.1-large                               | sam2.1-large               | cpu    | skipped, no fixture or runner | R-4    |
| depth          | video-depth-anything-small                 | video-depth-anything-small | cpu    | skipped, no fixture or runner | R-4    |

## Parked rulings

These name the gap that keeps a node from a passing CPU default. They are proposals for the lane
owner (P8.04, P8.05, P8.07, P8.09, P8.10, P8.11) and the phase root; this task changes no code.

- **R-1 Transcribe has no passing CPU engine.** `taraneh` scores word error rate 0.304 against the
  sliced reference (limit 0.15) and the 60 s run was killed after 253.6 s with exit code null while
  its 10 s run peaked at 16.3 GB on a 23 GiB shared host. `taraneh-ct2-int8` from P8.04 is
  registered but has no bench runner on this base, `whisper` has no runner, and `gemini` needs
  `OPENROUTER_API_KEY`. Gap: land the P8.04 runner, rerun both fixtures, and confirm the WER
  reference slice; until then the CPU default stays `taraneh` unproven and the 60 s run needs a
  memory cap below the host size.
- **R-2 Align misses its 20 ms gate.** `wav2vec2-persian-ctc` timed 34.8 percent and 54.1 percent
  of words within 20 ms (limit 99 percent) on the two manifest fixtures. The runtime is good (1.11
  and 0.22 s per input second, under 2.2 GB), so the gap is scoring or alignment quality. P8.05
  must rerun the `@real` reel 15 check and either fix the reference slice or the engine before this
  default is called passing.
- **R-3 Voice-clean has no quality reference.** `deepfilternet` runs at 0.18 and 0.04 s per input
  second under 0.9 GB, but `snr_improvement_db` cannot be scored because no noisy speech fixture
  carries a clean reference. Gap: add that fixture (or a `@real` reference) so the bench can pass
  or fail the engine; it stays the default meanwhile.
- **R-4 Model engines without a bench runner or fixture.** `mattehq`, `mediapipe-face`,
  `matte-head`, `sam2.1-large`, `video-depth-anything-small` and `mossformer2` recorded skipped
  runs only (`no bench runner registered`, no applicable fixture, or no wav input for
  voice-enhance). Their defaults are registry defaults with no measured verdict. Gap: P8.07,
  P8.09, P8.10 and P8.11 land the runners and fixtures; P8.12's merged rerun then replaces this
  ruling.
- **R-5 Internal and ffmpeg kinds are not benched.** Their quality check is `output_produced`
  against a synthetic fixture, and `bench/fixtures.yaml` names no applicable node, so the bench
  cannot score them. Their correctness rests on the package test suites and golden renders, not on
  this report. Gap: either add one synthetic smoke fixture per internal kind or declare in the
  bench schema that these kinds are covered by tests only; the owner is P14.02 with the bench
  maintainers.

## What must be rerun on the factory server (P14.02)

The report above is one desktop, not the server. On the factory server, after its tool envs and
models are in place, rerun the full bench and replace this page's numbers with that host's report:

1. `node --experimental-transform-types packages/cli/bin/cutwright bench` and check
   `bench/<server-host>.json` has one entry per node, engine and device.
2. Rerun the engines added after this branch: `taraneh-ct2-int8` (P8.04), the ONNX align second
   engine if P8.05 kept it, `birefnet-lite-onnx` and `key` (P8.07), `mediapipe-face` (P8.09),
   `dav2-small-onnx`, `vda-small` and `sam21-tiny` (P8.10), and the voice tools on cut audio
   (P8.11).
3. Score the matte, head-track, segment and depth engines against their references on the server,
   and confirm `taraneh-ct2-int8` and `birefnet-lite-onnx` become the CPU defaults only after a
   passing entry.
4. Check that the report's `host` equals the server's `benchHostKey()` (its file name,
   `bench/<server-host>.json`, is that key sanitized) and commit that file; `device: auto`
   reads only that report. The server config records the chosen engines and pool slots, not
   the host key, because `benchHostKey()` derives the key from the server's hostname plus its
   CPU model.
5. Repeat the transcribe 60 s fixture under the server's memory slice (C9) so a killed run is not
   mistaken for a slow one.

## Doctor

`cutwright doctor` prints one line per node: node, engine, device, runtime and why it was chosen
(`preset`, `bench`, or `registry-default`). On this host every line reads `registry-default`
because no engine has a passing bench entry.
