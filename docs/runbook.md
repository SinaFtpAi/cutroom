# Workstation runbook

How to keep one local Cutwright machine healthy for editing, rendering and
testing. This page covers a workstation: the machine that runs
`cutwright run`, `cutwright qa`, `cutwright bench` and the real-world tests. A
factory server has its own install, upgrade, rollback, backup, restore and
secret rotation procedures in the [Cutwright server runbook](runbook-server.md).
Do not copy server procedures onto a workstation or workstation cache steps
onto a server.

Setup and tool minimums live in [setup](setup.md).

## Routine checks

Run these from the Cutwright checkout root before a day of work or after a
tool upgrade:

```bash
bash setup.sh --check-only
./packages/cli/bin/cutwright doctor
```

`--check-only` writes nothing and installs nothing. `doctor` reports the
tools, HyperFrames version and browser, pinned fonts, the memory-cap
mechanism, disk space, lock directories and optional GPU support. Missing
GPU support is a warning with a CPU fallback. Every failed check carries a
finding code and an exact fix hint; the [finding reference](reference/findings.md)
lists all codes.

Run `./packages/cli/bin/cutwright doctor --fix` when the report names a
project-local dependency or font. It applies project-local repairs itself and
prints system commands for you to run; it never executes system commands.

## Machine locks

Three filesystem locks coordinate processes on one machine. They use an OS
`flock` on a persistent file, so a process that exits or is killed releases
its lock in the kernel and never orphans it. Lock files are never deleted:
the persistent inode is what waiters and holders share. Read the lock record
to see the holder's pid and host, and stop only a process you own by its
exact pid.

- **Heavy lock** (`~/.cache/cutwright/heavy.lock`): serializes every node that
  declares `heavy: true`, such as rendering, compositing, encoding, audio
  mix, transcription and analysis, so one heavy node runs at a time across
  the machine. Waiters poll until the lock is free and stop cleanly when the
  run is interrupted. The lock protocol is shared with the Python tools.
- **GPU lock** (`~/.cache/sina-tools/gpu.lock`): serializes GPU users across
  the machine under the same shared protocol. A node that declares a GPU
  takes it; CPU paths do not need it.
- **Per-edit run lock** (`<edit>/.cutwright/lock`): refuses a second
  `cutwright run` of the same edit while a live process holds it, reporting
  `CR-E4301` with the holder's pid and host. Another edit can still run,
  subject to the machine locks. A diagnostic record left by a dead process
  is taken over with an informational `CR-I4301` finding.

`cutwright doctor` checks that both lock directories can be created and
written (`CR-E9125`). If it reports a failure, run the printed fix command:

```bash
mkdir -p ~/.cache/cutwright ~/.cache/sina-tools && chmod u+w ~/.cache/cutwright ~/.cache/sina-tools
```

A waiting run is normal when another heavy or GPU node holds a lock. Do not
delete a lock file to skip the wait: the kernel `flock`, not the file's
presence, decides ownership.

## Memory, decoder and disk limits

Cutwright bounds the machine's heavy work with a small set of declared limits
(constitution C9). A node declares its resource needs in its node
definition; the executor enforces them before and during the run.

- **Memory caps.** Every child process of a node runs under a memory cap.
  The preferred mechanism is a systemd user scope
  (`systemd-run --user --scope` with `MemoryMax=<node memory>M` and
  `MemorySwapMax=0`); the fallback is `prlimit --as=<bytes>`. `cutwright
doctor` reports which mechanism is active. If no mechanism works, doctor
  fails with `CR-E9122`; a process killed for exceeding its cap reports
  `CR-E9101` with the cap in the hint.
- **Run concurrency.** `cutwright run` defaults to one concurrent node.
  `--jobs N` allows up to `N` nodes to run at once and raises the run's memory
  budget to the largest node memory times `N`. Keep `N` small on a shared
  workstation: higher values allow a larger combined memory footprint.
- **4K decoder limit.** At most one node that declares a 4K decoder runs at a
  time, even when `--jobs` is above one, so two 4K streams are never decoded
  together.
- **Disk headroom.** `cutwright doctor` fails when free disk space falls below
  10 GiB (`CR-E9123`). Before heavy work, the `cutwright run` plan summary
  reports estimated disk from the source footage; keep enough free space for
  the workspace cache and new render generations.

## Caches

Cutwright stores content-addressed outputs and their action records so a
changed edit reruns only the affected nodes.

- **Workspace cache** (`<workspace>/.cutwright/cache`): sharded blobs named by
  SHA-256 and action index records. Inspect it with `cutwright cache stats`
  (does not modify disk), verify it with `cutwright cache verify`, and prune it
  with `cutwright cache prune --max-size 20G --yes`.
  - `verify` re-hashes every blob and action entry. Damage is reported as
    `CR-E4502` with the exact corrupt or missing files to delete; delete
    only those files and rerun the command that used them.
  - `prune` evicts least-recently-used action entries and unreferenced blobs
    down to the size limit. The default limit is 20 GiB. It is destructive
    and refuses without `--yes`, reporting `CR-E8001`. It holds the cache
    lock, so it waits for an active cache user instead of racing it.
- **Edit run state** (`<edit>/.cutwright/`): per-edit cache blobs, run
  records under `runs/<run-id>/`, and the run lock. `run` writes state
  atomically, so an interrupted run resumes from completed nodes and
  validates recorded outputs before reusing them. The `cutwright run` plan
  summary reports how many nodes are cached before execution starts; do not
  edit run state files by hand.
- **Home caches** (`~/.cache/cutwright/`): home for the heavy lock
  directory, the bench media cache (`~/.cache/cutwright/bench`) and real-world
  test outputs; the GPU lock lives beside it in `~/.cache/sina-tools/`.
  `cutwright doctor` warns with `CR-W9124` when `~/.cache/cutwright` grows beyond
  its 20 GiB limit and prints the prune hint. Keep lock files in place while
  trimming other cache contents.

## Real-world fixtures

Real-world footage stays outside the repository (constitution C7). The
manifest `fixtures.manifest.yaml` at the repository root records each
fixture of `plan/testing.md` section 5 by relative path, byte size and
SHA-256; no footage, audio, transcript or render is committed.

1. Set `CUTWRIGHT_FIXTURES` to the folder holding the fixtures tree, outside
   the Cutwright checkout:

   ```bash
   export CUTWRIGHT_FIXTURES=/path/to/fixtures
   ```

   Resolution uses `CUTWRIGHT_FIXTURES` when set, then
   `fixtures_root_default` in `fixtures.manifest.yaml` for bench fixtures.
   Never put a private fixture path in a shipped doc, preset or test.

2. Check that the files on disk still match the manifest:

   ```bash
   node scripts/fixtures.mjs verify
   ```

   `verify` streams and re-hashes every recorded file and exits non-zero on
   a mismatch. `scan` rewrites the manifest and is for a maintainer adding
   or refreshing fixtures, not a routine check.

3. Run the real-world suite on the machine that holds the fixtures:

   ```bash
   pnpm test:real
   ```

   Real tests are tagged `@real`; they write their outputs under
   `~/.cache/cutwright/real/<test>/` and never copy fixtures into the repo.
   `bench/fixtures.yaml` uses the same fixtures root fallback; `cutwright
bench` slices its media into `~/.cache/cutwright/bench` and writes its
   per-host report under `bench/`.

## Environment and secrets

`CUTWRIGHT_FIXTURES` is the main workstation variable. API keys live by name
only: `cutwright doctor` checks names such as `OPENROUTER_API_KEY` without
reading or printing a value, and `.env` files stay gitignored. Refer to a key
by its environment variable name in logs, tickets and chat, never by value.

## Recovery checklist

- **A run was interrupted.** Run the same `cutwright run` again. Completed
  nodes come from the cache, the per-edit lock is released, and no partial
  file is left under a final name.
- **A run waits on a lock.** Wait for the live holder, or stop your own
  holder by its exact pid from the lock record. Do not remove lock files.
- **A process reports a memory-cap kill (`CR-E9101`).** Close other heavy
  work on the machine and lower `--jobs`; do not remove the cap.
- **Cache verification fails (`CR-E4502`).** Delete the reported corrupt or
  missing files, then rerun the command; `cutwright cache prune` does not
  repair damage below the size limit.
- **Disk is low (`CR-E9123`).** Free space, including with `cutwright cache
prune --max-size 20G --yes` in the workspace, then run `cutwright doctor`
  again.
