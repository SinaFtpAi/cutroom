#!/usr/bin/env bash
# Set up the segment tool (Meta SAM 2.1 video tracking, Apache-2.0,
# github.com/facebookresearch/sam2) for Cutwright (task P2.10).
# Click one point on an object, get a mask video that follows it through
# the clip. Everything it fetches lives in ~/.cache/cutwright/models/segment
# (a rebuildable cache, never in the repo):
#   sam2/          the facebookresearch/sam2 clone, checked out at the pinned commit below
#   checkpoints/   the SAM 2.1 hiera-large weights (about 0.9 GB, SHA-256 checked)
# The bridge handler adds the clone to sys.path at run time, so no
# editable pip install of SAM 2 is needed. Run: bash py/tools/segment/setup.sh
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="${HERE}/../../.."
CACHE="${HOME}/.cache/cutwright/models/segment"
SAM2_REPO="https://github.com/facebookresearch/sam2"
SAM2_COMMIT="2b90b9f5ceec907a1c18123530e92e794ad901a4"   # the Studio tool's pinned commit
CKPT_URL="https://dl.fbaipublicfiles.com/segment_anything_2/092824/sam2.1_hiera_large.pt"
CKPT_SHA256="2647878d5dfa5098f2f8649825738a9345572bae2d4350a2468587ece47dd318"
TINY_URL="https://dl.fbaipublicfiles.com/segment_anything_2/092824/sam2.1_hiera_tiny.pt"
# Verified by downloading the official file and hashing it (task P8.10).
TINY_SHA256="7402e0d864fa82708a20fbd15bc84245c2f26dff0eb43a4b5b93452deb34be69"

mkdir -p "${CACHE}/checkpoints"

# 1. The SAM 2 clone at the pinned commit.
if [ ! -d "${CACHE}/sam2/.git" ]; then
  git clone -q "${SAM2_REPO}" "${CACHE}/sam2"
fi
git -C "${CACHE}/sam2" fetch -q origin
git -C "${CACHE}/sam2" checkout -q "${SAM2_COMMIT}"

# 2. Python env (the ml extra: CUDA 12.6 torch, as in the mattehq tool).
export UV_CACHE_DIR="${UV_CACHE_DIR:-$HOME/.cache/cutwright/uv-cache}"
uv sync --project "${ROOT}/py" --package segment --extra ml

# 3. The SAM 2.1 hiera-large checkpoint, fetched once and hash-checked.
DEST="${CACHE}/checkpoints/sam2.1_hiera_large.pt"
if [ ! -f "${DEST}" ]; then
  curl -fL --retry 3 -C - -o "${DEST}.part" "${CKPT_URL}"
  mv "${DEST}.part" "${DEST}"
fi
GOT="$(sha256sum "${DEST}" | cut -d' ' -f1)"
if [ "${GOT}" != "${CKPT_SHA256}" ]; then
  echo "segment: SHA-256 mismatch for sam2.1_hiera_large.pt (got ${GOT}, want ${CKPT_SHA256})." >&2
  exit 1
fi

# 4. The SAM 2.1 hiera-tiny checkpoint (the CPU engine sam21-tiny, task P8.10).
TINY_DEST="${CACHE}/checkpoints/sam2.1_hiera_tiny.pt"
if [ ! -f "${TINY_DEST}" ]; then
  curl -fL --retry 3 -C - -o "${TINY_DEST}.part" "${TINY_URL}"
  mv "${TINY_DEST}.part" "${TINY_DEST}"
fi
GOT="$(sha256sum "${TINY_DEST}" | cut -d' ' -f1)"
if [ "${GOT}" != "${TINY_SHA256}" ]; then
  echo "segment: SHA-256 mismatch for sam2.1_hiera_tiny.pt (got ${GOT}, want ${TINY_SHA256})." >&2
  exit 1
fi
echo "segment: ready in ${CACHE}"
