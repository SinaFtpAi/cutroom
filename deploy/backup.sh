#!/usr/bin/env bash
# Nightly backup for one Cutroom instance (task P9.10): the database dump
# plus the media backup log, run by cutroom-backup.timer.
#
# Config decides who dumps the database (factory.yaml backup.mode):
# - pg_dump:   this host runs pg_dump into backup.dir every night.
# - external:  the database instance runs its own backups; this script
#              skips the dump and still writes the media backup log, so
#              one log always says what media a restore must bring back.
# The connection string is read from the environment variable named by
# database.url_env; its value is never printed here (dry runs included).
set -euo pipefail

usage() {
  cat <<'EOF'
Usage: deploy/backup.sh [--dry-run] [--config <file>] [--help]

Runs the nightly Cutroom backup described by the factory config.

  --dry-run          Print every step and change nothing.
  --config <file>    Factory config path (default /etc/cutroom/factory.yaml).
  --help             Show this text.
EOF
}

DRY_RUN=0
CONFIG_PATH=/etc/cutroom/factory.yaml

while [ "$#" -gt 0 ]; do
  case "$1" in
    --dry-run) DRY_RUN=1 ;;
    --config)
      [ "$#" -ge 2 ] || { echo "backup.sh: --config needs a value." >&2; exit 2; }
      CONFIG_PATH=$2
      shift
      ;;
    --help | -h)
      usage
      exit 0
      ;;
    *)
      echo "backup.sh: unknown argument: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
  shift
done

if [ ! -f "$CONFIG_PATH" ]; then
  echo "backup.sh: factory config not found: $CONFIG_PATH" >&2
  echo "Copy deploy/factory.example.yaml there and fill it in (docs/runbook-server.md)." >&2
  exit 1
fi

# Reads one key inside a two-space section (backup.mode) or at the top
# level (media_root). Like install.sh, no YAML parser is promised on the
# host, and the shipped example documents this block form.
section_value() {
  awk -v section="$1" -v key="$2" '
    /^[^ ]/ { in_section = ($0 ~ "^" section ":"); next }
    in_section && $1 == key ":" {
      value = $2; gsub(/"/, "", value); print value; exit
    }
  ' "$CONFIG_PATH" | tr -d "\"'"
}

top_value() {
  awk -v key="$1" '
    /^[^ ]/ && $1 == key ":" {
      value = $2; gsub(/"/, "", value); print value; exit
    }
  ' "$CONFIG_PATH" | tr -d "\"'"
}

BACKUP_MODE=$(section_value backup mode)
BACKUP_DIR=$(section_value backup dir)
RETENTION_DAYS=$(section_value backup retention_days)
MEDIA_ROOT=$(top_value media_root)
DATABASE_URL_ENV=$(section_value database url_env)

# A backup:/database: section that is present but whose keys did not
# parse must fail loudly: flow style (`backup: {mode: external, ...}`)
# or a typo'd key would otherwise fall back to the defaults below and
# run pg_dump to the default directory instead of the configured one.
section_present() {
  grep -Eq "^$1:([[:space:]]|$)" "$CONFIG_PATH"
}

section_is_flow() {
  grep -Eq "^$1:[[:space:]]*\{" "$CONFIG_PATH"
}

fail_config() {
  echo "backup.sh: $1" >&2
  echo "Use the block style documented in deploy/factory.example.yaml." >&2
  exit 1
}

if section_present backup; then
  section_is_flow backup && fail_config "backup: uses flow style in $CONFIG_PATH, which this script cannot read."
  [ -n "$BACKUP_MODE" ] || fail_config "backup.mode is missing or unreadable in $CONFIG_PATH."
  [ -n "$BACKUP_DIR" ] || fail_config "backup.dir is missing or unreadable in $CONFIG_PATH."
fi
if section_present database; then
  section_is_flow database && fail_config "database: uses flow style in $CONFIG_PATH, which this script cannot read."
  [ -n "$DATABASE_URL_ENV" ] || fail_config "database.url_env is missing or unreadable in $CONFIG_PATH."
fi

# Defaults keep a hand-trimmed config usable; the example config sets all.
BACKUP_MODE=${BACKUP_MODE:-pg_dump}
BACKUP_DIR=${BACKUP_DIR:-/srv/cutroom/backups}
RETENTION_DAYS=${RETENTION_DAYS:-14}
MEDIA_ROOT=${MEDIA_ROOT:-/srv/cutroom/media}
DATABASE_URL_ENV=${DATABASE_URL_ENV:-CUTROOM_DATABASE_URL}

STAMP=$(date -u +%Y%m%dT%H%M%SZ)
DUMP_FILE="$BACKUP_DIR/db-$STAMP.dump"
# pg_dump writes to a temporary name that health never counts as a
# backup (its probe matches db-<stamp>.dump exactly); the temp file is
# renamed to the final name only after a successful dump, so a failed
# or killed run cannot leave a partial dump looking fresh.
TEMP_DUMP_FILE="$BACKUP_DIR/.db-$STAMP.dump.tmp"
MEDIA_LOG_FILE="$BACKUP_DIR/media-backup.log"

step() {
  if [ "$DRY_RUN" -eq 1 ]; then
    printf '[dry-run] %s\n' "$*"
  else
    printf '+ %s\n' "$*"
    "$@"
  fi
}

note_step() {
  if [ "$DRY_RUN" -eq 1 ]; then
    printf '[dry-run] %s\n' "$*"
  else
    printf '+ %s\n' "$*"
  fi
}

note_step "backup plan: mode $BACKUP_MODE, directory $BACKUP_DIR, retention $RETENTION_DAYS days"
step mkdir -p "$BACKUP_DIR"

# The dump step. The printed command names the env var, never its value,
# so the plan is safe to paste into a ticket or a log.
case "$BACKUP_MODE" in
  pg_dump)
    if [ "$DRY_RUN" -eq 1 ]; then
      note_step "run pg_dump --format=custom --file=$TEMP_DUMP_FILE \"\$$DATABASE_URL_ENV\" (connection passed by environment, never printed)"
      note_step "rename $TEMP_DUMP_FILE to $DUMP_FILE on success"
    else
      connection_string=${!DATABASE_URL_ENV:-}
      if [ -z "$connection_string" ]; then
        echo "backup.sh: environment variable $DATABASE_URL_ENV is not set; add it to /etc/cutroom/env by name." >&2
        exit 1
      fi
      # Never run this through step(): step prints its arguments, so a
      # connection string in argv would land in the journal and stay
      # visible in /proc/<pid>/cmdline. Print a redacted line instead
      # and pass the connection to pg_dump through PGDATABASE.
      printf '+ pg_dump --format=custom --file=%s (database from %s environment)\n' "$TEMP_DUMP_FILE" "$DATABASE_URL_ENV"
      if ! PGDATABASE="$connection_string" pg_dump --format=custom --file="$TEMP_DUMP_FILE"; then
        rm -f "$TEMP_DUMP_FILE"
        echo "backup.sh: pg_dump failed; no backup was recorded." >&2
        unset connection_string
        exit 1
      fi
      unset connection_string
      step mv "$TEMP_DUMP_FILE" "$DUMP_FILE"
      note_step "wrote database dump $DUMP_FILE"
    fi
    ;;
  external)
    note_step "external backups configured in $CONFIG_PATH; skipping the database dump (the instance runs its own backups)"
    ;;
  *)
    echo "backup.sh: backup.mode must be pg_dump or external in $CONFIG_PATH, got: $BACKUP_MODE" >&2
    exit 1
    ;;
esac

# The media log is the restore checklist: every object under the media
# root with its size, so a restore can prove nothing was left behind.
if [ "$DRY_RUN" -eq 1 ]; then
  note_step "append the media inventory of $MEDIA_ROOT to $MEDIA_LOG_FILE"
else
  printf '# %s media_root=%s\n' "$STAMP" "$MEDIA_ROOT" >>"$MEDIA_LOG_FILE"
  if [ -d "$MEDIA_ROOT" ]; then
    (cd "$MEDIA_ROOT" && find . -type f -printf '%P %s\n' | LC_ALL=C sort) >>"$MEDIA_LOG_FILE"
    note_step "appended the media inventory of $MEDIA_ROOT to $MEDIA_LOG_FILE"
  else
    printf '# media root missing: %s\n' "$MEDIA_ROOT" >>"$MEDIA_LOG_FILE"
    echo "backup.sh: media root not found: $MEDIA_ROOT (recorded in $MEDIA_LOG_FILE)" >&2
    exit 1
  fi
fi

step find "$BACKUP_DIR" -maxdepth 1 -name 'db-*.dump' -mtime "+$RETENTION_DAYS" -delete
note_step "backup run finished (health reports the newest dump from $BACKUP_DIR)"
