---
name: cutwright-self-host
description: Use when installing, upgrading, backing up, restoring, rotating secrets or sizing a self-hosted Cutwright server: choose the systemd or container install and bundled or external database, prepare factory.yaml and secret env files by name, run health checks, and follow owner-only migration and restore rules.
cutwright-version: '>=0.1.0'
---

# Cutwright self-hosting

Use this skill when you install or keep one Cutwright factory server running. Come back to the `cutwright` skill for core terms when the server is healthy or the job moves to another area. Read `../cutwright-actions/SKILL.md` for what happens through the server API and `../cutwright-develop/SKILL.md` before changing deploy scripts or server code.

A Cutwright server is a live system. Deploys, database migrations, restores and unit changes run only when the instance owner asks in the task. The container and systemd installs share one folder layout and one `factory.yaml`, so switching between them changes only how processes start. The complete procedures live in the Cutwright checkout's `docs/runbook-server.md`; the installed reference pages carry the steps an instance operator needs, and this skill is the map and the rules.

## What to read

| Read                                                             | Use it for                                                                                |
| ---------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| [references/server-install.md](references/server-install.md)     | Layout, prerequisites, config and env names, both installs and the health checks.         |
| [references/server-lifecycle.md](references/server-lifecycle.md) | Upgrade, rollback, backup, restore, secret rotation and slice sizing.                     |
| `docs/runbook-server.md`                                         | Exact commands for each step when you have a Cutwright checkout; this skill points to it. |
| `deploy/factory.example.yaml`                                    | The config shape with comments; copy it to `/etc/cutwright/factory.yaml`.                 |
| `deploy/compose.yaml` and `deploy/compose.external.yaml`         | Container services, profiles and the external-database override.                          |
| `../cutwright-debug/SKILL.md`                                    | `CR-E9xxx` codes and tool or config hints.                                                |

## Live commands

These commands read schemas and change no files. Run them from the checkout root or a folder inside the workspace.

```bash
cutwright schema workspace
cutwright skills list
```

## Steps

1. Choose the install shape and read the runbook first.
   - Pick systemd or containers and a bundled or external PostgreSQL 15 or newer. Containers with the bundled profile suit a single-host evaluation install; systemd plus an external managed database suits a shared host.
   - The image and compose file never install systemd units, and systemd never needs Docker. Both use the same paths for media, cache, export, backups, config and env, so one `factory.yaml` works for either.
   - Read the reference page for your shape and, in a Cutwright checkout, the matching `docs/runbook-server.md` section before running anything.
   - Done when you can name the install shape, the database shape, the config path and the env file path for this host.

2. Prepare config and secret names before first start.
   - Copy `deploy/factory.example.yaml` to `/etc/cutwright/factory.yaml` and edit instance name and language, database listen mode, slice sizes, paths, pool slots, pressure thresholds, backup mode and agent ladders. Keep env var _names_ in config; never put a secret value in any file under git or `/etc/cutwright/factory.yaml`.
   - Create the env file by hand with mode `0600`: `/etc/cutwright/env` on systemd or `deploy/.env` on containers. Name `POSTGRES_PASSWORD`, `CUTWRIGHT_APP_DB_PASSWORD`, `CUTWRIGHT_MIGRATOR_DB_PASSWORD`, `CUTWRIGHT_DATABASE_URL` and `CUTWRIGHT_MIGRATOR_URL`; values live only on the host. On systemd keep the migrator URL in root-only `/etc/cutwright/migrator.env`, not in the file every service loads.
   - The app role `cutwright_app` has data access only and no DDL. The migrator role `cutwright_migrator` owns the schema but is never a superuser. Compose passes each name only to the service that needs it.
   - Done when config holds only names and non-secret settings, neither env file is in git, and the app and migrator roles are distinct.

3. Install and start.
   - Systemd: review `sudo bash deploy/install.sh --dry-run`, then run the install, start the slice, serve, one worker per pool and the backup timer, then check health. A new release lands in its own folder and `current` points at it.
   - Containers with bundled PostgreSQL: build `deploy/Containerfile` (`docker build -f deploy/Containerfile -t cutwright:local .`), start only `postgres` with `--profile bundled-db`, create the `cutwright_app` and `cutwright_migrator` roles with `CREATE ROLE` SQL streamed on stdin (never `-c`), run the owner-requested migration, grant DML to `cutwright_app` (`GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO cutwright_app;` plus sequences and default privileges), then start server and workers without the one-off migrate service.
   - Containers with an external database: add `-f deploy/compose.external.yaml` and no bundled profile; the override fails fast when `CUTWRIGHT_DATABASE_URL` is missing. Have the database owner grant the same DML after every owner-requested migration.
   - Done when the stack starts from the documented commands, `GET /api/health` answers, and `cutwright doctor` reports the local setup clean inside the slice (`--fix` only when repair is intended).

4. Prove health and expose safely.
   - `GET /api/health` is public by design and reports database, pool slots, free disk, agent adapters and last backup. `status: ok` requires database, disk and backup sections all `ok`; agents degrade nothing because manual stations keep working.
   - Publish only on host loopback and put a TLS-terminating reverse proxy (Caddy or nginx) in front. Never publish the plain HTTP port on a network interface; Docker port publishing bypasses the host firewall.
   - Verify session cookies are `Secure` behind the proxy and CORS allows only the app origin before exposure. Restrict `/api/health` at the proxy if instance state should not be public.
   - Done when health is green, the proxy terminates TLS on loopback upstream, and those cookie and CORS checks are recorded.

5. Run day-two lifecycle only on the owner's ask.
   - Upgrade: back up first and confirm a fresh dump exists; install the new release folder or image tag (never edit the live folder), run the migration only with the owner's explicit ask, restart services, check health and watch first jobs before deleting old releases.
   - Rollback: code rollback is an atomic `current` symlink swap on systemd or an image tag change on containers; it never undoes a migration. If the new schema is unreadable by old code, stop and ask the owner about a restore instead.
   - Backup: `cutwright-backup.timer` at 03:30 runs `deploy/backup.sh`, publishing dump, media inventory and accounts copy together before appending `media-backup.log`; `cutwright-export.timer` writes the plain-file export without media. Containers have no timer, so the host scheduler runs the dump and inventory one-off commands; `backup.mode: external` records only the media log.
   - Done when the documented backup/upgrade/rollback procedure ran as the owner asked and health is green again.

6. Restore and rotate secrets carefully.
   - Restore only when the owner asks and never into the live database: restore into a verified uniquely stamped non-live database, restore media from its own backup, compare it against the newest block of `media-backup.log` file for file, prove `cutwright db status` shows every migration applied, then point the app URL at it and re-run one small edit.
   - Rotate secrets by env var name only: change the credential at its owner, replace the value in the host env file at mode `0600`, restart only services that read it, and verify health plus one real job. Agent account credentials stay in each CLI's own store on the host, never in the env file.
   - Slice sizes live in `factory.yaml` `slice.day` and optional `slice.night`; re-run the install to render units and timers rather than editing live unit files. Containers have six per-service caps that must sum to the slice and change together, with no night timer.
   - Done when the restored database and media match, secrets are absent from tickets/logs/chat, and the live slice matches config.

## Reference

- **Install paths.** `/srv/cutwright/app/<release>`, `/srv/cutwright/media`, `/srv/cutwright/cache`, `/srv/cutwright/export`, `/srv/cutwright/backups`, `/etc/cutwright/factory.yaml`, `/etc/cutwright/env`; compose mounts named volumes at the same paths and reads `deploy/.env` beside the compose file.
- **Compose profiles.** `bundled-db` starts PostgreSQL 17 beside the app, `migrate` is a one-off profile that alone receives `CUTWRIGHT_MIGRATOR_URL`, and `deploy/compose.external.yaml` removes the bundled dependency for an external database.
- **Health sections.** `/api/health` reports database status and pool size, configured slots, free disk against the reserve, available adapters and last backup; `degraded` names the section to fix.
- **Finding codes.** `CR-E9001` required tool missing or too old; `CR-E9114`/`CR-E9115` ffmpeg missing or missing an encoder; `CR-E9116`/`CR-E9118` HyperFrames or pinned font; `CR-E9123` free disk below minimum; `CR-E9125` lock folder not writable. Follow the finding's install or fix hint and run `cutwright doctor`.

## Next

- Read `../cutwright-actions/SKILL.md` to work with projects, stations and formats on the running server.
- Read `../cutwright-debug/SKILL.md` when `cutwright doctor` or a server command reports a finding.

## Related

- `../cutwright/SKILL.md` for core terms and the command map.
- `../cutwright-extensions/SKILL.md` when the instance loads an extension package.
- `../cutwright-develop/SKILL.md` before changing deploy scripts, migrations or server code.
