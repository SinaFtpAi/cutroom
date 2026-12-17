# Cutwright server runbook

How to install, upgrade, roll back, restore and keep secrets rotated on
one Linux host running the Cutwright factory server. This page is the
systemd runbook of P9.10 with the container install of P14.02 inserted
beside it (`deploy/Containerfile`, `deploy/compose.yaml`,
`deploy/compose.external.yaml`): the container sections extend the
systemd procedures, they never replace them. Both installs map the
same folders (`plan/architecture.md` sections 17 and 18), so
`factory.yaml` works unchanged in either. Read the whole page before
running anything.

> **Pending P9.10:** the systemd sections of this page, the systemd
> units, `deploy/install.sh`, `deploy/backup.sh` and
> `deploy/factory.example.yaml`, and the server commands the stack
> calls (`cutwright serve`, `cutwright worker`, `cutwright agents`,
> `cutwright db migrate|status`, `cutwright doctor --instance`)
> do not exist on this branch yet. Treat those sections as the target
> procedure, not as runnable steps: do not merge-run the staging
> checklist or call either install green until the base carries the
> P9 series. The compose files still validate standalone.

## Local mode and server mode

Cutwright runs in two modes from the same engine:

- **Local mode** (`cutwright serve --local`, and the default for a fresh install with no
  `factory.yaml` or PostgreSQL URL configured) serves one operator with no login and no
  PostgreSQL. State is stored as files under `<workspace>/.cutwright/local/` (accounts,
  projects, stations, versions, events, notifications and media). It serves the same web
  app and stations, and the CLI keeps the local GPU path and machine locks
  (`~/.cache/cutwright/heavy.lock`, `~/.cache/cutwright/gpu.lock`). Run it from the workspace
  folder, or pass `--workspace <dir>`.
- **Server mode** (`cutwright serve --config /etc/cutwright/factory.yaml`,
  `cutwright serve --server`, or a deployment with `factory.yaml`/PostgreSQL configured)
  is the 24/7 multi-operator factory described on this page: PostgreSQL, scheduler pools,
  multiple accounts and roles, and sign-in. The rest of this runbook covers server mode only.

Two rules govern every procedure below:

1. The server is a live system (C16). Deploying a version, running a
   database migration, changing units or restoring a backup happens
   only when the instance owner asks. Never improvise any of them.
2. Secrets live in an operator env file (`/etc/cutwright/env` mode 0600
   for systemd, `deploy/.env` mode 0600 for compose) and are named in
   `factory.yaml`, never valued. Logs, tickets and chat never carry a
   secret value; refer to each secret by its env var name.

## Layout

The systemd install and the container install share one layout. The
compose file mounts named volumes at the same paths the systemd units
use.

| Host path (systemd)            | Container path        | Holds                                     |
| ------------------------------ | --------------------- | ----------------------------------------- |
| `/srv/cutwright/app/<release>` | image layer           | one folder per installed release          |
| `/srv/cutwright/app/current`   | image layer           | live release (systemd: symlink)           |
| `/srv/cutwright/media`         | volume media          | content-addressed media store             |
| `/srv/cutwright/cache`         | volume cache          | node cache shared by every edit           |
| `/srv/cutwright/export`        | volume export         | nightly plain-file export                 |
| `/srv/cutwright/backups`       | volume backups        | database dumps and `media-backup.log`     |
| `/etc/cutwright/factory.yaml`  | bind mount, read-only | instance configuration (no secret values) |
| `/etc/cutwright/env`           | `deploy/.env`         | secret values by env var name, mode 0600  |

Every systemd service runs inside `cutwright.slice`, whose CPU and
memory size come from `slice.day` in `factory.yaml`. An optional
`slice.night` window gets its own size: `cutwright-night.timer` applies
it at `slice.night.from` and `cutwright-day.timer` restores the day size
at `slice.night.to`. With `night: null` the day size holds all day.

In compose the same slice is six per-service caps that sum to it:
postgres 1 CPU / 2 GB, server 2 / 3 GB, worker-heavy 2 / 4 GB,
worker-render 1 / 3 GB, worker-light 1 / 2 GB, agents 1 / 1 GB;
8 CPUs and 16 GB in all, bundled postgres included. Edit all six
together when the slice changes; a night size needs the same six
edits in an override file, because compose has no timer.

## Prerequisites

On any systemd Linux host: Node 22 or newer, `pnpm`, `git`,
`postgresql-client` (for `pg_dump` and `pg_restore` when the backup
mode is `pg_dump`), and root (`sudo`) for the install. A GPU is never
required; it only makes some nodes faster.

For the container install: Docker Engine with Compose 2.24 or newer
(the `required: false` dependency and the bundled-db profile need
it), and a staging VM or any Linux host that is not a production
machine (C16) for rehearsals. Network access is needed at build time
only: the image build pulls the pinned Node and uv images, installs
packages from the frozen lockfile, fetches fonts verified by SHA-256
and builds the Vite app. Nothing phones home at run time. The stack
expects the server commands of the P9 series (`cutwright serve`,
`cutwright worker`, `cutwright agents`, `cutwright db migrate|status`,
`cutwright doctor --instance`) and the P9.10 artefacts
(`deploy/install.sh`, `deploy/backup.sh`,
`deploy/factory.example.yaml`, the systemd units); none of those
exist on this branch yet (see the Pending P9.10 note at the top).
The compose files still validate standalone, and the green-health
staging run below needs a base that carries them.

## Before first start (both installs)

1. Create `/etc/cutwright` on the host and put this instance's
   `factory.yaml` there (copy `deploy/factory.example.yaml`, or write
   one from section 17). It holds env var names only. Compose mounts
   the file read-only at the same path, never the folder: on a host
   that also has the systemd install, `/etc/cutwright/env` sits beside
   it and no container may read that file.
2. Create the env file by hand, mode 0600, with exactly these names
   (values only on the host, never in git or tickets). Systemd reads
   `/etc/cutwright/env`; compose reads `deploy/.env` beside the compose
   file:

   | Variable                         | Meaning                                            |
   | -------------------------------- | -------------------------------------------------- |
   | `POSTGRES_PASSWORD`              | bundled bootstrap superuser password (bundled way) |
   | `CUTWRIGHT_APP_DB_PASSWORD`      | bundled database app-role password (bundled way)   |
   | `CUTWRIGHT_MIGRATOR_DB_PASSWORD` | bundled migrator-role password (bundled way)       |
   | `CUTWRIGHT_DATABASE_URL`         | app role connection string (both ways)             |
   | `CUTWRIGHT_MIGRATOR_URL`         | migrator role connection string (migrations only)  |

   For bundled installs build `CUTWRIGHT_DATABASE_URL` on the host from
   the app role name, `CUTWRIGHT_APP_DB_PASSWORD`, the service name
   `postgres`, port 5432 and database `cutwright`, following the normal
   PostgreSQL connection-string format. Build `CUTWRIGHT_MIGRATOR_URL`
   the same way from the migrator role name, `CUTWRIGHT_MIGRATOR_DB_PASSWORD`,
   the service name `postgres`, port 5432 and database `cutwright`. Do
   not paste either composed string into any document. Compose passes
   each value only to the service that names it (see
   `deploy/compose.yaml`): app services receive `CUTWRIGHT_DATABASE_URL`
   alone, the one-off `migrate` service receives `CUTWRIGHT_MIGRATOR_URL`
   alone, and only the bundled postgres service receives the passwords.

3. Validate the stack file before building anything:

   ```sh
   docker compose -f deploy/compose.yaml config -q
   ```

## Install with systemd and an external database

The database already exists somewhere else (a managed instance or
another host). Cutwright then needs only the app role and, for the
owner-requested migration, the migrator role.

1. Ask the database owner for two roles and one database:
   - the app role (`CUTWRIGHT_DATABASE_URL`): data access only, no DDL;
   - the migrator role (`CUTWRIGHT_MIGRATOR_URL`): DDL, used only by
     `cutwright db migrate`, and not a superuser (no `SUPERUSER`,
     `CREATEDB` or `CREATEROLE`);
   - a database both roles may connect to.
2. Put the app connection string in `/etc/cutwright/env` and the
   migrator connection string in `/etc/cutwright/migrator.env` (root
   only), by hand and by env var name, keeping mode 0600 on both
   files. The migrator value never goes into `/etc/cutwright/env`: every
   service loads that file, and no service may receive the DDL
   credential.
3. Copy `deploy/factory.example.yaml` to `/etc/cutwright/factory.yaml`
   and edit it for this instance: slice sizes, pools, media and backup
   paths, and `database.listen` (`direct` when this host may hold its
   own connection for the event stream, `pooled` when only a
   transaction pooler is reachable).
4. Take a Cutwright checkout as the release source and review the plan:

   ```sh
   sudo bash deploy/install.sh --dry-run
   ```

5. Run the install. It creates the `cutwright` user and the layout,
   installs the release and points `current` at it, renders
   `cutwright.slice` from `slice.day` plus the night and day timers from
   `slice.night`, installs every unit, enables the timers and
   services, and reloads systemd. It does not run a migration.
6. Start the slice, services and backup timer, then check health (below):

   ```sh
   sudo systemctl start cutwright.slice cutwright-serve.service
   sudo systemctl start cutwright-worker@heavy.service \
     cutwright-worker@render.service cutwright-worker@light.service
   sudo systemctl start cutwright-backup.timer
   systemctl is-active cutwright-backup.timer
   ```

7. Run the database migration only when the instance owner asks:

   ```sh
   sudo bash deploy/install.sh --migrate
   ```

   The `--migrate` run re-points `current` at the same release and
   then runs `cutwright db migrate` with `CUTWRIGHT_MIGRATOR_URL` sourced
   from the root-only `/etc/cutwright/migrator.env`. Confirm with
   `cutwright db status`.

## Install with systemd and a bundled database

The same host carries PostgreSQL itself, which suits a single-host or
evaluation install.

1. Install PostgreSQL from the host package manager (for example
   `sudo apt-get install -y postgresql` on Debian or Ubuntu; use the
   equivalent on other distributions) and start it.
2. As the database administrator, create the database and the two
   roles from the external-database steps above. The app role gets
   data access only; the migrator role owns the schema.
3. Continue with step 2 of the systemd external-database install:
   secrets in `/etc/cutwright/env`, `factory.yaml`, dry run, install,
   start, health.
4. Set `backup.mode: pg_dump` (the default) so the nightly timer dumps
   the bundled database. An external database usually stays on
   `pg_dump` too, unless its owner already runs backups, in which case
   set `backup.mode: external` and the nightly job keeps only the
   media backup log.

## Install with containers and a bundled database

PostgreSQL 17 runs beside the app on the same host. This suits a
single-host or evaluation install. The order matters: postgres first,
then the app role, then the owner-requested migration, then the DML
grants, and only then the app services. Production serve cannot stay
up before schema and grants exist on a fresh database.

1. Build the image from the repo root. The build is multi-stage and
   leaves the host checkout untouched; it installs ffmpeg as a
   separate program (never linked), fetches the pinned fonts with
   SHA-256 checks, syncs the Python tool envs with uv, builds the
   Vite app into `packages/app/dist`, and runs as the non-root
   `cutwright` user. The runtime image also carries
   `postgresql-client` for the backup path below.

   ```sh
   docker build -f deploy/Containerfile -t cutwright:local .
   ```

2. Start only the bundled database:

   ```sh
   docker compose -f deploy/compose.yaml --profile bundled-db up -d postgres
   ```

3. Create the two working roles. The bundled image starts with a
   bootstrap superuser (`POSTGRES_USER`, the image default) as its
   only role; that superuser is used only here, never by an app
   service. The migrator role owns the schema but is not a superuser;
   the app role gets data access only, no DDL (section 11). Compose
   passes both role passwords into the postgres container environment
   by interpolation, so the shell expands them inside the container,
   never on the host. psql fills in `-v` variables only from a file or
   stdin, never inside a `-c` string, so the statements stream on stdin
   through `-f -`:

   ```sh
   docker compose -f deploy/compose.yaml --profile bundled-db exec -T postgres \
     sh -c 'psql -v ON_ERROR_STOP=1 -v pwapp="$CUTWRIGHT_APP_DB_PASSWORD" -v pwmig="$CUTWRIGHT_MIGRATOR_DB_PASSWORD" \
       -U "$POSTGRES_USER" -d "$POSTGRES_DB" -f -' <<'SQL'
   CREATE ROLE cutwright_app LOGIN PASSWORD :'pwapp' NOSUPERUSER NOCREATEDB NOCREATEROLE;
   CREATE ROLE cutwright_migrator LOGIN PASSWORD :'pwmig' NOSUPERUSER NOCREATEDB NOCREATEROLE;
   ALTER DATABASE cutwright OWNER TO cutwright_migrator;
   ALTER SCHEMA public OWNER TO cutwright_migrator;
   GRANT CONNECT ON DATABASE cutwright TO cutwright_app;
   SQL
   ```

4. Run the database migration only when the instance owner asks,
   before any app service starts. This uses `CUTWRIGHT_MIGRATOR_URL`
   in the profile-gated one-off `migrate` service, the only app-side
   container that receives it:

   ```sh
   docker compose -f deploy/compose.yaml --profile bundled-db --profile migrate run --rm migrate cutwright db migrate
   docker compose -f deploy/compose.yaml --profile bundled-db --profile migrate run --rm migrate cutwright db status
   ```

5. Grant DML on schema, tables and sequences to the app role:

   ```sh
   docker compose -f deploy/compose.yaml --profile bundled-db exec postgres sh -c \
     'psql -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" \
       -c "GRANT USAGE ON SCHEMA public TO cutwright_app;" \
       -c "GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO cutwright_app;" \
       -c "GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO cutwright_app;" \
       -c "ALTER DEFAULT PRIVILEGES FOR ROLE cutwright_migrator IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO cutwright_app;" \
       -c "ALTER DEFAULT PRIVILEGES FOR ROLE cutwright_migrator IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO cutwright_app;"'
   ```

   The default-privileges lines cover tables and sequences that later
   migrations create as the migrator role. Re-run this grant step
   after every owner-requested migration anyway: the first migration
   ran before the defaults existed, so its tables came from the
   `ON ALL` grants above.

6. Only now start the app services:

   ```sh
   docker compose -f deploy/compose.yaml --profile bundled-db up -d server worker-heavy worker-render worker-light agents
   ```

7. Check health (below). Both installs end at the same green health
   endpoint.

## Install with containers and an external database

The database already exists somewhere else (a managed instance or
another host). Cutwright then needs only the app role and, for the
owner-requested migration, the migrator role.

1. Ask the database owner for two roles and one database: the app
   role named by `CUTWRIGHT_DATABASE_URL` (data access only, no DDL)
   and the migrator role named by `CUTWRIGHT_MIGRATOR_URL` (DDL, used
   only by `cutwright db migrate`), on PostgreSQL 15 or newer.
2. Put both connection strings in `deploy/.env` by name (above) and
   keep mode 0600 on the file. In `factory.yaml` set
   `database.listen` to `pooled` when only a transaction pooler is
   reachable, or `direct` when each process may hold its own
   connection for the event stream.
3. Build the image as step 1 of the container bundled install.
4. Run the migration only when the instance owner asks, before any
   app service starts, in the profile-gated one-off `migrate`
   service. The external override fails fast when
   `CUTWRIGHT_DATABASE_URL` has no value:

   ```sh
   docker compose -f deploy/compose.yaml -f deploy/compose.external.yaml --profile migrate run --rm migrate cutwright db migrate
   docker compose -f deploy/compose.yaml -f deploy/compose.external.yaml --profile migrate run --rm migrate cutwright db status
   ```

5. Have the database administrator grant the same DML (run by the
   administrator on the external instance):

   ```sql
   GRANT USAGE ON SCHEMA public TO cutwright_app;
   GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO cutwright_app;
   GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO cutwright_app;
   ALTER DEFAULT PRIVILEGES FOR ROLE cutwright_migrator IN SCHEMA public
     GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO cutwright_app;
   ALTER DEFAULT PRIVILEGES FOR ROLE cutwright_migrator IN SCHEMA public
     GRANT USAGE, SELECT ON SEQUENCES TO cutwright_app;
   ```

   Use this instance's own migrator role name in the `FOR ROLE`
   clauses when it differs. Re-run after every owner-requested
   migration.

6. Start the app services without the bundled profile:

   ```sh
   docker compose -f deploy/compose.yaml -f deploy/compose.external.yaml up -d server worker-heavy worker-render worker-light agents
   ```

7. Check health (below).

## Health check

`GET /api/health` is public and reports, section by section: the
database status and pool size, the configured slots per pool, free
disk against the reserve, how many agent adapters are available, and
when the last backup finished. Overall `status` is `ok` only when the
database, disk and backup sections are all `ok`; agents report in
their own section without degrading the server, because manual
stations keep working with no adapter available.

```sh
curl -fsS "127.0.0.1:${CUTWRIGHT_SERVE_PORT:-4310}/api/health"
docker compose -f deploy/compose.yaml exec server cutwright doctor --instance
```

A `degraded` answer names its own fix: database `down` means check
`CUTWRIGHT_DATABASE_URL` and the database; disk `low` means free disk or
lower `disk_reserve_gb`; backup `missing` or `stale` means check
`systemctl status cutwright-backup.timer` and its journal on systemd, or
run the container backup command below once on containers.

`cutwright doctor --instance` must be all green before the instance
takes work: database reachable with the app role, pools inside the
slice, ffmpeg and the Python tool envs present, fonts verified, disk
above the reserve. The app services carry only `CUTWRIGHT_DATABASE_URL`,
so the doctor run in the server container cannot check the migrator
role; that reachability is proven by the one-off `migrate` service
`db status` run in the install steps. The compose healthcheck polls
the same endpoint,
so this shows the server healthy only when it answers:

```sh
docker compose -f deploy/compose.yaml --profile bundled-db ps
```

## Exposing the server

The compose file publishes the server port on the host loopback only
(`127.0.0.1:${CUTWRIGHT_SERVE_PORT:-4310}:4310`). Never publish it on a
network interface: Docker port publishing bypasses the host firewall,
and the server speaks plain HTTP. Put a reverse proxy on this host
in front of it instead. The proxy terminates TLS, and forwards to
the loopback port:

```text
# Caddy example: this host holds the certificate for the public name.
cutwright.example.com {
  reverse_proxy 127.0.0.1:{$CUTWRIGHT_SERVE_PORT:4310}
}
```

The nginx shape is the same rule: terminate TLS at nginx, proxy to
the loopback upstream on the serve port, and pass the `Host`,
`X-Forwarded-For` and `X-Forwarded-Proto` headers through. Keep the
upstream plain HTTP and loopback-only; the TLS boundary is the proxy.

Two consequences to carry into the P9 series, which owns `serve`:

1. `GET /api/health` is public by design and reports database, pool,
   disk, agent and backup state. Through the proxy it stays public;
   restrict that one route at the proxy when the instance does not
   want its state readable by anyone.
2. Cookie flags and CORS are server behaviours this branch cannot
   show (no `serve` code yet). Before exposure, verify on staging
   that session cookies carry `Secure` behind the TLS proxy and that
   CORS allows only the app origin. Do not expose the server until
   both checks pass.

## Upgrade

Only when the instance owner asks (C16). Never migrate as a side
effect of an upgrade command; the migration is its own
owner-requested step.

### Upgrade with systemd

Never edit the live release folder in place:

1. Take a backup first and confirm a fresh dump exists (`ls` the
   backup directory; the health route shows the same time).
2. Move any legacy account state out of the release folder into
   `/srv/cutwright/state` (skip when `/srv/cutwright/state/accounts.json`
   already exists):

   ```sh
   sudo install -o cutwright -g cutwright -m 0600 \
     /srv/cutwright/app/current/.cutwright/accounts.json \
     /srv/cutwright/state/accounts.json
   ```

   The installer also moves any legacy `CUTWRIGHT_MIGRATOR_URL` out of
   `/etc/cutwright/env` into `/etc/cutwright/migrator.env` without
   printing its value.

3. Review and run the install dry run from the new checkout, then the
   real install. A new release folder appears under
   `/srv/cutwright/app/` and `current` moves to it; the old folder stays
   for rollback.
4. Run the migration only when the owner asks:
   `sudo bash deploy/install.sh --migrate`.
5. Restart the services and verify health:

   ```sh
   sudo systemctl restart cutwright-serve.service \
     'cutwright-worker@*.service' cutwright-agents.service
   curl -fsS "127.0.0.1:${CUTWRIGHT_SERVE_PORT:-4310}/api/health"
   ```

6. Watch the first jobs complete, then delete old release folders by
   hand once the new version has soaked. Migrations are forward-only:
   an upgrade never rewrites an applied migration.

### Upgrade with containers

The image tag is selected by `CUTWRIGHT_IMAGE`; compose defaults it to
`cutwright:local`. Keep the volumes; only the tag changes.

1. Build the new image tag from the repo root:

   ```sh
   docker build -f deploy/Containerfile -t cutwright:<new-version> .
   ```

2. Stop the app services (volumes and the database stay):

   ```sh
   docker compose -f deploy/compose.yaml --profile bundled-db stop server worker-heavy worker-render worker-light agents
   ```

3. Run the migration only when the owner asks, with the new image:

   ```sh
   CUTWRIGHT_IMAGE=cutwright:<new-version> docker compose -f deploy/compose.yaml --profile bundled-db --profile migrate run --rm migrate cutwright db migrate
   ```

   For an external database add `-f deploy/compose.external.yaml`
   after the first `-f` value and drop the `--profile bundled-db`
   flag (keep `--profile migrate`). Re-run the DML grants from the
   install steps afterwards.

4. Start the app services on the new tag and check health:

   ```sh
   CUTWRIGHT_IMAGE=cutwright:<new-version> docker compose -f deploy/compose.yaml --profile bundled-db up -d --no-deps server worker-heavy worker-render worker-light agents
   curl -fsS "127.0.0.1:${CUTWRIGHT_SERVE_PORT:-4310}/api/health"
   ```

## Rollback

Code rollback never undoes a migration.

### Rollback with systemd

Code rollback is repointing one symlink. It never undoes a migration.

1. List the release folders and pick the previous one.
2. Swap `current` atomically and restart:

   ```sh
   sudo ln -s /srv/cutwright/app/<previous-release> \
     /srv/cutwright/app/current.tmp
   sudo mv -Tf /srv/cutwright/app/current.tmp /srv/cutwright/app/current
   sudo systemctl restart cutwright-serve.service \
     'cutwright-worker@*.service' cutwright-agents.service
   ```

3. Verify health and re-check `cutwright db status`. If the new version
   migrated the database in a way the old code cannot read, stop and
   restore from backup instead (next section); that decision belongs
   to the instance owner.

### Rollback with containers

The code lives in the image, so rollback is a tag change, not a data
change. Stop the app services, then start the previous tag with the
same compose file:

```sh
docker compose -f deploy/compose.yaml --profile bundled-db stop server worker-heavy worker-render worker-light agents
CUTWRIGHT_IMAGE=cutwright:<previous-version> docker compose -f deploy/compose.yaml --profile bundled-db up -d --no-deps server worker-heavy worker-render worker-light agents
curl -fsS "127.0.0.1:${CUTWRIGHT_SERVE_PORT:-4310}/api/health"
```

For an external database use both `-f` files and no
`--profile bundled-db` flag. If the rollback also needs an older
schema, restore the pre-upgrade dump (next section) instead of
editing data by hand.

## Backups and the nightly export

### Backups with systemd

`cutwright-backup.timer` (03:30) runs `deploy/backup.sh`, which either
runs `pg_dump` into `backup.dir` (mode `pg_dump`) or records that the
instance's own backups cover the database (mode `external`). The dump,
the media inventory snapshot and the accounts-only copy are staged
first and published together, then `backup-<stamp>.json` (also copied
to `backup-complete.json`) records the dump hash, the matching media
stamp and the accounts copy. Only then is the inventory appended to
`media-backup.log` and are regular dump files past
`backup.retention_days` pruned. `cutwright-export.timer` (04:00) writes
the plain-file export of every format and edit into `export.dir`;
media is never exported. The health route's backup section reads the
completion record (`backup-complete.json`), so a missed night shows up
as `missing` or `stale` within a day and a half, and `backup.mode:
external` reports `unverified`.

### Backups with containers

Compose defines no backup job and the image has no timer, so the host
scheduler (cron or a host systemd timer) runs these one-off commands
nightly. The dump command uses the `postgresql-client` in the app
image, writes into the backups volume, and renames the dump only
after a successful run (the health probe matches `db-<stamp>.dump`
exactly). The dump takes the connection URI as its `--dbname`
parameter: libpq expands a URI there, but not from `PGDATABASE`, so
a `PGDATABASE` assignment would look for a database literally named
after the whole URI and fail. It then appends the media inventory
to `media-backup.log` and prunes dumps past 14 days (the example
`backup.retention_days`):

```sh
docker compose -f deploy/compose.yaml --profile bundled-db run --rm server sh -c '
  stamp=$(date -u +%Y%m%dT%H%M%SZ)
  pg_dump --dbname="$CUTWRIGHT_DATABASE_URL" --format=custom --file="/srv/cutwright/backups/.db-$stamp.dump.tmp" \
    && mv "/srv/cutwright/backups/.db-$stamp.dump.tmp" "/srv/cutwright/backups/db-$stamp.dump" \
    && { printf "# %s media_root=/srv/cutwright/media\n" "$stamp"; (cd /srv/cutwright/media && find . -type f -printf "%P %s\n" | LC_ALL=C sort); } >> /srv/cutwright/backups/media-backup.log \
    && find /srv/cutwright/backups -maxdepth 1 -name "db-*.dump" -mtime +14 -delete'
```

With `backup.mode: external` the database owner's own backups cover
the database, so no dump runs here; only the media-inventory-only
command below runs nightly:

```sh
docker compose -f deploy/compose.yaml --profile bundled-db run --rm server sh -c '
  stamp=$(date -u +%Y%m%dT%H%M%SZ)
  { printf "# %s media_root=/srv/cutwright/media\n" "$stamp"; (cd /srv/cutwright/media && find . -type f -printf "%P %s\n" | LC_ALL=C sort); } >> /srv/cutwright/backups/media-backup.log'
```

For an external database run either one-off with both `-f` files
and no `--profile bundled-db` flag (swap `--profile bundled-db` for
`-f deploy/compose.external.yaml`). Run the dump command once right
after a `pg_dump`-mode install so a fresh container install reaches
green health. The app image has no export timer either: run the
plain-file export from the host scheduler when this instance needs
it, by the same one-off pattern.

## Restore

Only when the instance owner asks (C16). Test restores on a staging
host or container first; a restore has passed when `cutwright db status`
on the restored database shows every migration applied.

### Restore with systemd

1. Stop the writers: `cutwright-serve.service`, every
   `cutwright-worker@*.service` and `cutwright-agents.service`.
2. Restore the dump into a verified non-live `restore-target`
   database (never the live database named by `CUTWRIGHT_DATABASE_URL`
   in `/etc/cutwright/env`) using the completion record
   `backup-complete.json` and the migrator credential from
   `/etc/cutwright/migrator.env` split into libpq `PG*` environment
   variables so no credential value reaches process arguments.
   Print no connection value while doing this.
3. Restore the media store from its own backup and the accounts-only
   copy from the matching backup stamp, then prove nothing is missing:
   the newest block of `media-backup.log` lists every object with its
   size, and the restored folder must match it file for file.
4. Point `CUTWRIGHT_DATABASE_URL` in `/etc/cutwright/env` at the verified
   restore target (or rename the restored database in place), verify
   `cutwright db status` shows every migration applied, then start the
   slice and services and check `GET /api/health`.
5. Re-run one small edit end to end before reopening the factory.

### Restore with containers

Restore into a new, empty database first; the live database stays
untouched until the restored one proves itself. The dump is read from
the backups volume inside the server container and streamed to
`pg_restore` inside the postgres container, so every variable expands
container-side and no host path is involved.

1. List the dumps in the backups volume:

   ```sh
   docker compose -f deploy/compose.yaml --profile bundled-db run --rm server ls -l /srv/cutwright/backups
   ```

2. Stop the writers:

   ```sh
   docker compose -f deploy/compose.yaml --profile bundled-db stop server worker-heavy worker-render worker-light agents
   ```

3. Name this restore once, in the operator shell, and refuse to
   touch the live database. The name carries a fresh stamp, so it
   never equals the database `CUTWRIGHT_DATABASE_URL` names; the guard
   in the server container (the one place that URL is present)
   stops the restore if that ever changes:

   ```sh
   RESTORE_STAMP=$(date -u +%Y%m%dT%H%M%SZ)
   RESTORE_DB="cutwright_restore_$RESTORE_STAMP"
   export RESTORE_STAMP RESTORE_DB
   docker compose -f deploy/compose.yaml --profile bundled-db run --rm -e RESTORE_DB server sh -c '
     test -n "$RESTORE_DB" || { echo "RESTORE_DB is empty" >&2; exit 1; }
     case "$CUTWRIGHT_DATABASE_URL" in
       *"/$RESTORE_DB"|*"/$RESTORE_DB?"*)
         echo "refusing to drop the live database named by CUTWRIGHT_DATABASE_URL" >&2; exit 1 ;;
     esac'
   ```

4. Create the new empty database, owned by the migrator role.
   Dropping a same-named scratch database first makes the step
   repeatable on staging; the stamp makes the name unique per
   restore, so the drop can never name the live database:

   ```sh
   docker compose -f deploy/compose.yaml --profile bundled-db exec -T -e RESTORE_DB postgres \
     sh -c 'psql -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d postgres -v restore_db="$RESTORE_DB" -f -' <<'SQL'
   DROP DATABASE IF EXISTS :"restore_db" WITH (FORCE);
   CREATE DATABASE :"restore_db" OWNER cutwright_migrator;
   SQL
   ```

   The SQL streams on stdin because psql does not substitute
   `:"restore_db"` inside a `-c` string.

5. Stream the dump into the new database:

   ```sh
   docker compose -f deploy/compose.yaml --profile bundled-db run --rm -T server cat /srv/cutwright/backups/db-<stamp>.dump | docker compose -f deploy/compose.yaml --profile bundled-db exec -T -e RESTORE_DB postgres sh -c 'pg_restore -U "$POSTGRES_USER" -d "$RESTORE_DB"'
   ```

   For an external database the database owner creates the empty
   database under a unique stamped name, applies the same
   refuse-the-live-database guard against `CUTWRIGHT_DATABASE_URL`,
   and restores with that instance's own tooling; the dump still
   comes out of the backups volume.

6. Point the env file at the restored database: replace only the
   database name segment of `CUTWRIGHT_DATABASE_URL` and
   `CUTWRIGHT_MIGRATOR_URL` in `deploy/.env` with the `RESTORE_DB`
   value from step 3. Keep the old database until the restored one
   has soaked; repointing back is the container rollback for data.
7. Prove the restore, then check health before reopening. `db status`
   needs the migrator URL, so it runs in the `migrate` service:

   ```sh
   docker compose -f deploy/compose.yaml --profile bundled-db --profile migrate run --rm migrate cutwright db status
   ```

   `cutwright db status` must show every migration applied. Restore
   the media store from its own backup and prove it against the
   newest block of `media-backup.log` in the backups volume, file for
   file. Then start the app services and check health:

   ```sh
   docker compose -f deploy/compose.yaml --profile bundled-db up -d server worker-heavy worker-render worker-light agents
   curl -fsS "127.0.0.1:${CUTWRIGHT_SERVE_PORT:-4310}/api/health"
   ```

8. Re-run one small edit end to end before reopening the factory.

## Rotating secrets

Secrets rotate by env var name, never by editing code or config
values. The names on a factory server are `CUTWRIGHT_DATABASE_URL` and
`CUTWRIGHT_MIGRATOR_URL` (`/etc/cutwright/env` on systemd, `deploy/.env`
on containers); agent account credentials stay in each CLI's own
store on the host.

1. Change the credential at its owner (for the database, the database
   administrator rotates the role password).
2. Replace the value in the env file, keeping mode 0600. Never paste
   the value into a ticket, log or chat.
3. Restart only what reads it: `systemctl restart
cutwright-serve.service 'cutwright-worker@*.service'` on systemd for
   the app URL; on containers restart the app services with the
   bundled profile when the bundled database runs:
   `docker compose -f deploy/compose.yaml --profile bundled-db up -d --no-deps server worker-heavy worker-render worker-light agents`.
   The migrator URL is read only by an owner-requested
   `cutwright db migrate` run, so it needs no restart.
4. Container specifics:
   - `POSTGRES_PASSWORD` is the bundled bootstrap superuser password:
     change that role's password in PostgreSQL, update the env file,
     and restart the `postgres` service. No app service reads it, so
     nothing else restarts for this rotation alone.
   - `CUTWRIGHT_APP_DB_PASSWORD` and the app role: change the role
     password, update the env file, rebuild `CUTWRIGHT_DATABASE_URL` on
     the host from the new value, then restart the app services as in
     step 3.
   - `CUTWRIGHT_MIGRATOR_DB_PASSWORD` and the migrator role: change the
     role password, update the env file, and rebuild
     `CUTWRIGHT_MIGRATOR_URL` on the host from the new value. It is read
     only by the one-off `migrate` service, so no service restart is
     needed until the next owner-requested migration.
   - Agent account credentials never enter the env file. Each agent
     CLI keeps its own credential store in its operator home; rotate
     there and restart the `agents` service.
5. Verify with the health route (database section `ok`) and one real
   job. Remove the old value from wherever it was copied before.

## Day and night slice sizes

Check the live size with
`systemctl show cutwright.slice -p CPUQuotaPerSecUSec -p MemoryMax`.
Change sizes in `factory.yaml` (`slice.day`, `slice.night`) and re-run
the install so the slice, `slice.env` and the two timers are rendered
again; the timers then apply the new sizes without a restart of the
services inside the slice. To switch by hand, run
`deploy/systemd/cutwright-night.sh night` or `... day` as root. On
containers there is no timer: change all six caps together (see
Layout) in an override file applied by time, or accept the day size
all day.

## Staging verification

Before calling an install good on a real instance, prove it on a
staging VM or container: `systemd-analyze verify` the installed
units, run the install dry run and the real install, start the slice,
serve and one worker per pool, hit `GET /api/health`, then restore the
nightly dump into a scratch database and confirm `cutwright db status`
passes. Bundled and external database installs both end at the same
health answer; only the backup mode differs.

Container staging checklist (P14.02 rerun), on a staging VM made for
this run (never a production machine):

1. Install both ways, bundled and external database, from this
   runbook alone. Both installs reach a green `/api/health` and an
   all-green `cutwright doctor --instance`. Run the container backup
   command once after install so the backup section can be `ok`.
2. Run the full bench inside the slice and commit the staging host's
   `bench/<host>.json`. Recompute the pool slots with the formula
   below and record any cap change in the compose caps.
3. Repeat the 60 s transcribe fixture under the slice cap, so a
   killed run is not mistaken for a slow one.
4. Any node whose CPU default still has no passing bench entry keeps
   its ruling below, with the fallback named, until its engine owner
   lands a runner, a fixture or a fix.

## Bench: engine choices and pool slots

`cutwright bench` measures every registry engine on the fixed fixtures
and writes `bench/<host>.json`; `device: auto` and the no-preset
fallback read only the report whose host equals this machine
(`benchHostKey()` in `packages/core/src/engines.ts`). The baseline
report shipped with this task is
`bench/baseline--12th-Gen-Intel-R-Core-TM-i7-12700K.json` (the
P8.12 baseline evidence, 2026-12-14; the measured machine's hostname
is not recorded, per C17). A staging host replaces it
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
  the heavy pool cap of 4 GB gives `floor(4096 / 16312) = 0` slots.
  Ruling: do not run transcribe inside this slice until a passing
  lighter engine exists; raise the heavy cap above the measured peak
  on a host that runs it, or keep that node on the systemd host
  install. `wav2vec2-persian-ctc` (align) peaked at 2192 MB, so at
  the same cap it allows 1 concurrent slot by memory.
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
`cutwright doctor --instance` reports the exact gap on the staging
host; until the base and the floor agree, render-heavy pools keep
the systemd host install as their fallback and the container runs
server, light and agent pools.
