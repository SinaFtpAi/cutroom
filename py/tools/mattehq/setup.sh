#!/usr/bin/env bash
# Setup for mattehq (BiRefNet matting).
# Fetches: the Python packages (uv sync, CUDA 12.6 torch from download.pytorch.org) and the
# model ZhengPeng7/BiRefNet-matting from the Hugging Face Hub (weights plus its remote model code),
# into ~/.cache/sina-tools/mattehq/hf2, outside the repo.
# HF_HUB_DISABLE_XET=1: the Xet transfer stalled mid-file on this machine, so plain HTTP is used.
# Licence of the model: MIT, github.com/ZhengPeng7/BiRefNet
set -euo pipefail
cd "$(dirname "$0")"
export HF_HUB_DISABLE_XET=1
uv sync
uv run python -c "import os; from transformers import AutoModelForImageSegmentation as M; M.from_pretrained('ZhengPeng7/BiRefNet-matting', trust_remote_code=True, cache_dir=os.path.expanduser('~/.cache/sina-tools/mattehq/hf2')); print('model ready')"
