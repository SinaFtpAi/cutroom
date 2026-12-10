#!/usr/bin/env bash
# Set up the depth tool (Video Depth Anything, SMALL model only) for Cutroom (task P2.10).
# What: monocular video depth for 2.5D parallax (a depth video next to the source video).
# Where: everything it fetches lives in ~/.cache/cutroom/models/depth (a rebuildable cache):
#   vda/          github.com/DepthAnything/Video-Depth-Anything, checked out at the pinned commit below
#   checkpoints/  video_depth_anything_vits.pth (Video-Depth-Anything-Small, about 116 MB)
# Licence: Apache-2.0 for the Small model (checked on the Hugging Face API before download).
#   The Base and Large models are non-commercial and are NOT fetched by this script.
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="${HERE}/../../.."
CACHE="${HOME}/.cache/cutroom/models/depth"
VDA="${CACHE}/vda"
CKPT="${CACHE}/checkpoints"
VDA_REPO="https://github.com/DepthAnything/Video-Depth-Anything"
VDA_COMMIT="4f5ae23172ba60fd7bc11ef671cca678842c7072"   # upstream HEAD on 2026-11-22 (the Studio tool's pin)
HF_MODEL="depth-anything/Video-Depth-Anything-Small"
HF_FILE="video_depth_anything_vits.pth"
HF_URL="https://huggingface.co/${HF_MODEL}/resolve/main/${HF_FILE}"
CKPT_SHA256="13379300b739e659f076a59d52e9801bd8d38c541a7e71f73bbca4dcfb013609"

mkdir -p "${CACHE}" "${CKPT}"

# 1. The upstream clone at the pinned commit.
if [ ! -d "${VDA}/.git" ]; then
  git clone -q "${VDA_REPO}" "${VDA}"
fi
git -C "${VDA}" fetch -q origin
git -C "${VDA}" checkout -q "${VDA_COMMIT}"
# run.py loads ./checkpoints relative to the working directory, so the clone gets a link to the cache.
ln -sfn "${CKPT}" "${VDA}/checkpoints"

# 2. Licence check on the model card, then the Small checkpoint with its pinned SHA-256.
API="$(curl -fsSL "https://huggingface.co/api/models/${HF_MODEL}?blobs=true")"
LICENCE="$(printf '%s' "${API}" | python3 -c 'import json,sys; print(json.load(sys.stdin)["cardData"]["license"])')"
if [ "${LICENCE}" != "apache-2.0" ]; then
  echo "depth: licence of ${HF_MODEL} is '${LICENCE}', not apache-2.0. Stopping." >&2
  exit 1
fi
DEST="${CKPT}/${HF_FILE}"
if [ ! -f "${DEST}" ]; then
  curl -fL --retry 3 -o "${DEST}.part" "${HF_URL}"
  mv "${DEST}.part" "${DEST}"
fi
GOT="$(sha256sum "${DEST}" | cut -d' ' -f1)"
if [ "${GOT}" != "${CKPT_SHA256}" ]; then
  echo "depth: SHA-256 mismatch for ${HF_FILE} (got ${GOT}, want ${CKPT_SHA256})." >&2
  exit 1
fi

# 3. Python env (the ml extra: CUDA 12.6 torch, as in the mattehq tool).
export UV_CACHE_DIR="${UV_CACHE_DIR:-/home/sina/.cache/cutroom/uv-cache}"
cd "${HERE}"
uv sync --project "${ROOT}/py" --package depth --extra ml
echo "depth: ready in ${CACHE} (vda at ${VDA_COMMIT:0:12}, licence ${LICENCE})"
