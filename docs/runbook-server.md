# Cutroom server runbook

How to install, upgrade, roll back, restore and keep secrets rotated on
one Linux host running the Cutroom factory server (task P9.10,
`plan/architecture.md` sections 17 and 18). Read the whole plan before
running anything: `deploy/install.sh --dry-run` prints every step and
changes nothing, and a real install is the dry run executed for real.

Two rules govern every procedure below:

1. The server is a live system (C16). Deploying a version, running a
   database migration, changing units or restoring a backup happens
   only when the instance owner asks. Never improvise any of them.
2. Secrets live in `/etc/cutroom/env` (mode 0600) and are named in
   `factory.yaml`, never valued. Logs, tickets and chat never carry a
   secret value; refer to each secret by its env var name.

## Layout on the host

| Path                         | What it holds                                      |
| ---------------------------- | -------------------------------------------------- |
| `/srv/cutroom/app/<release>` | One folder per installed release                   |
| `/srv/cutroom/app/current`   | Symlink to the live release folder                 |
| `/srv/cutroom/export`        | Nightly plain-file export of every format and edit |
| `/srv/cutroom/media`         | Content-addressed media store (`sha256/aa/bb/...`) |
| `/srv/cutroom/cache`         | Node cache shared by every edit                    |
| `/srv/cutroom/backups`       | Nightly database dumps and `media-backup.log`      |
| `/etc/cutroom/factory.yaml`  | Instance configuration (no secret values)          |
| `/etc/cutroom/env`           | Secret values by env var name, mode 0600           |

Every service runs inside `cutroom.slice`, whose CPU and memory size
come from `slice.day` in `factory.yaml`. An optional `slice.night`
window gets its own size: `cutroom-night.timer` applies it at
`slice.night.from` and `cutroom-day.timer` restores the day size at
`slice.night.to`. With `night: null` the day size holds all day.

## Prerequisites

On any systemd Linux host: Node 22 or newer, `pnpm`, `git`,
`postgresql-client` (for `pg_dump` and `pg_restore` when the backup
mode is `pg_dump`), and root (`sudo`) for the install. A GPU is never
required; it only makes some nodes faster.

## Install with an external database

The database already exists somewhere else (a managed instance or
another host). Cutroom then needs only the app role and, for the
owner-requested migration, the migrator role.

1. Ask the database owner for two roles and one database:
   - the app role (`CUTROOM_DATABASE_URL`): data access only, no DDL;
   - the migrator role (`CUTROOM_MIGRATOR_URL`): DDL, used only by
     `cutroom db migrate`;
   - a database both roles may connect to.
2. Put the two connection strings in `/etc/cutroom/env` by hand, by
   env var name, and keep mode 0600 on the file.
3. Copy `deploy/factory.example.yaml` to `/etc/cutroom/factory.yaml`
   and edit it for this instance: slice sizes, pools, media and backup
   paths, and `database.listen` (`direct` when this host may hold its
   own connection for the event stream, `pooled` when only a
   transaction pooler is reachable).
4. Take a Cutroom checkout as the release source and review the plan:

   ```sh
   sudo bash deploy/install.sh --dry-run
   ```

5. Run the install. It creates the `cutroom` user and the layout,
   installs the release and points `current` at it, renders
   `cutroom.slice` from `slice.day` plus the night and day timers from
   `slice.night`, installs every unit, enables the timers and
   services, and reloads systemd. It does not run a migration.
6. Start the slice and the server, then check health (below):

   ```sh
   sudo systemctl start cutroom.slice cutroom-serve.service
   sudo systemctl start cutroom-worker@heavy.service \
     cutroom-worker@render.service cutroom-worker@light.service
   ```

7. Run the database migration only when the instance owner asks:

   ```sh
   sudo bash deploy/install.sh --migrate
   ```

   The `--migrate` run re-points `current` at the same release and
   then runs `cutroom db migrate` with `CUTROOM_MIGRATOR_URL` sourced
   from `/etc/cutroom/env`. Confirm with `cutroom db status`.

## Install with a bundled database

The same host carries PostgreSQL itself, which suits a single-host or
evaluation install.

1. Install PostgreSQL from the host package manager (for example
   `sudo apt-get install -y postgresql` on Debian or Ubuntu; use the
   equivalent on other distributions) and start it.
2. As the database administrator, create the database and the two
   roles from the external-database steps above. The app role gets
   data access only; the migrator role owns the schema.
3. Continue with step 2 of the external-database install: secrets in
   `/etc/cutroom/env`, `factory.yaml`, dry run, install, start, health.
4. Set `backup.mode: pg_dump` (the default) so the nightly timer dumps
   the bundled database. An external database usually stays on
   `pg_dump` too, unless its owner already runs backups, in which case
   set `backup.mode: external` and the nightly job keeps only the
   media backup log.

## Health check

`GET /api/health` is public and reports, section by section: the
database status and pool size, the configured slots per pool, free
disk against the reserve, how many agent adapters are available, and
when the last backup finished. Overall `status` is `ok` only when the
database, disk and backup sections are all `ok`; agents report in
their own section without degrading the server, because manual
stations keep working with no adapter available.

```sh
curl -fsS 127.0.0.1:4310/api/health
```

A `degraded` answer names its own fix: database `down` means check
`CUTROOM_DATABASE_URL` and the database; disk `low` means free disk or
lower `disk_reserve_gb`; backup `missing` or `stale` means check
`systemctl status cutroom-backup.timer` and its journal.

## Upgrade

Only when the instance owner asks (C16), and never by editing the live
release folder in place:

1. Take a backup first and confirm a fresh dump exists (`ls` the
   backup directory; the health route shows the same time).
2. Review and run the install dry run from the new checkout, then the
   real install. A new release folder appears under
   `/srv/cutroom/app/` and `current` moves to it; the old folder stays
   for rollback.
3. Run the migration only when the owner asks:
   `sudo bash deploy/install.sh --migrate`.
4. Restart the services and verify health:

   ```sh
   sudo systemctl restart cutroom-serve.service \
     'cutroom-worker@*.service' cutroom-agents.service
   curl -fsS 127.0.0.1:4310/api/health
   ```

5. Watch the first jobs complete, then delete old release folders by
   hand once the new version has soaked. Migrations are forward-only:
   an upgrade never rewrites an applied migration.

## Rollback

Code rollback is repointing one symlink. It never undoes a migration.

1. List the release folders and pick the previous one.
2. Swap `current` atomically and restart:

   ```sh
   sudo ln -s /srv/cutroom/app/<previous-release> \
     /srv/cutroom/app/current.tmp
   sudo mv -Tf /srv/cutroom/app/current.tmp /srv/cutroom/app/current
   sudo systemctl restart cutroom-serve.service \
     'cutroom-worker@*.service' cutroom-agents.service
   ```

3. Verify health and re-check `cutroom db status`. If the new version
   migrated the database in a way the old code cannot read, stop and
   restore from backup instead (next section) — that decision belongs
   to the instance owner.

## Restore

Only when the instance owner asks (C16). Test restores on a staging
host or container first; a restore has passed when `cutroom db status`
on the restored database shows every migration applied.

1. Stop the writers: `cutroom-serve.service`, every
   `cutroom-worker@*.service` and `cutroom-agents.service`.
2. Restore the dump into the (usually new, empty) database with the
   migrator connection from `/etc/cutroom/env`, named above:

   ```sh
   pg_restore --dbname="$CUTROOM_MIGRATOR_URL" .../db-<stamp>.dump
   ```

   Print no connection value while doing this; the shell expands the
   env var name for you.

3. Restore the media store from its own backup, then prove nothing is
   missing: the newest block of `media-backup.log` lists every object
   with its size, and the restored folder must match it file for file.
4. Verify: `cutroom db status` shows every migration applied, then
   start the slice and services and check `GET /api/health`.
5. Re-run one small edit end to end before reopening the factory.

## Backups and the nightly export

`cutroom-backup.timer` (03:30) runs `deploy/backup.sh`, which either
runs `pg_dump` into `backup.dir` (mode `pg_dump`) or records that the
instance's own backups cover the database (mode `external`), then
appends the media inventory to `media-backup.log` and prunes dumps
past `backup.retention_days`. `cutroom-export.timer` (04:00) writes
the plain-file export of every format and edit into `export.dir`;
media is never exported. The health route's backup section reads the
newest dump in `backup.dir`, so a missed night shows up as `stale`
within a day and a half.

## Rotating secrets

Secrets rotate by env var name, never by editing code or config
values. The names on a factory server are `CUTROOM_DATABASE_URL` and
`CUTROOM_MIGRATOR_URL` in `/etc/cutroom/env`; agent account
credentials stay in each CLI's own store on the host.

1. Change the credential at its owner (for the database, the database
   administrator rotates the role password).
2. Replace the value in `/etc/cutroom/env`, keeping mode 0600. Never
   paste the value into a ticket, log or chat.
3. Restart only what reads it: `systemctl restart
cutroom-serve.service 'cutroom-worker@*.service'` for the app URL;
   the migrator URL is read only by an owner-requested
   `cutroom db migrate` run, so it needs no restart.
4. Verify with the health route (database section `ok`) and one real
   job. Remove the old value from wherever it was copied before.

## Day and night slice sizes

Check the live size with
`systemctl show cutroom.slice -p CPUQuotaPerSecUSec -p MemoryMax`.
Change sizes in `factory.yaml` (`slice.day`, `slice.night`) and re-run
the install so the slice, `slice.env` and the two timers are rendered
again; the timers then apply the new sizes without a restart of the
services inside the slice. To switch by hand, run
`deploy/systemd/cutroom-night.sh night` or `... day` as root.

## Staging verification

Before calling an install good on a real instance, prove it on a
staging VM or container: `systemd-analyze verify` the installed units,
run the install dry run and the real install, start the slice, serve
and one worker per pool, hit `GET /api/health`, then restore the
nightly dump into a scratch database and confirm `cutroom db status`
passes. Bundled and external database installs both end at the same
health answer; only the backup mode differs.
