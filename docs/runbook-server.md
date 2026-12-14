# Cutroom server runbook

How to install, upgrade, roll back, restore and keep secrets rotated on
one Linux host running the Cutroom factory server. This page extends the
systemd runbook of P9.10 with the container install of P14.02
(`deploy/Containerfile`, `deploy/compose.yaml`,
`deploy/compose.external.yaml`), which maps the same folders to volumes
(`plan/architecture.md` section 18). Read the whole page before running
anything.

Two rules govern every procedure below:

1. The server is a live system (C16). Deploying a version, running a
   database migration, changing units or restoring a backup happens
   only when the instance owner asks. Never improvise any of them.
2. Secrets live in an operator env file (`deploy/.env` for compose,
   `/etc/cutroom/env` for systemd) and are named in `factory.yaml`,
   never valued. Logs, tickets and chat never carry a secret value;
   refer to each secret by its env var name.

## Layout

The systemd install and the container install share one layout. The
compose file mounts named volumes at the same paths the systemd units
use, so `factory.yaml` works unchanged in both.

| Host path (systemd)         | Container path        | Holds                                     |
| --------------------------- | --------------------- | ----------------------------------------- |
| `/srv/cutroom/app/current`  | image layer           | installed Cutroom release (read-only)     |
| `/srv/cutroom/media`        | volume media          | content-addressed media store             |
| `/srv/cutroom/cache`        | volume cache          | node cache shared by every edit           |
| `/srv/cutroom/export`       | volume export         | nightly plain-file export                 |
| `/srv/cutroom/backups`      | volume backups        | database dumps and the media backup log   |
| `/etc/cutroom/factory.yaml` | bind mount, read-only | instance configuration (no secret values) |
| `/etc/cutroom/env`          | `deploy/.env`         | secret values by env var name, mode 0600  |

Every service runs inside the day slice of `factory.yaml` (8 CPUs,
16 GB by default). In compose the slice is five per-service caps that
sum to the same totals: server 2 CPU / 3 GB, worker-heavy 2 / 6 GB,
worker-render 2 / 4 GB, worker-light 1 / 2 GB, agents 1 / 1 GB. Edit
all five together when the slice changes; a night size needs the same
five edits in an override file, because compose has no timer.

## Prerequisites

- A staging VM or any Linux host that is not a production machine
  (C16). Never rehearse an install on the live server.
- Docker Engine with Compose 2.24 or newer (the
  `required: false` dependency and the bundled-db profile need it).
- Network access at build time only: the image build pulls the pinned
  Node and uv images, installs packages from the frozen lockfile, and
  fetches fonts verified by SHA-256. Nothing phones home at run time.
- This stack expects the server commands of the P9 series (`cutroom
serve`, `cutroom worker`, `cutroom agents`, `cutroom doctor
--instance`). On a branch before that merge, `docker compose config`
  still validates this file; the green-health staging run below needs
  a base that carries those commands.

## Before first start (both installs)

1. Create `/etc/cutroom` on the host and put this instance's
   `factory.yaml` there (copy `deploy/factory.example.yaml` from the
   P9.10 systemd install, or write one from section 17). It holds env
   var names only. Compose mounts the folder read-only at the same
   path.
2. Create `deploy/.env` by hand, mode 0600, with exactly these names
   (values only on the host, never in git or tickets):

   | Variable                  | Meaning                                           |
   | ------------------------- | ------------------------------------------------- |
   | `POSTGRES_PASSWORD`       | bundled database migrator password (bundled way)  |
   | `CUTROOM_APP_DB_PASSWORD` | bundled database app-role password (bundled way)  |
   | `CUTROOM_DATABASE_URL`    | app role connection string (both ways)            |
   | `CUTROOM_MIGRATOR_URL`    | migrator role connection string (migrations only) |

   For bundled installs build `CUTROOM_DATABASE_URL` on the host from
   the app role name, `CUTROOM_APP_DB_PASSWORD`, the service name
   `postgres`, port 5432 and database `cutroom`, following the normal
   PostgreSQL connection-string format. Do not paste the composed
   string into any document.

3. Validate the stack file before building anything:

   ```sh
   docker compose -f deploy/compose.yaml config -q
   ```

## Install with a bundled database

PostgreSQL 17 runs beside the app on the same host. This suits a
single-host or evaluation install.

1. Build the image from the repo root. The build is multi-stage and
   leaves the host checkout untouched:

   ```sh
   docker build -f deploy/Containerfile -t cutroom:local .
   ```

   The image installs ffmpeg as a separate program (never linked),
   fetches the pinned fonts with SHA-256 checks, syncs the Python
   tool envs with uv, and runs as the non-root `cutroom` user.

2. Start the stack including the bundled database:

   ```sh
   docker compose --profile bundled-db up -d
   ```

3. Create the app role the migrator does not own. The bundled
   database starts with the migrator as its only role; the app role
   gets data access only, no DDL (section 11). Run this once, right
   after first start, with the password read from the host env file:

   ```sh
   docker compose exec postgres sh -c \
     'psql -v ON_ERROR_STOP=1 -v pw="$CUTROOM_APP_DB_PASSWORD" \
       -U "$POSTGRES_USER" -d "$POSTGRES_DB" \
       -c "CREATE ROLE cutroom_app LOGIN PASSWORD :'\''pw'\'';" \
       -c "GRANT CONNECT ON DATABASE cutroom TO cutroom_app;"'
   ```

   Then grant DML on the schema after the first migration (next
   step): `GRANT USAGE, SELECT, INSERT, UPDATE, DELETE` on all
   tables and sequences in schema `public` to `cutroom_app`.

4. Run the database migration only when the instance owner asks:

   ```sh
   docker compose exec server cutroom db migrate
   ```

   This uses `CUTROOM_MIGRATOR_URL` from the env file. Confirm with
   `cutroom db status`, then apply the DML grants from step 3.

5. Check health (below). Both installs end at the same green health
   endpoint.

## Install with an external database

The database already exists somewhere else (a managed instance or
another host). Cutroom then needs only the app role and, for the
owner-requested migration, the migrator role.

1. Ask the database owner for two roles and one database: the app
   role named by `CUTROOM_DATABASE_URL` (data access only, no DDL)
   and the migrator role named by `CUTROOM_MIGRATOR_URL` (DDL, used
   only by `cutroom db migrate`), on PostgreSQL 15 or newer.
2. Put both connection strings in `deploy/.env` by name (above) and
   keep mode 0600 on the file. In `factory.yaml` set
   `database.listen` to `pooled` when only a transaction pooler is
   reachable, or `direct` when each process may hold its own
   connection for the event stream.
3. Build the image as step 1 of the bundled install, then start the
   app services without the bundled profile. The external override
   fails fast when `CUTROOM_DATABASE_URL` has no value:

   ```sh
   docker compose -f deploy/compose.yaml -f deploy/compose.external.yaml up -d
   ```

4. Run the migration only when the instance owner asks (step 4 of
   the bundled install), then check health.

## Health check

`GET /api/health` is public and reports, section by section: the
database status and pool size, the configured slots per pool, free
disk against the reserve, how many agent adapters are available, and
when the last backup finished. Overall status is `ok` only when the
database, disk and backup sections are all `ok`; agents report in
their own section without degrading the server, because manual
stations keep working with no adapter available.

```sh
curl -fsS http://127.0.0.1:4310/api/health
docker compose exec server cutroom doctor --instance
```

`cutroom doctor --instance` must be all green before the instance
takes work: database reachable with both roles, pools inside the
slice, ffmpeg and the Python tool envs present, fonts verified, disk
above the reserve. The compose healthcheck polls the same endpoint,
so `docker compose ps` shows the server healthy only when it answers.

## Upgrade

Only when the instance owner asks (C16). Pull or build the new image
tag, keep the volumes, and restart the app services:

```sh
docker build -f deploy/Containerfile -t cutroom:<new-version> .
docker compose --profile bundled-db up -d --no-deps server worker-heavy worker-render worker-light agents
```

Migration stays a separate, owner-requested step after the new image
runs. Never migrate as a side effect of an upgrade command.

## Rollback

1. Stop the app services (`docker compose stop server worker-heavy
worker-render worker-light agents`); volumes and the database stay.
2. Start the previous image tag with the same compose file. The code
   lives in the image, so rollback is a tag change, not a data change.
3. Check health. If the rollback also needs an older schema, restore
   the pre-upgrade dump (next section) instead of editing data by hand.

## Backup and restore

Nightly backups follow the systemd install: `pg_dump` into the
backups volume (or the external instance's own backups, by
`factory.yaml` `backup.mode`), plus the media backup log. To restore
a bundled dump into the bundled database:

```sh
docker compose exec -T postgres pg_restore -U "$POSTGRES_USER" -d cutroom < backups/db-<stamp>.dump
```

For an external database, restore with that instance's own tooling
and confirm with `cutroom db status`. A restore happens only when
the instance owner asks.

## Rotating secrets

Rotating secrets means replacing one value in `deploy/.env` (mode 0600) and restarting the services that read it. The names never
change; `factory.yaml` keeps naming them.

1. `POSTGRES_PASSWORD` and the migrator role: change the role
   password in PostgreSQL, update the env file, restart `postgres`,
   then the app services.
2. `CUTROOM_APP_DB_PASSWORD` and the app role: same order. The app
   services reconnect with `CUTROOM_DATABASE_URL`, which must be
   rebuilt on the host from the new value.
3. `CUTROOM_MIGRATOR_URL`: same, for the migrator role. It is read
   only by `cutroom db migrate`, so no service restart is needed
   until the next owner-requested migration.
4. Agent account credentials never enter this env file. Each agent
   CLI keeps its own credential store in its operator home; rotate
   there and restart the `agents` service.

## Bench: engine choices and pool slots

`cutroom bench` measures every registry engine on the fixed fixtures
and writes `bench/<host>.json`; `device: auto` and the no-preset
fallback read only the report whose host equals this machine
(`benchHostKey()` in `packages/core/src/engines.ts`). The baseline
report shipped with this task is
`bench/DESKTOP-0JAV72Q--12th-Gen-Intel-R-Core-TM-i7-12700K.json` (the
P8.12 build-host evidence, 2026-12-14). A staging host replaces it
with its own report under the same naming rule; another host's file
beside it is never taken as this host's verdict.

How choices follow from the bench:

1. A preset engine choice wins. Failing that, the fastest bench entry
   for this host with `qualityPass: true` wins. A bench entry with
   `qualityPass: false` is never chosen automatically.
2. With no passing entry, the registry default (first entry of the
   node kind) stays, marked unproven. The runbook rulings below name
   every such gap; a gap ruling is not a pass.

How pool slots follow from the bench and the slice:

- `slots = min(factory.yaml pool slots, floor(pool memory cap / peak RSS))`
  using the highest measured `peakRssMb` of the pool's dominant node,
  and never more concurrent heavy jobs than the slice CPU allotment
  allows (one 4K decode at a time, constitution C9).
- Worked with the baseline report and the compose caps above:
  transcribe (`taraneh`) peaked at 16312 MB on the 10 s fixture, so
  the heavy pool cap of 6 GB gives `floor(6144 / 16312) = 0` slots.
  Ruling: do not run transcribe inside this slice until a passing
  lighter engine exists; raise the heavy cap above the measured peak
  on a host that runs it, or keep that node on the systemd host
  install. `wav2vec2-persian-ctc` (align) peaked at 2192 MB, so at
  the same cap it allows 2 concurrent slots by memory.
- Render and light pools carry internal and ffmpeg kinds with no
  bench peak (ruling R-5 below). Their slots stay at the
  `factory.yaml` values (render 6, light 8), bounded by their CPU
  caps, and their correctness rests on the package test suites and
  golden renders until the bench grows fixtures for them.

Gap rulings carried from the baseline bench (P8.12). No node engine
has a passing CPU bench entry in the baseline report, so every CPU
default below is a registry default with no passing verdict:

- **R-1 Transcribe has no passing CPU engine.** `taraneh` scored word
  error rate 0.304 against a 0.15 limit and peaked at 16.3 GB.
  Fallback: registry default `taraneh`, unproven; the CPU-faster
  `taraneh-ct2-int8` takes over only after a passing bench entry.
- **R-2 Align misses its 20 ms gate.** `wav2vec2-persian-ctc` timed
  34.8 and 54.1 percent of words within 20 ms (limit 99 percent).
  Fallback: registry default, unproven, until its owner reruns the
  reference check.
- **R-3 Voice-clean has no quality reference.** `deepfilternet` runs
  fast but can neither pass nor fail without a clean reference
  fixture. Fallback: registry default meanwhile.
- **R-4 Model engines without a bench runner or fixture** (`mattehq`,
  `mediapipe-face`, `sam2.1-large`, `video-depth-anything-small`,
  `mossformer2`) recorded skipped runs only. Fallback: registry
  defaults with no measured verdict.
- **R-5 Internal and ffmpeg kinds are not benched.** Their quality
  check is `output_produced`; correctness rests on tests and golden
  renders, not on this report.

Container ruling: the image ffmpeg comes from the Debian base and
may sit below the recorded minimum in `scripts/versions.json`.
`cutroom doctor --instance` reports the exact gap on the staging
host; until the base and the floor agree, render-heavy pools keep
the systemd host install as their fallback and the container runs
server, light and agent pools.

## Staging checklist (P14.02 rerun)

On a staging VM made for this run (never a production machine):

1. Install both ways, bundled and external database, from this
   runbook alone. Both installs reach a green `/api/health` and an
   all-green `cutroom doctor --instance`.
2. Run the full bench inside the slice and commit the staging host's
   `bench/<host>.json`. Recompute the pool slots with the formula
   above and record any cap change in the compose caps.
3. Repeat the 60 s transcribe fixture under the slice cap, so a
   killed run is not mistaken for a slow one.
4. Any node whose CPU default still has no passing bench entry keeps
   its ruling above, with the fallback named, until its engine owner
   lands a runner, a fixture or a fix.
