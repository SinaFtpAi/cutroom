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
#
# Publish order (fix round): the dump, the per-run media inventory
# snapshot and the accounts copy are staged under temporary names
# first. Only when every piece succeeded are they published (dump and
# accounts renamed in, inventory appended to media-backup.log) and
# the completion record backup-<stamp>.json (also copied to
# backup-complete.json) written. Health reads the completion record,
# so a run that died halfway never looks fresh, and a restore pairs
# one dump with the inventory and accounts of the same run.
set -euo pipefail
# Dumps and inventories are instance data: never world-readable just
# because the host umask is permissive (the backup unit also sets
# UMask=0077; this keeps direct runs equally strict).
umask 077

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
# host, and the shipped example documents this block form. The value is
# the rest of the line (a quoted path may contain spaces; reading only
# the second word truncated it and pruned the wrong directory), with
# one pair of surrounding quotes removed when the whole value is quoted.
section_value() {
  awk -v section="$1" -v key="$2" '
    /^[^ ]/ { in_section = ($0 ~ "^" section ":"); next }
    in_section && $0 ~ "^[ ]+" key ":" {
      line = $0
      sub(/^[ ]+[A-Za-z_]+:[ ]*/, "", line)
      sub(/[[:space:]]+$/, "", line)
      first = substr(line, 1, 1)
      last = substr(line, length(line), 1)
      if ((first == "\"" || first == sprintf("%c", 39)) && last == first && length(line) >= 2) {
        line = substr(line, 2, length(line) - 2)
      }
      print line; exit
    }
  ' "$CONFIG_PATH"
}

top_value() {
  awk -v key="$1" '
    /^[^ ]/ && $0 ~ "^" key ":" {
      line = $0
      sub(/^[^:]+:[ ]*/, "", line)
      sub(/[[:space:]]+$/, "", line)
      first = substr(line, 1, 1)
      last = substr(line, length(line), 1)
      if ((first == "\"" || first == sprintf("%c", 39)) && last == first && length(line) >= 2) {
        line = substr(line, 2, length(line) - 2)
      }
      print line; exit
    }
  ' "$CONFIG_PATH"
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

# Retention deletes inside backup.dir, so the directory must be an
# absolute path this script may prune (never a relative path decided
# by the caller's cwd, never "/"), and retention must be a whole
# number of days.
case "$BACKUP_DIR" in
  /*) ;;
  *)
    echo "backup.sh: backup.dir must be an absolute path in $CONFIG_PATH, got: $BACKUP_DIR" >&2
    exit 1
    ;;
esac
if [ "$BACKUP_DIR" = "/" ]; then
  echo "backup.sh: backup.dir must not be / in $CONFIG_PATH." >&2
  exit 1
fi
case "$RETENTION_DAYS" in
  '' | *[!0-9]*)
    echo "backup.sh: backup.retention_days must be a whole number in $CONFIG_PATH, got: $RETENTION_DAYS" >&2
    exit 1
    ;;
esac

STAMP=$(date -u +%Y%m%dT%H%M%SZ)
DUMP_FILE="$BACKUP_DIR/db-$STAMP.dump"
# pg_dump writes to a temporary name that health never counts as a
# backup (its probe reads the completion record, and before that
# matched db-<stamp>.dump exactly); the temp file is renamed to the
# final name only after a successful dump, so a failed or killed run
# cannot leave a partial dump looking fresh.
TEMP_DUMP_FILE="$BACKUP_DIR/.db-$STAMP.dump.tmp"
TEMP_MEDIA_LOG_FILE="$BACKUP_DIR/.media-$STAMP.log.tmp"
MEDIA_LOG_FILE="$BACKUP_DIR/media-backup.log"
COMPLETION_RECORD_FILE="$BACKUP_DIR/backup-complete.json"
STAMP_RECORD_FILE="$BACKUP_DIR/backup-$STAMP.json"
# The file account store (fix round): a database dump alone cannot
# restore sign-ins, so the accounts file rides along with the same
# stamp and is named in the completion record.
ACCOUNTS_SOURCE_FILE=${CUTROOM_ACCOUNTS_FILE:-${CUTROOM_STATE_DIR:-/srv/cutroom/state}/accounts.json}
ACCOUNTS_BACKUP_FILE="$BACKUP_DIR/accounts-$STAMP.json"
TEMP_ACCOUNTS_FILE="$BACKUP_DIR/.accounts-$STAMP.json.tmp"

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

# Percent-decodes one URI component (%XX to the byte it names). A
# literal plus stays a plus: libpq does not form-decode userinfo.
percent_decode() {
  local value=$1
  local decoded=
  local hex
  while [ -n "$value" ]; do
    case "$value" in
      %[0-9a-fA-F][0-9a-fA-F]*)
        hex=${value:1:2}
        decoded+=$(printf "\\x$hex")
        value=${value:3}
        ;;
      *)
        decoded+=${value:0:1}
        value=${value:1}
        ;;
    esac
  done
  printf '%s' "$decoded"
}

# Splits a libpq connection string into PGDATABASE/PGUSER/PGPASSWORD/
# PGHOST/PGPORT/PGSSLMODE shell variables. libpq treats PGDATABASE as
# a literal database name, so putting a whole URL there (the old
# behaviour) can never connect; the parts must travel separately.
# Supports the postgresql:// URI form (percent-decoded) and the
# keyword form (host=... dbname=... with simple unquoted values), and
# a bare database name. Prints nothing.
pg_libpq_env() {
  local conn=$1
  local rest authority userinfo hostport query key val token
  PGDATABASE=
  PGUSER=
  PGPASSWORD=
  PGHOST=
  PGPORT=
  PGSSLMODE=
  case "$conn" in
    *://*)
      rest=${conn#*://}
      query=
      case "$rest" in
        *\?*)
          query=${rest#*\?}
          rest=${rest%%\?*}
          ;;
      esac
      case "$query" in
        *sslmode=*)
          PGSSLMODE=${query#*sslmode=}
          PGSSLMODE=${PGSSLMODE%%&*}
          ;;
      esac
      authority=${rest%%/*}
      if [ "$rest" != "$authority" ]; then
        PGDATABASE=$(percent_decode "${rest#*/}")
      fi
      userinfo=
      hostport=$authority
      case "$authority" in
        *@*)
          userinfo=${authority%@*}
          hostport=${authority##*@}
          ;;
      esac
      if [ -n "$userinfo" ]; then
        PGUSER=$(percent_decode "${userinfo%%:*}")
        case "$userinfo" in
          *:*) PGPASSWORD=$(percent_decode "${userinfo#*:}") ;;
        esac
      fi
      case "$hostport" in
        \[*\]:*)
          PGHOST=${hostport#\[}
          PGHOST=${PGHOST%%\]*}
          PGPORT=${hostport##*\]:}
          ;;
        \[*\])
          PGHOST=${hostport#\[}
          PGHOST=${PGHOST%%\]*}
          ;;
        *:*)
          PGHOST=${hostport%%:*}
          PGPORT=${hostport##*:}
          ;;
        *)
          PGHOST=$hostport
          ;;
      esac
      ;;
    *=*)
      for token in $conn; do
        key=${token%%=*}
        val=${token#*=}
        val=${val#\'}
        val=${val%\'}
        val=${val#\"}
        val=${val%\"}
        case "$key" in
          dbname) PGDATABASE=$val ;;
          user) PGUSER=$val ;;
          password) PGPASSWORD=$val ;;
          host) PGHOST=$val ;;
          port) PGPORT=$val ;;
          sslmode) PGSSLMODE=$val ;;
        esac
      done
      ;;
    *)
      PGDATABASE=$conn
      ;;
  esac
}

# Escapes one value for the JSON completion record (paths are the
# only free text in it; stamps and hashes are already safe).
json_escape() {
  printf '%s' "$1" | sed 's/\\/\\\\/g; s/"/\\"/g'
}

# Removes this run's staged temp files. Published files and the
# previous completion record are never touched on failure.
cleanup_temps() {
  rm -f "$TEMP_DUMP_FILE" "$TEMP_MEDIA_LOG_FILE" "$TEMP_ACCOUNTS_FILE"
}

note_step "backup plan: mode $BACKUP_MODE, directory $BACKUP_DIR, retention $RETENTION_DAYS days"
step mkdir -p "$BACKUP_DIR"
step chmod 0700 "$BACKUP_DIR"

# The dump step. The printed command names the env var, never its
# value, so the plan is safe to paste into a ticket or a log.
case "$BACKUP_MODE" in
  pg_dump)
    if [ "$DRY_RUN" -eq 1 ]; then
      note_step "run pg_dump --format=custom --file=$TEMP_DUMP_FILE with the PG* connection parts parsed from \"\$$DATABASE_URL_ENV\" (value never printed, never argv)"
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
      # and pass the connection to pg_dump as separate PG* env parts.
      printf '+ pg_dump --format=custom --file=%s (database from %s environment, parsed into PG* parts)\n' "$TEMP_DUMP_FILE" "$DATABASE_URL_ENV"
      pg_libpq_env "$connection_string"
      pg_env_args=()
      [ -n "$PGDATABASE" ] && pg_env_args+=("PGDATABASE=$PGDATABASE")
      [ -n "$PGUSER" ] && pg_env_args+=("PGUSER=$PGUSER")
      [ -n "$PGPASSWORD" ] && pg_env_args+=("PGPASSWORD=$PGPASSWORD")
      [ -n "$PGHOST" ] && pg_env_args+=("PGHOST=$PGHOST")
      [ -n "$PGPORT" ] && pg_env_args+=("PGPORT=$PGPORT")
      [ -n "$PGSSLMODE" ] && pg_env_args+=("PGSSLMODE=$PGSSLMODE")
      unset connection_string
      if ! env "${pg_env_args[@]}" pg_dump --format=custom --file="$TEMP_DUMP_FILE"; then
        cleanup_temps
        echo "backup.sh: pg_dump failed; no backup was recorded." >&2
        exit 1
      fi
      step chmod 0600 "$TEMP_DUMP_FILE"
      note_step "staged database dump $TEMP_DUMP_FILE (published after the media inventory succeeds)"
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

# The media inventory is the restore checklist: every object under
# the media root with its size, so a restore can prove nothing was
# left behind. It is staged beside the dump and appended to the
# shared log only at publish time, keyed by this run's stamp.
if [ "$DRY_RUN" -eq 1 ]; then
  note_step "stage the media inventory of $MEDIA_ROOT in $TEMP_MEDIA_LOG_FILE, then append it to $MEDIA_LOG_FILE at publish time"
else
  printf '# %s media_root=%s\n' "$STAMP" "$MEDIA_ROOT" >"$TEMP_MEDIA_LOG_FILE"
  if [ -d "$MEDIA_ROOT" ]; then
    (cd "$MEDIA_ROOT" && find . -type f -printf '%P %s\n' | LC_ALL=C sort) >>"$TEMP_MEDIA_LOG_FILE"
    note_step "staged the media inventory of $MEDIA_ROOT in $TEMP_MEDIA_LOG_FILE"
  else
    printf '# media root missing: %s\n' "$MEDIA_ROOT" >>"$TEMP_MEDIA_LOG_FILE"
    cleanup_temps
    echo "backup.sh: media root not found: $MEDIA_ROOT (backup not recorded)" >&2
    exit 1
  fi
fi

# The accounts copy stages with the same stamp; a missing accounts
# file is recorded as none (the database-backed store needs no file).
if [ "$DRY_RUN" -eq 1 ]; then
  note_step "stage the accounts file $ACCOUNTS_SOURCE_FILE in $TEMP_ACCOUNTS_FILE when it exists (restore pairs it with stamp $STAMP)"
else
  if [ -f "$ACCOUNTS_SOURCE_FILE" ]; then
    if ! cp "$ACCOUNTS_SOURCE_FILE" "$TEMP_ACCOUNTS_FILE"; then
      cleanup_temps
      echo "backup.sh: could not copy the accounts file $ACCOUNTS_SOURCE_FILE; no backup was recorded." >&2
      exit 1
    fi
    chmod 0600 "$TEMP_ACCOUNTS_FILE"
    note_step "staged the accounts file copy $TEMP_ACCOUNTS_FILE"
  else
    note_step "no accounts file at $ACCOUNTS_SOURCE_FILE; the completion record names none"
  fi
fi

# Publish: every staged piece is in place, so rename them in and
# write the completion record last. The record is the commit marker
# health and restore trust; a crash before it leaves the previous
# record describing the previous completed backup.
DUMP_SHA256=null
DUMP_NAME_ESCAPED=null
ACCOUNTS_NAME_ESCAPED=null
if [ "$DRY_RUN" -eq 1 ]; then
  note_step "publish: rename the staged dump to $DUMP_FILE, append the staged inventory to $MEDIA_LOG_FILE, then write $STAMP_RECORD_FILE and $COMPLETION_RECORD_FILE"
else
  if [ "$BACKUP_MODE" = "pg_dump" ]; then
    step mv "$TEMP_DUMP_FILE" "$DUMP_FILE"
    DUMP_SHA256=$(sha256sum "$DUMP_FILE" | awk '{print $1}')
    DUMP_NAME_ESCAPED="\"$(json_escape "$(basename "$DUMP_FILE")")\""
    note_step "wrote database dump $DUMP_FILE (sha256 $DUMP_SHA256)"
  fi
  cat "$TEMP_MEDIA_LOG_FILE" >>"$MEDIA_LOG_FILE"
  rm -f "$TEMP_MEDIA_LOG_FILE"
  note_step "appended the media inventory of $MEDIA_ROOT to $MEDIA_LOG_FILE"
  if [ -f "$TEMP_ACCOUNTS_FILE" ]; then
    step mv "$TEMP_ACCOUNTS_FILE" "$ACCOUNTS_BACKUP_FILE"
    ACCOUNTS_NAME_ESCAPED="\"$(json_escape "$(basename "$ACCOUNTS_BACKUP_FILE")")\""
  fi
  FINISHED_AT=$(date -u +%Y-%m-%dT%H:%M:%SZ)
  RECORD_TMP_FILE="$BACKUP_DIR/.backup-$STAMP.json.tmp"
  {
    printf '{\n'
    printf '  "stamp": "%s",\n' "$STAMP"
    printf '  "finishedAt": "%s",\n' "$FINISHED_AT"
    printf '  "mode": "%s",\n' "$(json_escape "$BACKUP_MODE")"
    printf '  "dump": %s,\n' "$DUMP_NAME_ESCAPED"
    if [ "$DUMP_SHA256" = "null" ]; then
      printf '  "dumpSha256": null,\n'
    else
      printf '  "dumpSha256": "%s",\n' "$DUMP_SHA256"
    fi
    printf '  "mediaStamp": "%s",\n' "$STAMP"
    printf '  "mediaRoot": "%s",\n' "$(json_escape "$MEDIA_ROOT")"
    printf '  "accounts": %s\n' "$ACCOUNTS_NAME_ESCAPED"
    printf '}\n'
  } >"$RECORD_TMP_FILE"
  mv "$RECORD_TMP_FILE" "$STAMP_RECORD_FILE"
  cp "$STAMP_RECORD_FILE" "$RECORD_TMP_FILE"
  mv "$RECORD_TMP_FILE" "$COMPLETION_RECORD_FILE"
  note_step "wrote completed backup record $COMPLETION_RECORD_FILE (dump, media stamp $STAMP and accounts named together)"
fi

# Retention runs only after a completed record exists, only regular
# dump files (never symlinks or directories), and only inside the
# validated backup directory.
if [ "$DRY_RUN" -eq 1 ]; then
  note_step "prune regular db-*.dump files older than $RETENTION_DAYS days in $BACKUP_DIR (symlinks and directories are never removed)"
else
  find "$BACKUP_DIR" -maxdepth 1 -type f -name 'db-*.dump' -mtime "+$RETENTION_DAYS" -delete
fi
note_step "backup run finished (health reports the completed backup record in $BACKUP_DIR)"
