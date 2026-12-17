# P14.04 soak test

- Reviewer: local accelerated soak harness (`tests/soak/index.ts`)
- Model: deterministic scripted clients and fake agent adapter
- Date: 2026-12-17T00:00:00.000Z
- Inputs read: `plan/testing.md` section 9 row S, `plan/tasks/P14.md` P14.04, `plan/templates/review.md`, `tests/soak/**` (branch `t/P14.04`, base `integration`)
- Verdict: changes (local harness only; staging runner ready for VM row S; staging VM row S not run)
- Environment: local-accelerated
- Started: 2026-12-17T00:00:00.000Z
- Duration: 24 h logical (tick 10 s)
- Local harness checks: **PASS**

## Findings

1. [blocker] Staging VM row S has not run for 24 real hours with real media nodes; only the local accelerated harness was evaluated. The staging runner (`tests/soak/staging-cli.ts`) now creates three projects, five operators, twenty edits with station-service fake drafts, drives the edits through real PostgreSQL worker queue jobs, kills a worker every two hours, restarts the server with `Last-Event-ID` SSE replay against a disk-persisted event log, and evaluates all ten row S checks; it must still run on the staging VM before P14.04 is complete or a root ruling must resolve the gap.
2. [major] The production CLI server still uses a process-local event log (D-34 `event_log` table not wired), so a real server restart cannot replay with `Last-Event-ID` until persistent event storage exists; the staging runner server child uses a durable file-backed event log for its replay check.

## Staging runner readiness

- `tests/soak/staging.ts` creates 3 projects, 5 operators and 20 fixture edits, creates station lines through the server station service and fake drafts through the station drafter, seeds and drives the 20 edits through real PostgreSQL worker queue jobs, runs the pressure window against the real scheduler gate, records worker kills and a server restart with durable `Last-Event-ID` SSE replay, and evaluates all ten row S checks through `evaluateSoakReport`.
- `renderStagingMarkdown` renders the review template findings and row S check verdicts and checks unique media edit coverage, so a 24-hour run with 24 media rows for 20 edits is not marked FAIL.
- Local checks: `pnpm exec vitest run --project scripts scripts/test/soak.test.ts --maxWorkers=2` passed all 15 tests, including the staging station/draft setup, staging-password SSE replay, queue plan and renderer regressions.
- Staging VM row S: not run in this environment (no staging VM access under the run limits); root ruling needed on whether to defer the 24-hour VM run or schedule it before the phase gate.

## Scenario numbers

| Fact | Value |
|---|---|
| Projects | 3 |
| Operators | 5 |
| Edits from fixtures | 20 |
| Jobs | 125 |
| Worker kills | 12 |
| Server restarts | 1 |
| Host pressure | 7200 s |
| Operator actions | 80 |

## Row S checks

| Id | Check | Verdict | Numbers | Evidence |
|---|---|---|---|---|
| no-job-lost-or-run-twice | No job lost or run twice | PASS | totalJobs=125, notDone=0, wrongCompletions=0 | 125 jobs, 0 not done, 0 with a wrong completion count. |
| pressure-backoff | No heavy or background claim during pressure | PASS | pressureSeconds=7200, pressureTicks=720, pressureClaims=1, forbiddenClaims=0, blockedHeavyCandidates=1, blockedBackgroundCandidates=2 | 7200 s pressure observed over 720 ticks, 1 allowed foreground claims, 0 forbidden claims, 1 heavy and 2 background candidates held back. |
| killed-worker-resume | Every killed job resumed without redoing finished nodes | PASS | kills=12, expectedKills=12, killedJobs=8, killedJobsDone=8, duplicateNodeExecutions=0, missingNodeExecutions=0 | 12 worker kills (12 expected), 8 killed jobs, 8 done, 0 repeated nodes, 0 missing nodes. |
| memory-caps | No process over its memory cap | PASS | samples=127, roles=3, overCap=0, maxPeakMb=213.234375 | 127 real process samples across 3 roles, 0 over cap, highest peak 213.234375 MB. |
| disk-reserve | Disk reserve never crossed | PASS | samples=146, minFreeBytes=301183623168, reserveBytes=50000000000, outputsWrittenBytes=210944, admissionChecks=96, admissionRefusals=48 | 146 free-space samples, minimum free 301183623168 bytes against reserve 50000000000 bytes after 210944 output bytes, 96 admissions checked and 48 refused. |
| fair-share | Equal-priority projects share slot-time within 20 percent | PASS | groups=1, projects=3, totalSlotSeconds=97800, maxDeviationFraction=0.0307 | 1 equal-priority groups, 3 projects: normal: Alpha reels=33600s, Beta stories=32100s, Gamma channel=32100s (3.1%); max deviation 3.1%. |
| urgent-next | Every urgent job claimed next | PASS | urgentJobs=3, urgentContention=3, violations=0 | 3 urgent jobs, 3 contested claims with urgent work waiting, 0 violations. |
| eta-accuracy | ETA within 25 percent for 90 percent of jobs | PASS | samples=125, withinTolerance=117, fraction=0.936 | 117 of 125 jobs within 25 percent (93.6%). |
| event-stream-reconnect | Event streams reconnect | PASS | serverRestarts=1, restartProcessVerified=true, disconnects=1, reconnects=1, replayedEvents=2, missedEvents=0, resyncs=0 | 1 disconnects, 1 reconnects, 2 replayed, 0 missed, 0 resyncs, 1 server restart. |
| api-p95 | API p95 under 300 ms during the soak | PASS | duringSoak=true, requests=244, p95Ms=12.86, limitMs=300 | 244 during-soak API requests, p95 12.86 ms (limit 300 ms). |

## Commands run

```text
$ CUTWRIGHT_SOAK_REPORT=plan/reviews/P14-soak.md pnpm soak
 ✓ |soak| tests/soak/run.test.ts (1 test)
local harness checks: PASS (10/10 passed)

$ pnpm exec vitest run --project scripts scripts/test/soak.test.ts
Test Files  1 passed (1)
Tests  12 passed (12)

$ node --experimental-transform-types --no-warnings tests/soak/child-bootstrap.mjs staging-cli.ts
not run: requires CUTWRIGHT_SOAK_STAGING=1 on the staging VM (row S pending)
```

## Measurements

- API requests: 244, p95: 12.86 ms
- Jobs done: 125 of 125
- Killed jobs: 8
- Memory samples: 127
- Minimum free disk: 301183623168 bytes (reserve 50000000000 bytes)
- Event reconnects: 1, replayed 2

## Operator actions by kind

- hold: 20
- note: 20
- direct-change: 20
- approve: 20

## Checks detail

- **no-job-lost-or-run-twice** (PASS): 125 jobs, 0 not done, 0 with a wrong completion count.
- **pressure-backoff** (PASS): 7200 s pressure observed over 720 ticks, 1 allowed foreground claims, 0 forbidden claims, 1 heavy and 2 background candidates held back.
- **killed-worker-resume** (PASS): 12 worker kills (12 expected), 8 killed jobs, 8 done, 0 repeated nodes, 0 missing nodes.
- **memory-caps** (PASS): 127 real process samples across 3 roles, 0 over cap, highest peak 213.234375 MB.
- **disk-reserve** (PASS): 146 free-space samples, minimum free 301183623168 bytes against reserve 50000000000 bytes after 210944 output bytes, 96 admissions checked and 48 refused.
- **fair-share** (PASS): 1 equal-priority groups, 3 projects: normal: Alpha reels=33600s, Beta stories=32100s, Gamma channel=32100s (3.1%); max deviation 3.1%.
- **urgent-next** (PASS): 3 urgent jobs, 3 contested claims with urgent work waiting, 0 violations.
- **eta-accuracy** (PASS): 117 of 125 jobs within 25 percent (93.6%).
- **event-stream-reconnect** (PASS): 1 disconnects, 1 reconnects, 2 replayed, 0 missed, 0 resyncs, 1 server restart.
- **api-p95** (PASS): 244 during-soak API requests, p95 12.86 ms (limit 300 ms).
