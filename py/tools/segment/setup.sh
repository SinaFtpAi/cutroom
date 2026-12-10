#!/usr/bin/env bash
# Set up the segment tool (Meta SAM 2.1 video tracking, Apache-2.0, github.com/facebookresearch/sam2)
# on this machine. Click one point on an object, get a mask video that follows it through the clip.
# Everything it fetches lives in ~/.cache/sina-tools/segment (a rebuildable cache):
#   sam2/          the facebookresearch/sam2 clone, checked out at the pinned commit below
#   checkpoints/   the SAM 2.1 hiera-large weights (about 0.9 GB)
# Run from this folder: bash setup.sh
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
CACHE="${HOME}/.cache/sina-tools/segment"
SAM2_REPO="https://github.com/facebookresearch/sam2"
SAM2_COMMIT="2b90b9f5ceec907a1c18123530e92e794ad901a4"   # default branch HEAD when pinned, 2024-12-15
CKPT_URL="https://dl.fbaipublicfiles.com/segment_anything_2/092824/sam2.1_hiera_large.pt"

mkdir -p "${CACHE}/checkpoints"

# 1. The SAM 2 clone at the pinned commit.
if [ ! -d "${CACHE}/sam2/.git" ]; then
  git clone -q "${SAM2_REPO}" "${CACHE}/sam2"
fi
git -C "${CACHE}/sam2" fetch -q origin
git -C "${CACHE}/sam2" checkout -q "${SAM2_COMMIT}"

# 2. Python env (torch cu126, as in the matte tool), then SAM 2 installed editable from the clone.
#    SAM2_BUILD_CUDA=0 skips SAM 2's optional C extension; the predictor works without it.
cd "${HERE}"
uv sync
SAM2_BUILD_CUDA=0 uv pip install --no-build-isolation -e "${CACHE}/sam2"

# 3. The SAM 2.1 hiera-large checkpoint, fetched once.
if [ ! -f "${CACHE}/checkpoints/sam2.1_hiera_large.pt" ]; then
  curl -fL --retry 3 -C - -o "${CACHE}/checkpoints/sam2.1_hiera_large.pt.part" "${CKPT_URL}"
  mv "${CACHE}/checkpoints/sam2.1_hiera_large.pt.part" "${CACHE}/checkpoints/sam2.1_hiera_large.pt"
fi
echo "segment: ready in ${CACHE}"
