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
2. Secrets are named in `factory.yaml`, never valued. The app role
   lives in `/etc/cutroom/env` (mode 0600); the migrator (DDL)
   credential lives only in `/etc/cutroom/migrator.env` (mode 0600,
   root), because every service loads the first file and no service
   may receive the second. Logs, tickets and chat never carry a
   secret value; refer to each secret by its env var name.

## Layout on the host

| Path                         | What it holds                                                   |
| ---------------------------- | --------------------------------------------------------------- |
| `/srv/cutroom/app/<release>` | One folder per installed release (root-owned)                   |
| `/srv/cutroom/app/current`   | Symlink to the live release folder (root-owned)                 |
| `/srv/cutroom/export`        | Nightly plain-file export of every format and edit              |
| `/srv/cutroom/media`         | Content-addressed media store (`sha256/aa/bb/...`)              |
| `/srv/cutroom/cache`         | Node cache shared by every edit                                 |
| `/srv/cutroom/state`         | Account store and sessions (mode 0700)                          |
| `/srv/cutroom/backups`       | Nightly dumps, completion records and the media log (mode 0700) |
| `/etc/cutroom/factory.yaml`  | Instance configuration (no secret values)                       |
| `/etc/cutroom/env`           | App-role secret values by env var name, mode 0600               |
| `/etc/cutroom/migrator.env`  | Migrator secret value by env var name, mode 0600, root only     |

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
     `cutroom db migrate` and by a root-run restore;
   - a database both roles may connect to.
2. Put the app connection string in `/etc/cutroom/env` and the
   migrator connection string in `/etc/cutroom/migrator.env`, by
   hand and by env var name, keeping mode 0600 on both files. The
   migrator value never goes into `/etc/cutroom/env`: every service
   loads that file, and no service may receive the DDL credential.
3. Copy `deploy/factory.example.yaml` to `/etc/cutroom/factory.yaml`
   and edit it for this instance: slice sizes, pools, media and backup
   paths, and `database.listen` (`direct` when this host may hold its
   own connection for the event stream, `pooled` when only a
   transaction pooler is reachable).
4. Take a Cutroom checkout as the release source and review the plan:

   ```sh
   sudo bash deploy/install.sh --dry-run
   ```

5. Run the install. It creates the `cutroom` user and the layout
   (release folders root-owned, data folders cutroom-owned), installs
   the release and points `current` at it, renders `cutroom.slice`
   from `slice.day` plus the night and day timers from `slice.night`,
   installs every unit, enables the serve and worker services, enables
   and starts the backup timer (plus the night and day timers when
   configured), and reloads systemd. It does not run a migration. The
   export timer and agents service are installed as unit files but
   stay disabled until their commands land (P9.13 export, P12 agents),
   so a fresh install cannot fail nightly or boot-loop on a command
   that does not exist yet.
6. Start the slice and the server, then check health (below). The
   backup timer was already started by the install; starting it again
   is harmless and proves it is active on this host:

   ```sh
   sudo systemctl start cutroom.slice cutroom-serve.service
   sudo systemctl start cutroom-worker@heavy.service \
     cutroom-worker@render.service cutroom-worker@light.service
   sudo systemctl start cutroom-backup.timer
   systemctl is-active cutroom-backup.timer
   ```

7. Run the database migration only when the instance owner asks:

   ```sh
   sudo bash deploy/install.sh --migrate
   ```

   The `--migrate` run re-points `current` at the same release and
   then runs `cutroom db migrate` with `CUTROOM_MIGRATOR_URL` sourced
   from the root-only `/etc/cutroom/migrator.env`. Confirm in a root
   shell with the same file sourced:

   ```sh
   sudo -i
   set -a; . /etc/cutroom/migrator.env; set +a
   /srv/cutroom/app/current/packages/cli/bin/cutroom db status \
     --config /etc/cutroom/factory.yaml
   ```

Accounts live outside every release folder: run `cutroom user add`
on the host with `CUTROOM_STATE_DIR=/srv/cutroom/state` set (the same
variable the serve unit carries), so accounts land in
`/srv/cutroom/state/accounts.json`, never under `app/current`.

## Install with a bundled database

The same host carries PostgreSQL itself, which suits a single-host or
evaluation install.

1. Install PostgreSQL from the host package manager (for example
   `sudo apt-get install -y postgresql` on Debian or Ubuntu; use the
   equivalent on other distributions) and start it.
2. As the database administrator, create the database and the two
   roles from the external-database steps above. The app role gets
   data access only; the migrator role owns the schema.
3. Continue with step 2 of the external-database install: the app
   secret in `/etc/cutroom/env`, the migrator secret only in
   `/etc/cutroom/migrator.env`, `factory.yaml`, dry run, install,
   start, health.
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
`systemctl status cutroom-backup.timer` and its journal. With
`backup.mode: external` the backup section reads `unverified`: the
database instance runs its own backups, so this host reports that it
cannot judge their freshness instead of claiming `missing`.

## Upgrade

Only when the instance owner asks (C16), and never by editing the live
release folder in place:

1. Take a backup first and confirm a fresh dump exists (`ls` the
   backup directory; the health route shows the same time).
2. If this host was installed before account state moved to
   `/srv/cutroom/state`, move the old accounts file out of the live
   release before the symlink moves, owned by `cutroom` and mode 0600:

   ```sh
   sudo install -d -o cutroom -g cutroom -m 0700 /srv/cutroom/state
   sudo install -o cutroom -g cutroom -m 0600 \
     /srv/cutroom/app/current/.cutroom/accounts.json \
     /srv/cutroom/state/accounts.json
   ```

   Skip this when `/srv/cutroom/state/accounts.json` already exists.
   Hosts from the older runbook may also have `CUTROOM_MIGRATOR_URL`
   in `/etc/cutroom/env`; the installer moves that assignment into
   `/etc/cutroom/migrator.env` and removes it from the service file
   without printing its value, and you can confirm by env var name
   only that `/etc/cutroom/env` no longer names it.

3. Review and run the install dry run from the new checkout, then the
   real install. A new release folder appears under
   `/srv/cutroom/app/` and `current` moves to it; the old folder stays
   for rollback. The installer reclaims `/srv/cutroom/app` as
   root-owned, refreshes every installed unit file (the export timer
   and agent runner remain installed but disabled until their commands
   land, P9.13 and P12) and moves any legacy migrator credential out of
   the service env file atomically with mode 0600.
4. Run the migration only when the owner asks:
   `sudo bash deploy/install.sh --migrate`.
5. Restart the services and verify health (once `cutroom-agents.service`
   is enabled after P12, restart it here too):

   ```sh
   sudo systemctl restart cutroom-serve.service \
     'cutroom-worker@*.service'
   curl -fsS 127.0.0.1:4310/api/health
   ```

6. Watch the first jobs complete, then delete old release folders by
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
     'cutroom-worker@*.service'
   ```

3. Verify health and re-check `cutroom db status`. If the new version
   migrated the database in a way the old code cannot read, stop and
   restore from backup instead (next section) — that decision belongs
   to the instance owner.

## Restore

Only when the instance owner asks (C16). Test restores on a staging
host or container first; a restore has passed when `cutroom db status`
on the restored database shows every migration applied.

1. Stop the writers: `cutroom-serve.service` and every
   `cutroom-worker@*.service`.
2. Pick one completed backup and read its record. The record
   `backup-<stamp>.json` in the backup directory names the dump, its
   SHA-256, the matching media stamp and the accounts copy of the
   same run; never pair the newest dump with the newest inventory
   from a different run. Verify the dump before trusting it:

   ```sh
   cat /srv/cutroom/backups/backup-<stamp>.json
   sha256sum /srv/cutroom/backups/db-<stamp>.dump
   ```

   The hash must equal `dumpSha256` in the record.

3. Create a new, empty restore-target database (for example
   `cutroom_restore_<stamp>`) owned by the migrator role, and point
   `CUTROOM_RESTORE_URL` at it in your root shell. The target
   database name must differ from the live database named by
   `CUTROOM_DATABASE_URL` in `/etc/cutroom/env`; check both names
   before continuing, because a restore must never target the live
   database. Restore with the connection split into the separate
   `PG*` parts libpq reads (a whole URL in one variable does not
   connect), so no credential value reaches process arguments:

   ```sh
   sudo -i
   set -a; . /etc/cutroom/migrator.env; set +a
   # Set CUTROOM_RESTORE_URL by hand above: the restore target only.
   rest=${CUTROOM_RESTORE_URL#*:/}
   rest=${rest#/}
   rest=${rest%%\?*}
   authority=${rest%%/*}
   PGDATABASE=${rest#*/}
   userinfo=${authority%@*}; hostport=${authority##*@}
   PGUSER=${userinfo%%:*}; case "$userinfo" in *:*) PGPASSWORD=${userinfo#*:};; esac
   PGHOST=${hostport%%:*}; case "$hostport" in *:*) PGPORT=${hostport##*:};; esac
   export PGDATABASE PGUSER PGPASSWORD PGHOST PGPORT
   pg_restore --no-owner --dbname="$PGDATABASE" \
     /srv/cutroom/backups/db-<stamp>.dump
   ```

   Print no connection value while doing this; the shell expands the
   env var names for you. Percent-encoded characters in a password
   must be decoded by hand before this works (see `deploy/backup.sh`
   for the parsing it uses).

4. Restore the media store from its own backup, then prove nothing
   is missing against the matching block: the block of
   `media-backup.log` headed by the record's `mediaStamp` lists every
   object with its size, and the restored folder must match that
   block file for file. Then restore the accounts-only copy the record
   names (when it names one) into `/srv/cutroom/state/`; it carries
   users and no sessions, so every account signs in again and sessions
   revoked after the snapshot stay revoked. Never copy an old live
   account file wholesale over the restored one, and a restore without
   the accounts copy brings back the database but not the file-store
   sign-ins.
5. Verify against the restore target and require `ok`. `db status`
   prefers the migrator env var factory.yaml names (default
   `CUTROOM_MIGRATOR_URL`), and step 3 sourced that var for the live
   database, so point that same var at `CUTROOM_RESTORE_URL` for this
   one command; checking the app var alone would verify the live
   database instead of the restore:

   ```sh
   CUTROOM_MIGRATOR_URL=$CUTROOM_RESTORE_URL \
     /srv/cutroom/app/current/packages/cli/bin/cutroom db status \
     --config /etc/cutroom/factory.yaml
   ```

   `db status` shows every migration applied only when the restored
   schema is whole.

6. Point the services at the verified restore target before starting
   them: replace `CUTROOM_DATABASE_URL` in `/etc/cutroom/env` (by env
   var name only, keeping mode 0600) with the restore-target
   connection string, or rename the verified restore-target database
   to the live database name when restoring in place. Then start the
   slice and services and check `GET /api/health`: the database
   section must read `ok` against the verified restore target.

7. Re-run one small edit end to end before reopening the factory.

## Backups and the nightly export

`cutroom-backup.timer` (03:30) runs `deploy/backup.sh`, which either
runs `pg_dump` into `backup.dir` (mode `pg_dump`) or records that the
instance's own backups cover the database (mode `external`). The dump,
the media inventory snapshot and the accounts copy are staged first
and published together, then `backup-<stamp>.json` (also copied to
`backup-complete.json`) records the dump hash, the matching media
stamp and the accounts copy. Only then is the inventory appended to
`media-backup.log` and are regular dump files past
`backup.retention_days` pruned (symlinks and directories are never
removed). The health route's backup section reads the completion
record, so a missed or half-finished night shows up as `missing` or
`stale` within a day and a half, and an external setup reads
`unverified`. The installer also installs `cutroom-export.timer`
(04:00) for the plain-file export and `cutroom-agents.service` for the
agent runner, but leaves both disabled until their commands land with
P9.13 (export) and P12 (agents). Enable and start them only after a
release carrying those commands is installed; starting them earlier
would make systemd fail the nightly export and boot-loop the agent
runner on a missing subcommand.

## Rotating secrets

Secrets rotate by env var name, never by editing code or config
values. On a factory server `CUTROOM_DATABASE_URL` lives in
`/etc/cutroom/env` and `CUTROOM_MIGRATOR_URL` only in
`/etc/cutroom/migrator.env`; agent account credentials stay in each
CLI's own store on the host.

1. Change the credential at its owner (for the database, the database
   administrator rotates the role password).
2. Replace the value in its own file (`env` for the app URL,
   `migrator.env` for the migrator URL), keeping mode 0600. Never
   paste the value into a ticket, log or chat.
3. Restart only what reads it: `systemctl restart
cutroom-serve.service 'cutroom-worker@*.service'` for the app URL;
   the migrator URL is read only by an owner-requested
   `cutroom db migrate` run or a root restore, so it needs no restart.
4. Verify with the health route (database section `ok`) and one real
   job. Remove the old value from wherever it was copied before.

## Day and night slice sizes

Check the live size with
`systemctl show cutroom.slice -p CPUQuotaPerSecUSec -p MemoryMax`.
Change sizes in `factory.yaml` (`slice.day`, `slice.night`) and re-run
the install so the slice, `slice.env` and the two timers are rendered
again; the timers then apply the new sizes without a restart of the
services inside the slice. To switch by hand, run the root-owned
helper the installer placed at `/etc/cutroom/cutroom-night.sh night`
or `... day` as root.

## Staging verification

Before calling an install good on a real instance, prove it on a
staging VM or container: `systemd-analyze verify` the installed units,
run the install dry run and the real install, start the slice, serve
and one worker per pool, hit `GET /api/health`, then restore the
nightly dump into a scratch database and confirm `cutroom db status`
passes. Bundled and external database installs both end at the same
health answer; only the backup mode differs.
