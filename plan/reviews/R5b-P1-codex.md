Reviewed 46 files at `phase-1` across schema, core, CLI, and the three P0 scripts. The P0 and P1 ledgers record passing phase gates. This review was static.

## Blockers

1. **Resume can silently reuse stale outputs.** The executor trusts a `done` record without checking the current cache key or verifying the output files. A changed input, a missing file, or a forced upstream rerun can leave downstream nodes marked complete against stale bytes. Validate resumed nodes in dependency order using current input hashes and verified outputs, then rerun nodes whose records are invalid. [executor.ts:456](/home/sina/projects/.worktrees/cutwright/integration/packages/core/src/executor.ts:456)
2. **Stale-lock recovery can admit two live owners.** Two waiters can both read the stale record. If one replaces it before the second unlinks it, the second deletes the new live lock. Use an OS lock held on a persistent inode, with the same locking protocol for Studio GPU jobs. [locks.ts:462](/home/sina/projects/.worktrees/cutwright/integration/packages/core/src/locks.ts:462)
3. **Executor cleanup can escape the work directory.** The compiler incorporates source IDs into node IDs, and the executor uses those IDs in paths passed to recursive removal. Use generated temporary directories and encode node IDs and port names as collision-free filename components. [compile.ts:1144](/home/sina/projects/.worktrees/cutwright/integration/packages/core/src/compile.ts:1144), [executor.ts:886](/home/sina/projects/.worktrees/cutwright/integration/packages/core/src/executor.ts:886)
4. **Cache writes can publish truncated blobs under the full-content hash.** `FileHandle.write` can report a short write, but the cache hashes and counts the whole chunk. The action index writer also ignores the returned byte count. Use complete-write APIs or loop until every byte is written before syncing and renaming. [cache.ts:404](/home/sina/projects/.worktrees/cutwright/integration/packages/core/src/cache.ts:404), [cache.ts:847](/home/sina/projects/.worktrees/cutwright/integration/packages/core/src/cache.ts:847)

## Majors

1. **Multi-source plans drop every alignment except the last.** The first shared node consumes `lastTemplated`, leaving earlier sources disconnected from the target even when segments reference them. Fan in the per-source assets and test reachability from every used source. [compile.ts:1215](/home/sina/projects/.worktrees/cutwright/integration/packages/core/src/compile.ts:1215)
2. **The cache key omits the execution frame rate.** A node reading `ctx.rate` can receive a cached result from a different rate with identical params and input hashes. Include the normalized rate in the shared key calculation used by execution and plan explanations. [executor.ts:819](/home/sina/projects/.worktrees/cutwright/integration/packages/core/src/executor.ts:819), [graph.ts:1275](/home/sina/projects/.worktrees/cutwright/integration/packages/core/src/graph.ts:1275)
3. **Cache pruning races with publishing and reading.** Prune can delete a newly written blob before its action is committed, or remove a blob between lookup and copy. Coordinate these operations with a workspace cache lock or reader leases and an atomic action commit. [cache.ts:646](/home/sina/projects/.worktrees/cutwright/integration/packages/core/src/cache.ts:646), [cache.ts:694](/home/sina/projects/.worktrees/cutwright/integration/packages/core/src/cache.ts:694), [executor.ts:666](/home/sina/projects/.worktrees/cutwright/integration/packages/core/src/executor.ts:666)
4. **A failed node can leave a partial set of final outputs.** Outputs are renamed individually. If a later rename fails, earlier final files remain visible. Stage all ports in one generation directory and publish that directory or its manifest atomically. [executor.ts:751](/home/sina/projects/.worktrees/cutwright/integration/packages/core/src/executor.ts:751)
5. **Execution bypasses registered parameter schemas.** The executor checks that the kind exists, then passes raw `spec.params` into the node. Parse every selected node’s params before acquiring locks or starting work, and use the parsed values for both hashing and execution. [executor.ts:365](/home/sina/projects/.worktrees/cutwright/integration/packages/core/src/executor.ts:365), [executor.ts:889](/home/sina/projects/.worktrees/cutwright/integration/packages/core/src/executor.ts:889)
6. **A human gate cannot advance when its file appears.** Every pending human gate unconditionally returns exit 3. Validate the gate file on resume and execute or materialize the gate’s outputs before scheduling dependents. [executor.ts:1002](/home/sina/projects/.worktrees/cutwright/integration/packages/core/src/executor.ts:1002)
7. **NTSC aliases compile to the wrong rational rates.** For `29.97`, the compiler uses `2997/100`. At 1,001 seconds, the exclusive end floors to frame 29,999 instead of 30,000 at `30000/1001`. Map supported NTSC aliases to the existing exact rate constants before handling other decimals. [compile.ts:503](/home/sina/projects/.worktrees/cutwright/integration/packages/core/src/compile.ts:503)
8. **An inherited preset cannot override a single nested field.** A creator preset that sets only `sound.master.lufs` fails YAML validation before inheritance can fill in the other fields. Use a recursive partial schema for layers that accepts deletion markers where supported, then validate the full merged preset. [preset.ts:459](/home/sina/projects/.worktrees/cutwright/integration/packages/schema/src/preset.ts:459), [preset.ts:341](/home/sina/projects/.worktrees/cutwright/integration/packages/cli/src/commands/preset.ts:341)
9. **Expanded environment values can appear in findings.** The preset resolver includes the expanded `paths.presets` value in the missing-file message and structured location. Retain the raw path and variable names for diagnostics, and use the expanded path only for filesystem operations. [preset.ts:301](/home/sina/projects/.worktrees/cutwright/integration/packages/cli/src/commands/preset.ts:301), [preset.ts:326](/home/sina/projects/.worktrees/cutwright/integration/packages/cli/src/commands/preset.ts:326)
10. **JSON help and version output break the envelope contract.** `--json --help` and `--json --version` let Commander write plain text and then return early. Route these responses through the envelope renderer when JSON mode is active. [main.ts:262](/home/sina/projects/.worktrees/cutwright/integration/packages/cli/src/main.ts:262), [main.ts:334](/home/sina/projects/.worktrees/cutwright/integration/packages/cli/src/main.ts:334)
11. **`init` can create a workspace that fails lint.** A directory named `123` becomes the unquoted YAML value `name: 123`, which parses as a number. Serialize the scaffold with the YAML library so names are preserved as strings. [init.ts:41](/home/sina/projects/.worktrees/cutwright/integration/packages/cli/src/commands/init.ts:41)
12. **The secret scan can pass while staged content still contains a credential.** It lists tracked paths but reads the working copy. A local correction made after staging can hide the staged finding. Scan blobs from the index for staged checks and from the target commit in CI, and fail if a blob cannot be read. [scan-secrets.mjs:106](/home/sina/projects/.worktrees/cutwright/integration/scripts/scan-secrets.mjs:106), [scan-secrets.mjs:126](/home/sina/projects/.worktrees/cutwright/integration/scripts/scan-secrets.mjs:126)

VERDICT: changes

## Result
done: Completed the read-only P0+P1 review and found four blockers.

## Changes
- none

## Checks
- `git diff --check phase-0..phase-1`: PASS
- Finding registry and documentation inventory: PASS (50 referenced codes accounted for)
- `COVERAGE_ENFORCE=1 bash scripts/ci.sh`: not run (reading files and read-only Git only)
- `pnpm test:real`: not run (reading files and read-only Git only)

## Open questions
- none
