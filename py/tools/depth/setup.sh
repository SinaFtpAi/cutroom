#!/usr/bin/env bash
# Set up the depth tool (Video Depth Anything, SMALL model only) for Cutwright (task P2.10).
# What: monocular video depth for 2.5D parallax (a depth video next to the source video).
# Where: everything it fetches lives in ~/.cache/cutwright/models/depth (a rebuildable cache):
#   vda/          github.com/DepthAnything/Video-Depth-Anything, checked out at the pinned commit below
#   checkpoints/  video_depth_anything_vits.pth (Video-Depth-Anything-Small, about 116 MB)
# Licence: Apache-2.0 for the Small model (checked on the Hugging Face API before download).
#   The Base and Large models are non-commercial and are NOT fetched by this script.
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="${HERE}/../../.."
CACHE="${HOME}/.cache/cutwright/models/depth"
VDA="${CACHE}/vda"
CKPT="${CACHE}/checkpoints"
VDA_REPO="https://github.com/DepthAnything/Video-Depth-Anything"
VDA_COMMIT="4f5ae23172ba60fd7bc11ef671cca678842c7072"   # upstream HEAD on 2026-11-22 (the Studio tool's pin)
HF_MODEL="depth-anything/Video-Depth-Anything-Small"
HF_FILE="video_depth_anything_vits.pth"
HF_URL="https://huggingface.co/${HF_MODEL}/resolve/main/${HF_FILE}"
CKPT_SHA256="13379300b739e659f076a59d52e9801bd8d38c541a7e71f73bbca4dcfb013609"
# Depth Anything V2 Small stills engine (task P8.10): official Apache-2.0
# checkpoint (licence re-verified on the HF API 2026-12-14), exported to
# ONNX by this tool's export_onnx module from the pinned clone below.
DAV2_REPO="https://github.com/DepthAnything/Depth-Anything-V2"
DAV2_COMMIT="a561b849ebae10a6f5ef49e26c83cbbcd36c71bf"
DAV2_MODEL="depth-anything/Depth-Anything-V2-Small"
DAV2_FILE="depth_anything_v2_vits.pth"
# SHA-256 published on the official checkpoint's Hugging Face file page.
DAV2_CKPT_SHA256="715fade13be8f229f8a70cc02066f656f2423a59effd0579197bbf57860e1378"
DAV2_ONNX="${CKPT}/depth_anything_v2_small.onnx"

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

# 3. Python env (the ml extra uses the pinned CPU torch index).
export UV_CACHE_DIR="${UV_CACHE_DIR:-$HOME/.cache/cutwright/uv-cache}"
cd "${HERE}"
uv sync --project "${ROOT}/py" --package depth --extra ml

# 4. dav2-small-onnx stills model: pinned clone, Apache-2.0 checkpoint, ONNX export.
# Serialize changes to the cached clone, checkpoint and export for this model.
exec {DAV2_LOCK}>"${CACHE}/dav2-setup.lock"
flock "${DAV2_LOCK}"
DAV2="${CACHE}/dav2"
if [ ! -d "${DAV2}/.git" ]; then
  git clone -q "${DAV2_REPO}" "${DAV2}"
fi
git -C "${DAV2}" fetch -q origin
git -C "${DAV2}" checkout -q "${DAV2_COMMIT}"
API="$(curl -fsSL "https://huggingface.co/api/models/${DAV2_MODEL}?blobs=true")"
DAV2_LICENCE="$(printf '%s' "${API}" | python3 -c 'import json,sys; print(json.load(sys.stdin)["cardData"]["license"])')"
if [ "${DAV2_LICENCE}" != "apache-2.0" ]; then
  echo "depth: licence of ${DAV2_MODEL} is '${DAV2_LICENCE}', not apache-2.0. Stopping." >&2
  exit 1
fi
DAV2_CKPT="${CKPT}/${DAV2_FILE}"
DAV2_SOURCE="${DAV2_ONNX}.source"
DAV2_EXPORT_ID="${DAV2_COMMIT} ${DAV2_CKPT_SHA256}"
DAV2_STAGING="$(mktemp -d "${CKPT}/.dav2-setup.XXXXXX")"
trap 'rm -rf -- "${DAV2_STAGING}"' EXIT

verify_dav2_checkpoint() {
  local digest
  digest="$(sha256sum "$1" | cut -d' ' -f1)"
  if [ "${digest}" != "${DAV2_CKPT_SHA256}" ]; then
    echo "depth: SHA-256 mismatch for ${DAV2_FILE} (got ${digest}, want ${DAV2_CKPT_SHA256})." >&2
    exit 1
  fi
}

if [ ! -f "${DAV2_CKPT}" ]; then
  curl -fL --retry 3 -o "${DAV2_STAGING}/checkpoint.part" "https://huggingface.co/${DAV2_MODEL}/resolve/main/${DAV2_FILE}"
  verify_dav2_checkpoint "${DAV2_STAGING}/checkpoint.part"
  mv "${DAV2_STAGING}/checkpoint.part" "${DAV2_CKPT}"
else
  verify_dav2_checkpoint "${DAV2_CKPT}"
fi

# The digest and revision identify the source even if a checkpoint's timestamp
# is preserved. An unmarked or unreadable ONNX export must be rebuilt.
if [ ! -s "${DAV2_ONNX}" ] || [ ! -f "${DAV2_SOURCE}" ] ||
    [ "$(<"${DAV2_SOURCE}")" != "${DAV2_EXPORT_ID}" ] ||
    ! uv run --project "${ROOT}/py" --package depth --extra ml \
      python -c 'import onnxruntime,sys; onnxruntime.InferenceSession(sys.argv[1], providers=["CPUExecutionProvider"])' "${DAV2_ONNX}" 2>/dev/null; then
  uv run --project "${ROOT}/py" --package depth --extra ml \
    python -m depth.export_onnx "${DAV2}" "${DAV2_CKPT}" "${DAV2_ONNX}"
  printf '%s\n' "${DAV2_EXPORT_ID}" > "${DAV2_STAGING}/source.part"
  mv "${DAV2_STAGING}/source.part" "${DAV2_SOURCE}"
fi
echo "depth: ready in ${CACHE} (vda at ${VDA_COMMIT:0:12}, licence ${LICENCE})"
