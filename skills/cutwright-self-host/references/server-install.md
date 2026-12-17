# Server install reference

Reference for `cutwright-self-host`. This page names the shapes, paths,
secret handling and core commands; when you have a Cutwright checkout, read
its `docs/runbook-server.md` for the procedures in full.

## Shared layout

| Host path (systemd)            | Container path               | Holds                                  |
| ------------------------------ | ---------------------------- | -------------------------------------- |
| `/srv/cutwright/app/<release>` | image layer                  | one folder per installed release       |
| `/srv/cutwright/app/current`   | image layer                  | live release (symlink on systemd)      |
| `/srv/cutwright/media`         | volume `media`               | content-addressed media store          |
| `/srv/cutwright/cache`         | volume `cache`               | shared node cache                      |
| `/srv/cutwright/export`        | volume `export`              | nightly plain-file export              |
| `/srv/cutwright/backups`       | volume `backups`             | database dumps and `media-backup.log`  |
| `/etc/cutwright/factory.yaml`  | read-only bind mount         | instance config, no secret values      |
| `/etc/cutwright/env`           | `deploy/.env` beside compose | secret values by env name, mode `0600` |

Compose publishes the server port on host loopback only; put a TLS reverse
proxy in front and never publish plain HTTP on a network interface.

## Config shape

Copy `deploy/factory.example.yaml` to `/etc/cutwright/factory.yaml`. It holds:

- `instance`: name, language and theme.
- `database`: `url_env` and `migrator_url_env` (env names only), `pool_size` and
  `listen` (`direct` for LISTEN/NOTIFY, `pooled` for a transaction pooler).
- `slice`: `day` CPU and memory and optional `night` window with `from` and
  `to`; systemd renders `cutwright.slice` and day/night timers from it.
- `extensions`, `pressure` thresholds, `media_root`, `export.dir`/`git_mirror`,
  `backup.mode`/`dir`/`retention_days`, `pools`, `disk_reserve_gb`,
  `agents.ladders` and budgets, and `learning`.

## Env names

| Variable                         | Meaning                                            |
| -------------------------------- | -------------------------------------------------- |
| `POSTGRES_PASSWORD`              | bundled bootstrap superuser password (bundled way) |
| `CUTWRIGHT_APP_DB_PASSWORD`      | bundled database app-role password (bundled way)   |
| `CUTWRIGHT_MIGRATOR_DB_PASSWORD` | bundled migrator-role password (bundled way)       |
| `CUTWRIGHT_DATABASE_URL`         | app role connection string (both ways)             |
| `CUTWRIGHT_MIGRATOR_URL`         | migrator role connection string (migrations only)  |
| `CUTWRIGHT_GPU_LOCK_PATH`        | optional shared GPU lock path (default generic)    |

Systemd reads `/etc/cutwright/env`; the migrator URL lives only in root-only
`/etc/cutwright/migrator.env`. Compose reads `deploy/.env` beside the compose
file. App services receive only `CUTWRIGHT_DATABASE_URL`; the profile-gated
`migrate` service alone receives `CUTWRIGHT_MIGRATOR_URL`. Secrets are never
printed, pasted into tickets, or committed.

## Install order

- Systemd: create roles and config, review `deploy/install.sh --dry-run`, run
  the install, start `cutwright.slice`, `cutwright-serve.service`, one worker per
  pool and `cutwright-backup.timer`, then run the migration only when the owner
  asks and check health.
- Containers bundled: build `deploy/Containerfile` with
  `docker build -f deploy/Containerfile -t cutwright:local .`, start only
  `postgres` with `--profile bundled-db`, create the two roles with SQL
  streamed on stdin, run the owner-requested migration, grant DML to the app
  role, then start server and worker services.
- Containers external: add `-f deploy/compose.external.yaml`, no bundled
  profile; the override fails fast when `CUTWRIGHT_DATABASE_URL` is unset. Have
  the database owner apply the DML grants after every migration.
- Never let production serve stay up before schema and grants exist on a fresh
  database, and never run a migration as an upgrade side effect.

### Bundled role and grant SQL

After `docker compose -f deploy/compose.yaml --profile bundled-db up -d postgres`,
create `cutwright_app` (data access only, no DDL) and `cutwright_migrator`
(owns the schema, never a superuser) with SQL streamed on stdin through
`psql -f -`, never `-c`:

```sql
CREATE ROLE cutwright_app LOGIN PASSWORD :'pwapp' NOSUPERUSER NOCREATEDB NOCREATEROLE;
CREATE ROLE cutwright_migrator LOGIN PASSWORD :'pwmig' NOSUPERUSER NOCREATEDB NOCREATEROLE;
ALTER DATABASE cutwright OWNER TO cutwright_migrator;
ALTER SCHEMA public OWNER TO cutwright_migrator;
GRANT CONNECT ON DATABASE cutwright TO cutwright_app;
```

Run the migration only when the instance owner asks:
`docker compose -f deploy/compose.yaml --profile bundled-db --profile migrate run --rm migrate cutwright db migrate`,
then `cutwright db status`. Grant DML to the app role after migration and after
every later migration:

```sql
GRANT USAGE ON SCHEMA public TO cutwright_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO cutwright_app;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO cutwright_app;
ALTER DEFAULT PRIVILEGES FOR ROLE cutwright_migrator IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO cutwright_app;
ALTER DEFAULT PRIVILEGES FOR ROLE cutwright_migrator IN SCHEMA public
  GRANT USAGE, SELECT ON SEQUENCES TO cutwright_app;
```

Then start the app services without the migrate profile:
`docker compose -f deploy/compose.yaml --profile bundled-db up -d server worker-heavy worker-render worker-light agents`.

## Health and doctor

- `GET /api/health` is public and reports database status and pool size, slots
  per pool, free disk against the reserve, available agent adapters and last
  backup. `status: ok` needs database, disk and backup sections all `ok`.
- `cutwright doctor` checks the local setup (tools, ffmpeg, Python tool envs,
  fonts and disk) and `--fix` repairs what it can; run it before the instance
  takes work. On this branch `cutwright doctor` accepts only `--fix`; the
  instance-wide `cutwright doctor --instance` mode belongs to the pending P9.10
  server series.
- Verify session cookies are `Secure` behind TLS and CORS allows only the app
  origin before exposing the server.
