#!/usr/bin/env bash
# Setup for mattehq (BiRefNet matting, task P2.10).
# Fetches: the Python packages (the `ml` extra of the mattehq workspace
# member, CUDA 12.6 torch from download.pytorch.org) and the model
# ZhengPeng7/BiRefNet-matting (weights plus its remote model code, pinned
# revision, SHA-256 checked) into ~/.cache/cutroom/models/mattehq, outside
# the repo. The bridge handler downloads on first use too; this script
# only warms the cache ahead of a run.
# Licence of the model: MIT, github.com/ZhengPeng7/BiRefNet
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="${HERE}/../../.."
export UV_CACHE_DIR="${UV_CACHE_DIR:-/home/sina/.cache/cutroom/uv-cache}"
uv sync --project "${ROOT}/py" --package mattehq --extra ml
uv run --project "${ROOT}/py" --package mattehq --extra ml python -c "
from mattehq.mattehq import DEFAULT_MODELS_DIR, ensure_lite_model_weights, ensure_model_weights
ensure_model_weights(DEFAULT_MODELS_DIR)
ensure_lite_model_weights(DEFAULT_MODELS_DIR)
print('mattehq models ready')
"
