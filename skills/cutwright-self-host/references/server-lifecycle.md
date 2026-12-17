# Server lifecycle reference

Reference for `cutwright-self-host`. Live operations run only when the instance
owner asks. Read `docs/runbook-server.md` for exact commands.

## Upgrade and rollback

- Take a backup first and confirm a fresh dump exists. On systemd move legacy
  account state out of the release folder into `/srv/cutwright/state` when needed,
  review the install dry run, install the new release folder and let `current`
  point at it, then run the migration only with the owner's ask, restart
  services and check health. Old release folders stay for rollback.
- On containers build a new image tag, stop app services while volumes and the
  database stay, run the owner-requested migration with the new image, reapply
  DML grants after migration, start app services on the new tag and check
  health.
- Code rollback is an atomic `current` symlink swap on systemd or a previous
  image tag on containers; it never undoes a migration. When an older schema is
  needed, stop and restore the pre-upgrade dump with the owner's decision.
- Migrations are forward-only and are never rewritten or applied implicitly.

## Backup and export

- Systemd `cutwright-backup.timer` at 03:30 runs `deploy/backup.sh`: in `pg_dump`
  mode it writes the dump, media inventory snapshot and accounts copy staged
  together, then `backup-<stamp>.json` and `backup-complete.json`, appends the
  inventory to `media-backup.log`, and prunes dumps past `retention_days`. In
  `external` mode it skips the dump and records the media log only.
- `cutwright-export.timer` at 04:00 writes the plain-file export of every format
  and edit into `export.dir`; media is never exported.
- Containers define no backup or export timer. The host scheduler runs the
  one-off dump command (with `--dbname="$CUTWRIGHT_DATABASE_URL"`, temp file then
  rename, media inventory append, prune) or the inventory-only command for
  `backup.mode: external`. Health reports `unverified` for external backups.
- The health backup section reads `backup-complete.json`; a missed night shows
  `missing` or `stale`.

## Restore

- Restore only when the owner asks and test on staging first. Never write into
  the live database named by `CUTWRIGHT_DATABASE_URL`: create a uniquely stamped
  restore database, guard against naming the live one, restore the dump, then
  restore media from its own backup and prove it matches the newest block of
  `media-backup.log` file for file.
- On systemd restore into a verified non-live database using the migrator
  credential split into `PG*` env vars, then point the app URL at it. On
  containers restore into an empty stamped database and point only the database
  name segment of the URLs at it; keep the old database until the restored one
  soaks.
- Pass when `cutwright db status` shows every migration applied on the restored
  database, health is green and one small edit runs end to end.

## Secret rotation

- Rotate by env var name only: change the credential at its owner, replace the
  value in the host env file at mode `0600`, restart only services that read it
  (migrator URL needs no restart), and verify health plus one real job.
- Container bundled credentials: `POSTGRES_PASSWORD` belongs to the bootstrap
  superuser and only restarts `postgres`; rotating an app or migrator role also
  rebuilds its connection-string env name on the host before restarting or the
  next migration.
- Agent account credentials never enter the env file; each CLI keeps its own
  store in its operator home. Rotate there and restart `agents`.

## Slice sizing

- Systemd renders `cutwright.slice` from `slice.day`; optional `slice.night` with
  a `from`/`to` window adds day and night timers that switch sizes at those
  times. Re-run the install after changing sizes; check live values with
  `systemctl show cutwright.slice -p CPUQuotaPerSecUSec -p MemoryMax`.
- Containers have six per-service caps (postgres, server, worker-heavy,
  worker-render, worker-light, agents) that sum to the slice; change all six
  together in an override file, and remember there is no night timer.
