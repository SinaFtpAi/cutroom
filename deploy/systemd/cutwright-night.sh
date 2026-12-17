#!/usr/bin/env bash
# Applies one cutwright.slice size (task P9.10): `night` grows the slice for
# the night window, `day` restores the factory.yaml day size. The timers
# fire this script; deploy/install.sh renders the sizes into slice.env,
# so this helper never parses YAML and never guesses a number.
#
# CUTWRIGHT_SLICE_DRY_RUN=1 prints the systemctl command instead of running
# it, which is how the dry-run tests pin both sizes without systemd.
set -euo pipefail

MODE=${1:-}
case "$MODE" in
  day | night) ;;
  *)
    echo "usage: cutwright-night.sh day|night" >&2
    exit 2
    ;;
esac

SLICE_ENV_FILE=${CUTWRIGHT_SLICE_ENV:-/etc/cutwright/slice.env}
if [ -f "$SLICE_ENV_FILE" ]; then
  set -a
  # shellcheck disable=SC1090 # root-installed by deploy/install.sh
  . "$SLICE_ENV_FILE"
  set +a
fi

if [ "$MODE" = "night" ]; then
  CPU_QUOTA=${CUTWRIGHT_SLICE_NIGHT_CPU_QUOTA:-}
  MEMORY_MAX=${CUTWRIGHT_SLICE_NIGHT_MEMORY_MAX:-}
  if [ -z "$CPU_QUOTA" ] || [ -z "$MEMORY_MAX" ]; then
    echo "no night size configured; keeping the day size"
    exit 0
  fi
else
  CPU_QUOTA=${CUTWRIGHT_SLICE_DAY_CPU_QUOTA:-}
  MEMORY_MAX=${CUTWRIGHT_SLICE_DAY_MEMORY_MAX:-}
  if [ -z "$CPU_QUOTA" ] || [ -z "$MEMORY_MAX" ]; then
    echo "no day size configured in $SLICE_ENV_FILE; run deploy/install.sh" >&2
    exit 1
  fi
fi

if [ "${CUTWRIGHT_SLICE_DRY_RUN:-0}" = "1" ]; then
  echo "[dry-run] systemctl set-property cutwright.slice CPUQuota=$CPU_QUOTA MemoryMax=$MEMORY_MAX"
else
  exec systemctl set-property cutwright.slice "CPUQuota=$CPU_QUOTA" "MemoryMax=$MEMORY_MAX"
fi
