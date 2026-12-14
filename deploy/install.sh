#!/usr/bin/env bash
# Installs Cutroom on a Linux host as release folders plus systemd units
# (task P9.10, plan/architecture.md section 18) and prints every step.
#
# Safety contract, pinned by packages/server/test/ops-deploy.test.ts:
# - --dry-run prints every step and changes nothing on the host.
# - The database migration runs only when the operator passes --migrate,
#   which an operator does only when the instance owner asks (C16).
# - Secrets are read by env var name only; this script never prints one.
# A real run needs root for the user, directories and unit files, and it
# never overwrites an existing /etc/cutroom/factory.yaml or env file.
set -euo pipefail

usage() {
  cat <<'EOF'
Usage: deploy/install.sh [--dry-run] [--migrate] [--config <file>] [--prefix <dir>] [--help]

Installs one Cutroom release and its systemd units.

  --dry-run          Print every step and change nothing.
  --migrate          Also run cutroom db migrate (only when the
                     instance owner asks; see docs/runbook-server.md).
  --config <file>    Factory config path (default /etc/cutroom/factory.yaml).
  --prefix <dir>     Install prefix (default /srv/cutroom).
  --help             Show this text.
EOF
}

DRY_RUN=0
MIGRATE=0
CONFIG_PATH=/etc/cutroom/factory.yaml
PREFIX=/srv/cutroom

while [ "$#" -gt 0 ]; do
  case "$1" in
    --dry-run) DRY_RUN=1 ;;
    --migrate) MIGRATE=1 ;;
    --config)
      [ "$#" -ge 2 ] || { echo "install.sh: --config needs a value." >&2; exit 2; }
      CONFIG_PATH=$2
      shift
      ;;
    --prefix)
      [ "$#" -ge 2 ] || { echo "install.sh: --prefix needs a value." >&2; exit 2; }
      PREFIX=$2
      shift
      ;;
    --help | -h)
      usage
      exit 0
      ;;
    *)
      echo "install.sh: unknown argument: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
  shift
done

# A relative --config would make /etc derivation depend on the caller's
# directory; pin it absolute so every printed path is the real path.
case "$CONFIG_PATH" in
  /*) ;;
  *) CONFIG_PATH="$PWD/$CONFIG_PATH" ;;
esac

SCRIPT_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
SOURCE_DIR=$(cd "$SCRIPT_DIR/.." && pwd)
ETC_CUTROOM_DIR=$(dirname "$CONFIG_PATH")
SYSTEMD_DIR=${CUTROOM_SYSTEMD_DIR:-/etc/systemd/system}

# Reads one key two levels below a top-level section (slice.day.cpu).
# The host is not promised a YAML parser, and the shipped example config
# documents this block form, so a small awk reader beats a dependency.
slice_value() {
  local wanted_subsection=$1
  local wanted_key=$2
  awk -v subsection="$wanted_subsection" -v key="$wanted_key" '
    /^[^ ]/ { in_section = ($0 ~ "^slice:"); in_sub = ""; next }
    in_section && /^  [A-Za-z_]/ {
      sub_name = $1; sub(":", "", sub_name); in_sub = sub_name; next
    }
    in_section && in_sub == subsection && $1 == key ":" {
      value = $2; gsub(/"/, "", value); print value; exit
    }
  ' "$READ_CONFIG" | tr -d "\"'"
}

# Prints one step, then runs it unless this is a dry run. Dry runs are the
# reviewed contract: an operator reads the whole plan before anything on
# the host changes, so the printed line and the run must never diverge.
step() {
  if [ "$DRY_RUN" -eq 1 ]; then
    printf '[dry-run] %s\n' "$*"
  else
    printf '+ %s\n' "$*"
    "$@"
  fi
}

# Prints a step that a real run decides conditionally (user exists, files
# exist); the condition is part of the printed plan either way.
note_step() {
  if [ "$DRY_RUN" -eq 1 ]; then
    printf '[dry-run] %s\n' "$*"
  else
    printf '+ %s\n' "$*"
  fi
}

require_config_value() {
  # A missing slice size must fail the install loudly (C4), never render
  # a slice with an empty quota that systemd would reject later.
  if [ -z "$2" ]; then
    echo "install.sh: $1 is missing in $CONFIG_PATH; copy deploy/factory.example.yaml and fill it in." >&2
    exit 1
  fi
}

require_positive_number() {
  # Non-numeric or non-positive sizes must fail here (C4): awk would
  # silently render `abc` as a 0% quota systemd accepts but no job wants.
  if ! awk -v value="$2" 'BEGIN { exit !(value ~ /^[0-9]+(\.[0-9]+)?$/ && value > 0) }'; then
    echo "install.sh: $1 must be a positive number in $CONFIG_PATH, got: $2" >&2
    exit 1
  fi
}

require_time_of_day() {
  # Night windows drive systemd timers, so only HH:MM in 24-hour form
  # may pass; anything else renders a timer that never fires correctly.
  case "$2" in
    [0-1][0-9]:[0-5][0-9]|2[0-3]:[0-5][0-9]) ;;
    *)
      echo "install.sh: $1 must be a HH:MM time in $CONFIG_PATH, got: $2" >&2
      exit 1
      ;;
  esac
}

RELEASE_ID=${CUTROOM_RELEASE:-$(git -C "$SOURCE_DIR" rev-parse --short HEAD 2>/dev/null || echo dev)}
RELEASE_DIR="$PREFIX/app/$RELEASE_ID"
CURRENT_LINK="$PREFIX/app/current"
CUTROOM_BIN="$CURRENT_LINK/packages/cli/bin/cutroom"

printf 'Cutroom install plan (release %s, prefix %s, config %s)\n' "$RELEASE_ID" "$PREFIX" "$CONFIG_PATH"

# 1. The cutroom system user every unit runs as.
if [ "$DRY_RUN" -eq 1 ]; then
  note_step "create system user cutroom if missing: useradd --system --user-group --home-dir $PREFIX --no-create-home cutroom"
elif ! id cutroom >/dev/null 2>&1; then
  step useradd --system --user-group --home-dir "$PREFIX" --no-create-home cutroom
else
  note_step "system user cutroom already exists; keeping it"
fi

# 2. The section 18 layout: app releases, export, media, cache,
# backups and state. Ownership splits by trust (fix round): the
# service account must never own code that services execute, so the
# app directory, every release folder and the `current` symlink stay
# root-owned, while the data directories the services write stay
# cutroom-owned. Backups and state hold secrets and dumps, so they
# are additionally mode 0700.
step mkdir -p "$PREFIX/app" "$PREFIX/export" "$PREFIX/media" "$PREFIX/cache" "$PREFIX/backups" "$PREFIX/state" "$ETC_CUTROOM_DIR"
step chown cutroom:cutroom "$PREFIX/export" "$PREFIX/media" "$PREFIX/cache" "$PREFIX/backups" "$PREFIX/state"
step chmod 0700 "$PREFIX/backups" "$PREFIX/state"

# 3. Config and the secrets file exist after the install; neither is ever
# overwritten, because both carry operator-owned instance state.
if [ -f "$CONFIG_PATH" ]; then
  note_step "keep existing factory config $CONFIG_PATH"
else
  step cp "$SOURCE_DIR/deploy/factory.example.yaml" "$CONFIG_PATH"
fi
ENV_FILE="$ETC_CUTROOM_DIR/env"
if [ -f "$ENV_FILE" ]; then
  note_step "keep existing secrets file $ENV_FILE (values by env var name only, never printed)"
else
  if [ "$DRY_RUN" -eq 1 ]; then
    note_step "create empty secrets file $ENV_FILE with mode 0600; the operator adds values such as CUTROOM_DATABASE_URL by hand"
  else
    step install -m 0600 /dev/null "$ENV_FILE"
  fi
fi
# The migrator credential never shares the service env file (fix
# round): every unprivileged service loads $ENV_FILE, so a DDL
# credential there would be handed to all of them. It lives in its
# own root-only file, read only by an owner-requested migration run
# and by root during a restore.
MIGRATOR_ENV_FILE="$ETC_CUTROOM_DIR/migrator.env"
if [ -f "$MIGRATOR_ENV_FILE" ]; then
  note_step "keep existing migrator file $MIGRATOR_ENV_FILE (root-only, values by env var name only, never printed)"
else
  if [ "$DRY_RUN" -eq 1 ]; then
    note_step "create empty migrator file $MIGRATOR_ENV_FILE with mode 0600 root-only; the operator adds CUTROOM_MIGRATOR_URL by hand; the service env file never carries it"
  else
    step install -m 0600 /dev/null "$MIGRATOR_ENV_FILE"
  fi
fi

# The slice sizes drive every later rendering step, so read them now and
# fail before printing an install plan built on empty quotas. A dry run
# against a host with no config yet reads the example it would install.
READ_CONFIG="$CONFIG_PATH"
if [ ! -f "$READ_CONFIG" ]; then
  READ_CONFIG="$SOURCE_DIR/deploy/factory.example.yaml"
fi
require_config_value "slice.day.cpu" "$(slice_value day cpu)"
require_config_value "slice.day.memory_gb" "$(slice_value day memory_gb)"
DAY_CPU=$(slice_value day cpu)
DAY_MEMORY_GB=$(slice_value day memory_gb)
require_positive_number "slice.day.cpu" "$DAY_CPU"
require_positive_number "slice.day.memory_gb" "$DAY_MEMORY_GB"
NIGHT_CPU=$(slice_value night cpu)
NIGHT_MEMORY_GB=$(slice_value night memory_gb)
NIGHT_FROM=$(slice_value night from)
NIGHT_TO=$(slice_value night to)
# The night block is all-or-none: a size without its window (or a
# window without its size) used to print a plan whose timers applied
# nothing, so any partial block now fails the install loudly (C4).
NIGHT_PARTS=0
[ -n "$NIGHT_CPU" ] && NIGHT_PARTS=$((NIGHT_PARTS + 1))
[ -n "$NIGHT_MEMORY_GB" ] && NIGHT_PARTS=$((NIGHT_PARTS + 1))
[ -n "$NIGHT_FROM" ] && NIGHT_PARTS=$((NIGHT_PARTS + 1))
[ -n "$NIGHT_TO" ] && NIGHT_PARTS=$((NIGHT_PARTS + 1))
if [ "$NIGHT_PARTS" -ne 0 ] && [ "$NIGHT_PARTS" -ne 4 ]; then
  echo "install.sh: slice.night is incomplete in $CONFIG_PATH (cpu, memory_gb, from and to must be set together, or night must be null)." >&2
  exit 1
fi
if [ "$NIGHT_PARTS" -eq 4 ]; then
  require_positive_number "slice.night.cpu" "$NIGHT_CPU"
  require_positive_number "slice.night.memory_gb" "$NIGHT_MEMORY_GB"
  require_time_of_day "slice.night.from" "$NIGHT_FROM"
  require_time_of_day "slice.night.to" "$NIGHT_TO"
fi
DAY_CPU_QUOTA=$(awk -v cpu="$DAY_CPU" 'BEGIN { printf "%g%%", cpu * 100 }')
DAY_MEMORY_MAX="${DAY_MEMORY_GB}G"

# 4. One release folder per version; `current` is the only pointer the
# units use, so rollback is repointing that one symlink (runbook).
step mkdir -p "$RELEASE_DIR"
if [ "$DRY_RUN" -eq 1 ]; then
  note_step "copy source tree $SOURCE_DIR into release folder $RELEASE_DIR"
  note_step "(cd $RELEASE_DIR && pnpm install --frozen-lockfile)"
  note_step "chown -R root:root $RELEASE_DIR (release code stays root-owned; the service account can execute it but never alter it)"
else
  step cp -a "$SOURCE_DIR/." "$RELEASE_DIR/"
  step rm -rf "$RELEASE_DIR/.git"
  (cd "$RELEASE_DIR" && step pnpm install --frozen-lockfile)
  step chown -R root:root "$RELEASE_DIR"
fi
if [ "$DRY_RUN" -eq 1 ]; then
  note_step "point $CURRENT_LINK at release $RELEASE_ID (temporary symlink then atomic rename)"
else
  step ln -s "$RELEASE_DIR" "$CURRENT_LINK.tmp.$$"
  step mv -Tf "$CURRENT_LINK.tmp.$$" "$CURRENT_LINK"
fi

# 5. The resource slice, sized from factory.yaml, plus the values the
# night and day services apply later (cutroom-night.sh reads slice.env).
SLICE_FILE="$SYSTEMD_DIR/cutroom.slice"
SLICE_ENV_FILE="$ETC_CUTROOM_DIR/slice.env"
note_step "write $SLICE_FILE with CPUQuota=$DAY_CPU_QUOTA MemoryMax=$DAY_MEMORY_MAX (from slice.day in $CONFIG_PATH)"
if [ "$DRY_RUN" -eq 0 ]; then
  {
    printf '[Unit]\nDescription=Cutroom factory resource slice\nBefore=slices.target\n\n'
    printf '[Slice]\nCPUQuota=%s\nMemoryMax=%s\nMemorySwapMax=0\n' "$DAY_CPU_QUOTA" "$DAY_MEMORY_MAX"
  } >"$SLICE_FILE"
fi
note_step "write $SLICE_ENV_FILE with CUTROOM_SLICE_DAY_CPU_QUOTA=$DAY_CPU_QUOTA CUTROOM_SLICE_DAY_MEMORY_MAX=$DAY_MEMORY_MAX"
if [ -n "$NIGHT_CPU" ] && [ -n "$NIGHT_MEMORY_GB" ]; then
  NIGHT_CPU_QUOTA=$(awk -v cpu="$NIGHT_CPU" 'BEGIN { printf "%g%%", cpu * 100 }')
  NIGHT_MEMORY_MAX="${NIGHT_MEMORY_GB}G"
  note_step "night slice size from slice.night: CPUQuota=$NIGHT_CPU_QUOTA MemoryMax=$NIGHT_MEMORY_MAX (applied by cutroom-night.timer)"
  note_step "add CUTROOM_SLICE_NIGHT_CPU_QUOTA=$NIGHT_CPU_QUOTA CUTROOM_SLICE_NIGHT_MEMORY_MAX=$NIGHT_MEMORY_MAX to $SLICE_ENV_FILE"
else
  NIGHT_CPU_QUOTA=""
  NIGHT_MEMORY_MAX=""
  note_step "no night size configured: the slice keeps its day size all day"
fi
if [ "$DRY_RUN" -eq 0 ]; then
  {
    printf 'CUTROOM_SLICE_DAY_CPU_QUOTA=%s\n' "$DAY_CPU_QUOTA"
    printf 'CUTROOM_SLICE_DAY_MEMORY_MAX=%s\n' "$DAY_MEMORY_MAX"
    if [ -n "$NIGHT_CPU_QUOTA" ]; then
      printf 'CUTROOM_SLICE_NIGHT_CPU_QUOTA=%s\n' "$NIGHT_CPU_QUOTA"
      printf 'CUTROOM_SLICE_NIGHT_MEMORY_MAX=%s\n' "$NIGHT_MEMORY_MAX"
    fi
  } >"$SLICE_ENV_FILE"
fi

# 6. Units. The backup timer runs every night; the night and day
# timers exist only with a night size, rendered from its window. The
# export and agents units are deliberately not installed yet: their
# CLI commands land with P9.13 (export) and P12 (agents), and a unit
# pointing at a missing command fails at launch. Their unit files
# return with those tasks.
#
# The slice-size helper is a privileged (root-run) script, so the
# installer places a root-owned copy in /etc/cutroom and the day and
# night units execute that copy, never a path through `current`
# (fix round: root must never execute service-account-writable code).
step cp "$SOURCE_DIR/deploy/systemd/cutroom-night.sh" "$ETC_CUTROOM_DIR/cutroom-night.sh"
step chmod 0755 "$ETC_CUTROOM_DIR/cutroom-night.sh"
for unit_name in \
  cutroom-serve.service \
  cutroom-worker@.service \
  cutroom-backup.service \
  cutroom-backup.timer \
  cutroom-night.service \
  cutroom-day.service; do
  step cp "$SOURCE_DIR/deploy/systemd/$unit_name" "$SYSTEMD_DIR/$unit_name"
done
if [ -n "$NIGHT_FROM" ] && [ -n "$NIGHT_TO" ]; then
  note_step "write $SYSTEMD_DIR/cutroom-night.timer with OnCalendar=*-*-* ${NIGHT_FROM}:00 (from slice.night.from)"
  note_step "write $SYSTEMD_DIR/cutroom-day.timer with OnCalendar=*-*-* ${NIGHT_TO}:00 (from slice.night.to)"
  if [ "$DRY_RUN" -eq 0 ]; then
    {
      printf '[Unit]\nDescription=Apply the Cutroom night slice size\n\n'
      printf '[Timer]\nOnCalendar=*-*-* %s:00\nPersistent=true\nUnit=cutroom-night.service\n\n' "$NIGHT_FROM"
      printf '[Install]\nWantedBy=timers.target\n'
    } >"$SYSTEMD_DIR/cutroom-night.timer"
    {
      printf '[Unit]\nDescription=Restore the Cutroom day slice size\n\n'
      printf '[Timer]\nOnCalendar=*-*-* %s:00\nPersistent=true\nUnit=cutroom-day.service\n\n' "$NIGHT_TO"
      printf '[Install]\nWantedBy=timers.target\n'
    } >"$SYSTEMD_DIR/cutroom-day.timer"
  fi
else
  note_step "no night window configured: cutroom-night.timer and cutroom-day.timer stay disabled"
fi

# 7. Migration is the one step with a live-database side effect, so it
# runs only behind the explicit flag the instance owner approved (C16).
if [ "$MIGRATE" -eq 1 ]; then
  if [ "$DRY_RUN" -eq 1 ]; then
    note_step "run migration: $CUTROOM_BIN db migrate --config $CONFIG_PATH"
  else
    printf '+ %s db migrate --config %s\n' "$CUTROOM_BIN" "$CONFIG_PATH"
    set -a
    # shellcheck disable=SC1090 # root-owned migrator file at 0600; the service env file never carries this credential
    [ -f "$MIGRATOR_ENV_FILE" ] && . "$MIGRATOR_ENV_FILE"
    set +a
    "$CUTROOM_BIN" db migrate --config "$CONFIG_PATH"
  fi
else
  note_step "skip database migration (pass --migrate only when the instance owner asks)"
fi

# 8. Hand the host the new units and enable them. Timers are started
# right away with enable --now (fix round): `enable` alone only marks
# them for boot, so a documented first start that never starts the
# timers would silently skip every nightly job until a reboot.
# Starting the long-running services stays the operator's next
# command after reading the health section (runbook).
step systemctl daemon-reload
if [ -n "$NIGHT_FROM" ] && [ -n "$NIGHT_TO" ]; then
  step systemctl enable --now cutroom-night.timer cutroom-day.timer cutroom-backup.timer
else
  step systemctl enable --now cutroom-backup.timer
fi
step systemctl enable cutroom-serve.service cutroom-worker@heavy.service cutroom-worker@render.service cutroom-worker@light.service
note_step "next: systemctl start cutroom.slice cutroom-serve.service, then check GET /api/health (docs/runbook-server.md); the timers above are already started"

printf 'install plan complete%s\n' "$([ "$DRY_RUN" -eq 1 ] && echo ' (dry run: nothing was changed)')"
