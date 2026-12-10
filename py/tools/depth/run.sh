#!/usr/bin/env bash
# Run Video Depth Anything (Small, vits) on one video. Writes <name>_src.mp4 and <name>_vis.mp4 to the output dir.
# Usage (on the GPU, under the shared lock):
#   flock ~/.cache/sina-tools/gpu.lock bash system/tools/depth/run.sh <input.mp4> <output_dir> [extra run.py flags]
# Extra flags go straight to the upstream run.py, e.g. --max_res 1920 --grayscale --save_npz.
# The upstream run.py has no checkpoint-dir flag: it reads ./checkpoints from its working directory,
# which setup.sh links to ~/.cache/sina-tools/depth/checkpoints. So this script runs from the clone.
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
VDA="${HOME}/.cache/sina-tools/depth/vda"
if [ "$#" -lt 2 ]; then
  echo "usage: run.sh <input.mp4> <output_dir> [extra run.py flags]" >&2
  exit 2
fi
IN="$(realpath "$1")"
OUT="$(realpath -m "$2")"
shift 2
mkdir -p "${OUT}"
cd "${VDA}"
PYTHONPATH="${VDA}" uv run --project "${HERE}" python run.py \
  --input_video "${IN}" \
  --output_dir "${OUT}" \
  --encoder vits \
  --input_size 518 \
  "$@"
