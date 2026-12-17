#!/usr/bin/env bash
# Cutwright one-command setup (task P0.04, feature F-13).
#
#   bash setup.sh                        check tools, offer missing installs,
#                                        then pnpm install, uv sync, fonts
#   bash setup.sh --check-only           check tools only, install nothing
#   bash setup.sh --check-only --json    single JSON object on stdout:
#                                        {"ok": bool, "tools": {name: {
#                                          "ok", "version", "minimum",
#                                          "installHint", "required"}}}
#   bash setup.sh --yes                  skip every [y/N] install prompt
#   bash setup.sh --fonts-only           fetch only the pinned fonts
#                                        (used by cutwright doctor --fix;
#                                        task P2.11 setup v2)
#
# Minimums and install hints live in scripts/versions.json (the GPU PC
# versions recorded on 2026-12-10, see docs/setup.md). Nothing is installed
# silently: installs are prompted ([y/N]) unless --yes is passed. GPU tools
# (nvidia-smi, cuda) are optional with a CPU fallback (constitution C9).
# A full run is idempotent: check-only writes nothing, fonts whose SHA-256
# already matches are not re-downloaded.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
VERSIONS_FILE="$SCRIPT_DIR/scripts/versions.json"
FONTS_FILE="$SCRIPT_DIR/scripts/fonts.json"

CHECK_ONLY=0
JSON_MODE=0
YES_FLAG=0
FONTS_ONLY=0

# Fixed tool order for human output and the JSON summary.
EXPECTED_TOOLS=(node pnpm uv python3.12 ffmpeg libx264 libvpx-vp9 aac prores_ks nvidia-smi cuda)
ENCODER_TOOLS=(libx264 libvpx-vp9 aac prores_ks)

declare -A TOOL_MINIMUM=()
declare -A TOOL_REQUIRED=()
declare -A TOOL_HINT=()
declare -A TOOL_OK=()
declare -A TOOL_VERSION=()
OVERALL_OK=0

# Print a progress line. In --json mode progress goes to stderr so stdout
# stays a single clean JSON object.
log() {
  if [[ "$JSON_MODE" -eq 1 ]]; then
    printf '%s\n' "$*" >&2
  else
    printf '%s\n' "$*"
  fi
}

usage() {
  printf '%s\n' \
    'Usage: bash setup.sh [--check-only] [--json] [--yes] [--fonts-only]' \
    '  --check-only  only check tools; install nothing, fetch nothing' \
    '  --json        emit one JSON summary object on stdout (logs to stderr)' \
    '  --yes         skip [y/N] prompts before install commands' \
    '  --fonts-only  fetch only the pinned fonts from scripts/fonts.json' \
    '  -h, --help    show this help' >&2
}

# Escape a string for inclusion inside a JSON double-quoted string.
# Hints and versions are single-line, this is defence in depth only.
json_escape() {
  local value="$1"
  value="${value//\\/\\\\}"
  value="${value//\"/\\\"}"
  value="${value//$'\n'/\\n}"
  value="${value//$'\r'/\\r}"
  value="${value//$'\t'/\\t}"
  printf '%s' "$value"
}

# Print "true"/"false" for a 1/0 flag value.
bool_text() {
  if [[ "$1" -eq 1 ]]; then
    printf 'true'
  else
    printf 'false'
  fi
}

# Extract the first dotted-numeric version in a string (e.g. "8.0.1" from
# "8.0.1-3ubuntu2", "22.22.3" from "v22.22.3"). Prints nothing when absent,
# e.g. an ffmpeg git snapshot string such as "N-127222-g151814650f".
extract_dotted_version() {
  if [[ "$1" =~ ([0-9]+\.[0-9]+(\.[0-9]+)*) ]]; then
    printf '%s' "${BASH_REMATCH[1]}"
  fi
}

# Return 0 when dotted version $1 is >= dotted version $2 (numeric compare,
# missing components count as 0).
version_ge() {
  local actual="$1" minimum="$2"
  [[ -n "$actual" && -n "$minimum" ]] || return 1
  local -a actual_parts=() minimum_parts=()
  IFS=. read -r -a actual_parts <<< "$actual"
  IFS=. read -r -a minimum_parts <<< "$minimum"
  local index=0 actual_part minimum_part
  while [[ "$index" -lt "${#actual_parts[@]}" || "$index" -lt "${#minimum_parts[@]}" ]]; do
    actual_part="${actual_parts[$index]:-0}"
    minimum_part="${minimum_parts[$index]:-0}"
    actual_part="${actual_part//[^0-9]/}"
    minimum_part="${minimum_part//[^0-9]/}"
    [[ -n "$actual_part" ]] || actual_part=0
    [[ -n "$minimum_part" ]] || minimum_part=0
    if ((10#$actual_part > 10#$minimum_part)); then
      return 0
    fi
    if ((10#$actual_part < 10#$minimum_part)); then
      return 1
    fi
    index=$((index + 1))
  done
  return 0
}

# Emit TAB-separated "tool, minimum, required, installHint" lines for every
# tool in versions.json. Uses python3 (always on Ubuntu), falling back to
# node. Neither tool is assumed to be jq, which stock Ubuntu lacks.
read_versions_tsv() {
  if command -v python3 >/dev/null 2>&1; then
    python3 - "$VERSIONS_FILE" <<'PY'
import json
import sys

with open(sys.argv[1], encoding="utf-8") as handle:
    data = json.load(handle)


def clean(value):
    return str(value).replace("\t", " ").replace("\n", " ")


for name, tool in data["tools"].items():
    required = "true" if tool["required"] else "false"
    print("\t".join([name, clean(tool["minimum"]), required, clean(tool["installHint"])]))
PY
  elif command -v node >/dev/null 2>&1; then
    node -e '
const fs = require("node:fs");
const data = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
const clean = (value) => String(value).replace(/[\t\n]/g, " ");
for (const [name, tool] of Object.entries(data["tools"])) {
  console.log([name, clean(tool.minimum), String(tool.required), clean(tool.installHint)].join("\t"));
}
' "$VERSIONS_FILE"
  else
    printf '%s\n' 'error: setup.sh needs python3 or node to read scripts/versions.json' >&2
    return 1
  fi
}

# Load minimums, required flags and install hints from versions.json.
load_versions() {
  if [[ ! -f "$VERSIONS_FILE" ]]; then
    printf 'error: missing %s\n' "$VERSIONS_FILE" >&2
    exit 1
  fi
  local tsv=""
  if ! tsv="$(read_versions_tsv)"; then
    exit 1
  fi
  local tool_name minimum required hint
  while IFS=$'\t' read -r tool_name minimum required hint; do
    [[ -n "$tool_name" ]] || continue
    TOOL_MINIMUM["$tool_name"]="$minimum"
    TOOL_REQUIRED["$tool_name"]="$required"
    TOOL_HINT["$tool_name"]="$hint"
  done <<< "$tsv"
  # Fail early and clearly if the contract list and versions.json drift.
  local expected
  for expected in "${EXPECTED_TOOLS[@]}"; do
    if [[ -z "${TOOL_MINIMUM[$expected]:-}" ]]; then
      printf 'error: scripts/versions.json has no entry for tool "%s"\n' "$expected" >&2
      exit 1
    fi
    TOOL_OK["$expected"]=0
    TOOL_VERSION["$expected"]=""
  done
}

# Check a tool whose version comes from "<cmd> --version" style output.
# Usage: check_version_tool <tool-name> <command> [version args...]
check_version_tool() {
  local tool_name="$1"
  shift
  local command_name="$1"
  if ! command -v "$command_name" >/dev/null 2>&1; then
    TOOL_OK["$tool_name"]=0
    TOOL_VERSION["$tool_name"]=""
    return 0
  fi
  local raw="" extracted=""
  raw="$("$@" 2>/dev/null | head -n 1)" || raw=""
  extracted="$(extract_dotted_version "$raw")"
  TOOL_VERSION["$tool_name"]="$extracted"
  if [[ -n "$extracted" ]] && version_ge "$extracted" "${TOOL_MINIMUM[$tool_name]}"; then
    TOOL_OK["$tool_name"]=1
  else
    TOOL_OK["$tool_name"]=0
  fi
  return 0
}

# ffmpeg needs encoder checks too, and its PATH build on the GPU PC is a git
# snapshot with no numeric version. A snapshot is trusted when the required
# encoders are present; a numeric build must meet the minimum outright.
check_ffmpeg() {
  if ! command -v ffmpeg >/dev/null 2>&1; then
    TOOL_OK["ffmpeg"]=0
    TOOL_VERSION["ffmpeg"]=""
    local encoder
    for encoder in "${ENCODER_TOOLS[@]}"; do
      TOOL_OK["$encoder"]=0
      TOOL_VERSION["$encoder"]=""
    done
    return 0
  fi
  local first_line="" version_token="" extracted=""
  first_line="$(ffmpeg -version 2>/dev/null | head -n 1)" || first_line=""
  version_token="$(printf '%s' "$first_line" | awk '{print $3}')"
  extracted="$(extract_dotted_version "$version_token")"
  if [[ -n "$extracted" ]]; then
    TOOL_VERSION["ffmpeg"]="$extracted"
    if version_ge "$extracted" "${TOOL_MINIMUM["ffmpeg"]}"; then
      TOOL_OK["ffmpeg"]=1
    else
      TOOL_OK["ffmpeg"]=0
    fi
  else
    # Git snapshot (for example N-127222-g151814650f): keep the raw token as
    # the reported version and let the encoder checks below gate usability.
    TOOL_VERSION["ffmpeg"]="$version_token"
    TOOL_OK["ffmpeg"]=1
  fi

  local encoder_list="" encoder
  encoder_list="$(ffmpeg -hide_banner -encoders 2>/dev/null)" || encoder_list=""
  for encoder in "${ENCODER_TOOLS[@]}"; do
    TOOL_VERSION["$encoder"]="${TOOL_VERSION["ffmpeg"]}"
    if [[ "${TOOL_OK["ffmpeg"]}" -eq 1 ]] \
      && printf '%s\n' "$encoder_list" | awk -v wanted="$encoder" '$2 == wanted { found = 1 } END { exit !found }'; then
      TOOL_OK["$encoder"]=1
    else
      TOOL_OK["$encoder"]=0
    fi
  done
  return 0
}

# nvidia-smi driver and CUDA versions. CUDA comes from nvcc when present,
# otherwise from the "CUDA UMD Version" in the nvidia-smi header. Both are
# optional: absence reports ok=false but never fails required checks (C9).
check_nvidia() {
  if ! command -v nvidia-smi >/dev/null 2>&1; then
    TOOL_OK["nvidia-smi"]=0
    TOOL_VERSION["nvidia-smi"]=""
    TOOL_OK["cuda"]=0
    TOOL_VERSION["cuda"]=""
    return 0
  fi
  local driver="" cuda=""
  driver="$(nvidia-smi --query-gpu=driver_version --format=csv,noheader,nounits 2>/dev/null | head -n 1 | tr -d ' \r')" || driver=""
  if [[ -z "$driver" ]]; then
    driver="$(nvidia-smi 2>/dev/null | sed -n 's/.*KMD Version: \([0-9.]*\).*/\1/p' | head -n 1)" || driver=""
  fi
  local driver_extracted=""
  driver_extracted="$(extract_dotted_version "$driver")"
  TOOL_VERSION["nvidia-smi"]="$driver"
  if [[ -n "$driver_extracted" ]] && version_ge "$driver_extracted" "${TOOL_MINIMUM["nvidia-smi"]}"; then
    TOOL_OK["nvidia-smi"]=1
  else
    TOOL_OK["nvidia-smi"]=0
  fi

  if command -v nvcc >/dev/null 2>&1; then
    local nvcc_output=""
    nvcc_output="$(nvcc --version 2>/dev/null)" || nvcc_output=""
    cuda="$(extract_dotted_version "$nvcc_output")"
  else
    cuda="$(nvidia-smi 2>/dev/null | sed -n 's/.*CUDA UMD Version: \([0-9.]*\).*/\1/p' | head -n 1)" || cuda=""
  fi
  local cuda_extracted=""
  cuda_extracted="$(extract_dotted_version "$cuda")"
  TOOL_VERSION["cuda"]="$cuda"
  if [[ -n "$cuda_extracted" ]] && version_ge "$cuda_extracted" "${TOOL_MINIMUM["cuda"]}"; then
    TOOL_OK["cuda"]=1
  else
    TOOL_OK["cuda"]=0
  fi
  return 0
}

# Run every tool check and recompute the overall required-tools verdict.
check_all() {
  check_version_tool node node --version
  check_version_tool pnpm pnpm --version
  check_version_tool uv uv --version
  check_version_tool python3.12 python3.12 --version
  check_ffmpeg
  check_nvidia
  OVERALL_OK=1
  local tool_name
  for tool_name in "${EXPECTED_TOOLS[@]}"; do
    if [[ "${TOOL_REQUIRED[$tool_name]}" == "true" && "${TOOL_OK[$tool_name]}" -ne 1 ]]; then
      OVERALL_OK=0
    fi
  done
}

# True when at least one required tool is missing or below its minimum.
any_required_missing() {
  local tool_name
  for tool_name in "${EXPECTED_TOOLS[@]}"; do
    if [[ "${TOOL_REQUIRED[$tool_name]}" == "true" && "${TOOL_OK[$tool_name]}" -ne 1 ]]; then
      return 0
    fi
  done
  return 1
}

# Print the single JSON summary object on stdout, tools in EXPECTED_TOOLS
# order. Optional tools report ok=false when absent without failing "ok".
emit_json() {
  printf '{\n  "ok": %s,\n  "tools": {\n' "$(bool_text "$OVERALL_OK")"
  local index=0 tool_name version_text comma
  for tool_name in "${EXPECTED_TOOLS[@]}"; do
    comma=","
    if [[ "$index" -eq $(( ${#EXPECTED_TOOLS[@]} - 1 )) ]]; then
      comma=""
    fi
    if [[ -z "${TOOL_VERSION[$tool_name]}" ]]; then
      version_text="null"
    else
      version_text="\"$(json_escape "${TOOL_VERSION[$tool_name]}")\""
    fi
    printf '    "%s": {"ok": %s, "version": %s, "minimum": "%s", "installHint": "%s", "required": %s}%s\n' \
      "$(json_escape "$tool_name")" \
      "$(bool_text "${TOOL_OK[$tool_name]}")" \
      "$version_text" \
      "$(json_escape "${TOOL_MINIMUM[$tool_name]}")" \
      "$(json_escape "${TOOL_HINT[$tool_name]}")" \
      "${TOOL_REQUIRED[$tool_name]}" \
      "$comma"
    index=$((index + 1))
  done
  printf '  }\n}\n'
}

# Print a human-readable one-line-per-tool report.
emit_human() {
  local tool_name status version_text
  for tool_name in "${EXPECTED_TOOLS[@]}"; do
    version_text="${TOOL_VERSION[$tool_name]}"
    [[ -n "$version_text" ]] || version_text="not found"
    if [[ "${TOOL_OK[$tool_name]}" -eq 1 ]]; then
      status="ok"
    else
      status="MISSING or below minimum"
    fi
    printf '%s: %s (version %s, minimum %s)\n' "$tool_name" "$status" "$version_text" "${TOOL_MINIMUM[$tool_name]}"
    if [[ "${TOOL_OK[$tool_name]}" -ne 1 ]]; then
      printf '  install: %s\n' "${TOOL_HINT[$tool_name]}"
    fi
  done
  if [[ "$OVERALL_OK" -eq 1 ]]; then
    printf '%s\n' 'All required tools meet their minimums.'
  else
    printf '%s\n' 'Some required tools are missing or below their minimums (see install commands above).'
  fi
}

# Ask before running an install command. --yes skips the prompt; a closed
# or non-interactive stdin answers No. Never installs silently.
confirm_install() {
  if [[ "$YES_FLAG" -eq 1 ]]; then
    return 0
  fi
  printf 'Run this install command? [%s] ' 'y/N' >&2
  local reply=""
  if ! IFS= read -r reply; then
    reply=""
  fi
  case "$reply" in
    y|Y|yes|YES) return 0 ;;
    *) return 1 ;;
  esac
}

# Offer to install every missing required tool (deduplicated by command, so
# the four ffmpeg encoders share one ffmpeg install) and report optional
# tools with their hint only. Returns 0 always; callers re-check.
offer_installs() {
  declare -A seen_hints=()
  local tool_name hint version_text
  for tool_name in "${EXPECTED_TOOLS[@]}"; do
    [[ "${TOOL_OK[$tool_name]}" -eq 1 ]] && continue
    hint="${TOOL_HINT[$tool_name]}"
    version_text="${TOOL_VERSION[$tool_name]}"
    [[ -n "$version_text" ]] || version_text="not found"
    if [[ "${TOOL_REQUIRED[$tool_name]}" != "true" ]]; then
      log "$tool_name is unavailable (optional, CPU fallback applies): version $version_text, minimum ${TOOL_MINIMUM[$tool_name]}."
      log "Install command: $hint"
      continue
    fi
    log "$tool_name is missing or below its minimum (version $version_text, minimum ${TOOL_MINIMUM[$tool_name]})."
    log "Install command: $hint"
    if [[ -n "${seen_hints[$hint]:-}" ]]; then
      continue
    fi
    seen_hints["$hint"]=1
    if confirm_install; then
      log "Running: $hint"
      if ! bash -c "$hint"; then
        log "warning: install command failed for: $hint"
      fi
    else
      log "Skipped. Run the command above yourself when ready."
    fi
  done
  return 0
}

# Emit TAB-separated font lines: a "targetDir" line first, then one
# "file, url, sha256" line per file in fonts.json. Same python3/node split
# as read_versions_tsv, for the same reason (no jq on stock Ubuntu).
read_fonts_tsv() {
  if command -v python3 >/dev/null 2>&1; then
    python3 - "$FONTS_FILE" <<'PY'
import json
import sys

with open(sys.argv[1], encoding="utf-8") as handle:
    data = json.load(handle)


def clean(value):
    return str(value).replace("\t", " ").replace("\n", " ")


print("targetDir\t" + clean(data["targetDir"]))
for entry in data["files"]:
    print("\t".join([clean(entry["file"]), clean(entry["url"]), clean(entry["sha256"])]))
PY
  elif command -v node >/dev/null 2>&1; then
    node -e '
const fs = require("node:fs");
const data = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
const clean = (value) => String(value).replace(/[\t\n]/g, " ");
console.log("targetDir\t" + clean(data.targetDir));
for (const entry of data.files) {
  console.log([clean(entry.file), clean(entry.url), clean(entry.sha256)].join("\t"));
}
' "$FONTS_FILE"
  else
    printf '%s\n' 'error: setup.sh needs python3 or node to read scripts/fonts.json' >&2
    return 1
  fi
}

# Fetch every file in fonts.json into its target directory under the repo,
# verifying SHA-256 before moving anything into place. A file already
# present with a matching hash is skipped, so a second run changes nothing.
fetch_fonts() {
  if [[ ! -f "$FONTS_FILE" ]]; then
    log "No scripts/fonts.json found; skipping font fetch."
    return 0
  fi
  if ! command -v curl >/dev/null 2>&1; then
    printf '%s\n' 'error: curl is required to fetch fonts. Install it with: sudo apt install -y curl' >&2
    exit 1
  fi
  if ! command -v sha256sum >/dev/null 2>&1; then
    printf '%s\n' 'error: sha256sum is required to verify fonts (package: coreutils).' >&2
    exit 1
  fi
  local tsv=""
  if ! tsv="$(read_fonts_tsv)"; then
    exit 1
  fi
  local target_dir="" first=1 file_name url expected_sha
  declare -a font_files=() font_urls=() font_shas=()
  while IFS=$'\t' read -r file_name url expected_sha; do
    if [[ "$first" -eq 1 ]]; then
      first=0
      [[ "$file_name" == "targetDir" ]] || { printf '%s\n' 'error: scripts/fonts.json: expected targetDir first' >&2; exit 1; }
      target_dir="$url"
      continue
    fi
    [[ -n "$file_name" ]] || continue
    font_files+=("$file_name")
    font_urls+=("$url")
    font_shas+=("$expected_sha")
  done <<< "$tsv"
  if [[ -z "$target_dir" || "$target_dir" == /* || "$target_dir" == *".."* ]]; then
    printf 'error: scripts/fonts.json targetDir must be a relative path inside the repo, got: %s\n' "$target_dir" >&2
    exit 1
  fi
  local target_path="$SCRIPT_DIR/$target_dir"
  mkdir -p "$target_path"
  local index actual_sha tmp_path dest_path
  for index in "${!font_files[@]}"; do
    file_name="${font_files[$index]}"
    url="${font_urls[$index]}"
    expected_sha="${font_shas[$index]}"
    dest_path="$target_path/$file_name"
    if [[ -f "$dest_path" ]]; then
      actual_sha="$(sha256sum "$dest_path" | awk '{print $1}')"
      if [[ "$actual_sha" == "$expected_sha" ]]; then
        log "Font $file_name already present with matching SHA-256; skipping."
        continue
      fi
      log "Font $file_name present but SHA-256 differs; re-downloading."
    fi
    tmp_path="$target_path/.$file_name.tmp.$$"
    log "Fetching $file_name from $url"
    if ! curl -fsSL --retry 3 --output "$tmp_path" "$url"; then
      rm -f "$tmp_path"
      printf 'error: failed to download %s from %s\n' "$file_name" "$url" >&2
      exit 1
    fi
    actual_sha="$(sha256sum "$tmp_path" | awk '{print $1}')"
    if [[ "$actual_sha" != "$expected_sha" ]]; then
      rm -f "$tmp_path"
      printf 'error: SHA-256 mismatch for %s (expected %s, got %s); refusing to install it\n' \
        "$file_name" "$expected_sha" "$actual_sha" >&2
      exit 1
    fi
    mv "$tmp_path" "$dest_path"
    log "Installed $file_name (SHA-256 verified)."
  done
}

main() {
  local arg
  for arg in "$@"; do
    case "$arg" in
      --check-only) CHECK_ONLY=1 ;;
      --json) JSON_MODE=1 ;;
      --yes) YES_FLAG=1 ;;
      --fonts-only) FONTS_ONLY=1 ;;
      -h|--help) usage; exit 0 ;;
      *)
        printf 'error: unknown argument: %s\n' "$arg" >&2
        usage
        exit 2
        ;;
    esac
  done

  # Fonts-only (doctor --fix): fetch and hash-verify the pinned fonts
  # and stop; system tools and Node/Python installs stay untouched.
  if [[ "$FONTS_ONLY" -eq 1 ]]; then
    fetch_fonts
    exit 0
  fi

  load_versions
  check_all

  if [[ "$CHECK_ONLY" -eq 1 ]]; then
    if [[ "$JSON_MODE" -eq 1 ]]; then
      emit_json
    else
      emit_human
    fi
    exit "$((1 - OVERALL_OK))"
  fi

  if any_required_missing; then
    offer_installs
    check_all
    if any_required_missing; then
      if [[ "$JSON_MODE" -eq 1 ]]; then
        emit_json
      else
        emit_human
      fi
      printf '%s\n' 'error: required tools are still missing; see install commands above.' >&2
      exit 1
    fi
  else
    # Still surface optional-tool gaps (for example no GPU) as information.
    offer_installs
  fi

  log 'Installing Node dependencies: pnpm install --frozen-lockfile'
  (cd "$SCRIPT_DIR" && pnpm install --frozen-lockfile)

  log 'Installing the Playwright Chromium browser for the picks e2e tests'
  (cd "$SCRIPT_DIR" && pnpm --filter @cutwright/takes exec playwright install chromium)

  if [[ -f "$SCRIPT_DIR/py/pyproject.toml" ]]; then
    # Torch comes from the CPU index by default, so a machine without CUDA
    # pulls no CUDA wheels (P8.03). CUTWRIGHT_TORCH=cu126 opts in to the CUDA
    # 12.6 builds: the named index is overridden during lock, which rewrites
    # py/uv.lock to the cu126 wheels. Run setup.sh without the variable (or
    # `git checkout py/uv.lock`) to return to the CPU default.
    local torch_channel="${CUTWRIGHT_TORCH:-cpu}"
    local -a torch_index_args=()
    case "$torch_channel" in
      cpu) ;;
      cu126)
        torch_index_args=(
          --index 'pytorch-cpu=https://download.pytorch.org/whl/cu126'
          # Packages such as iopath live only on PyPI; the torch index is
          # explicit in each tool, so let PyPI fill in everything it lacks.
          --index-strategy unsafe-first-match
        )
        log 'CUDA 12.6 torch opt-in: relocking and syncing the Python workspace'
        ;;
      *)
        printf 'error: CUTWRIGHT_TORCH must be cpu or cu126, got %s\n' "$torch_channel" >&2
        return 1
        ;;
    esac
    if [[ "${#torch_index_args[@]}" -eq 0 ]]; then
      log 'Syncing the Python workspace: (cd py && uv sync --all-packages)'
      (cd "$SCRIPT_DIR/py" && uv sync --all-packages)
    else
      (cd "$SCRIPT_DIR/py" && uv lock "${torch_index_args[@]}" && uv sync --all-packages --frozen)
    fi
  else
    log 'No py/pyproject.toml yet; skipping uv sync.'
  fi

  fetch_fonts

  check_all
  if [[ "$JSON_MODE" -eq 1 ]]; then
    emit_json
  else
    emit_human
    log 'Setup complete.'
  fi
  exit "$((1 - OVERALL_OK))"
}

main "$@"
