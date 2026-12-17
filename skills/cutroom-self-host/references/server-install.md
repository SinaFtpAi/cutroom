# Server install reference

Reference for `cutroom-self-host`. Read `docs/runbook-server.md` for the
commands in full; this page names the shapes, paths and secret handling.

## Shared layout

| Host path (systemd)          | Container path               | Holds                                  |
| ---------------------------- | ---------------------------- | -------------------------------------- |
| `/srv/cutroom/app/<release>` | image layer                  | one folder per installed release       |
| `/srv/cutroom/app/current`   | image layer                  | live release (symlink on systemd)      |
| `/srv/cutroom/media`         | volume `media`               | content-addressed media store          |
| `/srv/cutroom/cache`         | volume `cache`               | shared node cache                      |
| `/srv/cutroom/export`        | volume `export`              | nightly plain-file export              |
| `/srv/cutroom/backups`       | volume `backups`             | database dumps and `media-backup.log`  |
| `/etc/cutroom/factory.yaml`  | read-only bind mount         | instance config, no secret values      |
| `/etc/cutroom/env`           | `deploy/.env` beside compose | secret values by env name, mode `0600` |

Compose publishes the server port on host loopback only; put a TLS reverse
proxy in front and never publish plain HTTP on a network interface.

## Config shape

Copy `deploy/factory.example.yaml` to `/etc/cutroom/factory.yaml`. It holds:

- `instance`: name, language and theme.
- `database`: `url_env` and `migrator_url_env` (env names only), `pool_size` and
  `listen` (`direct` for LISTEN/NOTIFY, `pooled` for a transaction pooler).
- `slice`: `day` CPU and memory and optional `night` window with `from` and
  `to`; systemd renders `cutroom.slice` and day/night timers from it.
- `machine.gpu_lock`, `extensions`, `pressure` thresholds, `media_root`,
  `export.dir`, `backup.mode`/`dir`/`retention_days`, `pools`, `disk_reserve_gb`,
  `agents.ladders` and budgets, and `learning`.

## Env names

| Variable                       | Meaning                                            |
| ------------------------------ | -------------------------------------------------- |
| `POSTGRES_PASSWORD`            | bundled bootstrap superuser password (bundled way) |
| `CUTROOM_APP_DB_PASSWORD`      | bundled database app-role password (bundled way)   |
| `CUTROOM_MIGRATOR_DB_PASSWORD` | bundled migrator-role password (bundled way)       |
| `CUTROOM_DATABASE_URL`         | app role connection string (both ways)             |
| `CUTROOM_MIGRATOR_URL`         | migrator role connection string (migrations only)  |

Systemd reads `/etc/cutroom/env`; the migrator URL lives only in root-only
`/etc/cutroom/migrator.env`. Compose reads `deploy/.env` beside the compose
file. App services receive only `CUTROOM_DATABASE_URL`; the profile-gated
`migrate` service alone receives `CUTROOM_MIGRATOR_URL`. Secrets are never
printed, pasted into tickets, or committed.

## Install order

- Systemd: create roles and config, review `deploy/install.sh --dry-run`, run
  the install, start `cutroom.slice`, `cutroom-serve.service`, one worker per
  pool and `cutroom-backup.timer`, then run the migration only when the owner
  asks and check health.
- Containers bundled: build `deploy/Containerfile`, start only `postgres` with
  `--profile bundled-db`, create the two roles with SQL streamed on stdin, run
  the owner-requested migration, grant DML to the app role, then start server
  and worker services.
- Containers external: add `-f deploy/compose.external.yaml`, no bundled
  profile; the override fails fast when `CUTROOM_DATABASE_URL` is unset. Have
  the database owner apply the DML grants after every migration.
- Never let production serve stay up before schema and grants exist on a fresh
  database, and never run a migration as an upgrade side effect.

## Health and doctor

- `GET /api/health` is public and reports database status and pool size, slots
  per pool, free disk against the reserve, available agent adapters and last
  backup. `status: ok` needs database, disk and backup sections all `ok`.
- `cutroom doctor --instance` must be all green before the instance takes work:
  database reachable with the app role, pools inside the slice, ffmpeg and
  Python tool envs present, fonts verified and disk above reserve.
- Verify session cookies are `Secure` behind TLS and CORS allows only the app
  origin before exposing the server.
