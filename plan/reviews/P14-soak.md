# P14.04 soak test

- Environment: local-accelerated
- Started: 2026-12-17T00:00:00.000Z
- Duration: 24 h logical (tick 10 s)
- Verdict: **PASS**
- Note: local accelerated harness validation; the wall-clock staging VM soak remains a separate run.

## Scenario numbers

| Fact | Value |
|---|---|
| Projects | 3 |
| Operators | 5 |
| Edits from fixtures | 20 |
| Jobs | 124 |
| Worker kills | 12 |
| Server restarts | 1 |
| Host pressure | 7200 s |
| Operator actions | 80 |

## Row S checks

| Id | Check | Verdict | Numbers | Evidence |
|---|---|---|---|---|
| no-job-lost-or-run-twice | No job lost or run twice | PASS | totalJobs=124, notDone=0, wrongCompletions=0 | 124 jobs, 0 not done, 0 with a wrong completion count. |
| pressure-backoff | No heavy or background claim during pressure | PASS | pressureSeconds=7200, forbiddenClaims=0, blockedHeavyCandidates=1, blockedBackgroundCandidates=1 | 7200 s pressure simulated, 0 forbidden claims, 1 heavy and 1 background candidates held back. |
| killed-worker-resume | Every killed job resumed without redoing finished nodes | PASS | kills=12, expectedKills=12, killedJobs=8, killedJobsDone=8, duplicateNodeExecutions=0, missingNodeExecutions=0 | 12 worker kills (12 expected), 8 killed jobs, 8 done, 0 repeated nodes, 0 missing nodes. |
| memory-caps | No process over its memory cap | PASS | samples=124, overCap=0, maxPeakMb=2908 | 124 process samples, 0 over cap, highest peak 2908 MB. |
| disk-reserve | Disk reserve never crossed | PASS | minFreeBytes=94692618240, reserveBytes=50000000000, outputsWrittenBytes=25307381760 | minimum free 94692618240 bytes against reserve 50000000000 bytes after 25307381760 output bytes. |
| fair-share | Equal-priority projects share slot-time within 20 percent | PASS | projects=3, totalSlotSeconds=97500, maxDeviationFraction=0.0246 | 3 equal-priority projects, slot-second shares Alpha reels=33300s, Beta stories=32100s, Gamma channel=32100s, max deviation 2.5%. |
| urgent-next | Every urgent job claimed next | PASS | urgentJobs=3, urgentContention=3, violations=0 | 3 urgent jobs, 3 contested claims with urgent work waiting, 0 violations. |
| eta-accuracy | ETA within 25 percent for 90 percent of jobs | PASS | samples=124, withinTolerance=114, fraction=0.9194 | 114 of 124 jobs within 25 percent (91.9%). |
| event-stream-reconnect | Event streams reconnect | PASS | serverRestarts=1, disconnects=1, reconnects=1, replayedEvents=1, missedEvents=0, resyncs=0 | 1 disconnects, 1 reconnects, 1 replayed, 0 missed, 0 resyncs, 1 server restart. |
| api-p95 | API p95 under 300 ms during the soak | PASS | requests=100, p95Ms=1.42, limitMs=300 | 100 API requests, p95 1.42 ms (limit 300 ms). |

## Measurements

- API requests: 100, p95: 1.42 ms
- Jobs done: 124 of 124
- Killed jobs: 8
- Memory samples: 124
- Minimum free disk: 94692618240 bytes (reserve 50000000000 bytes)
- Event reconnects: 1, replayed 1

## Operator actions by kind

- hold: 20
- note: 20
- direct-change: 20
- approve: 20

## Checks detail

- **no-job-lost-or-run-twice** (PASS): 124 jobs, 0 not done, 0 with a wrong completion count.
- **pressure-backoff** (PASS): 7200 s pressure simulated, 0 forbidden claims, 1 heavy and 1 background candidates held back.
- **killed-worker-resume** (PASS): 12 worker kills (12 expected), 8 killed jobs, 8 done, 0 repeated nodes, 0 missing nodes.
- **memory-caps** (PASS): 124 process samples, 0 over cap, highest peak 2908 MB.
- **disk-reserve** (PASS): minimum free 94692618240 bytes against reserve 50000000000 bytes after 25307381760 output bytes.
- **fair-share** (PASS): 3 equal-priority projects, slot-second shares Alpha reels=33300s, Beta stories=32100s, Gamma channel=32100s, max deviation 2.5%.
- **urgent-next** (PASS): 3 urgent jobs, 3 contested claims with urgent work waiting, 0 violations.
- **eta-accuracy** (PASS): 114 of 124 jobs within 25 percent (91.9%).
- **event-stream-reconnect** (PASS): 1 disconnects, 1 reconnects, 1 replayed, 0 missed, 0 resyncs, 1 server restart.
- **api-p95** (PASS): 100 API requests, p95 1.42 ms (limit 300 ms).
