#!/usr/bin/env bash
# P0.05 HyperFrames A/B benchmark: does a candidate HyperFrames version render
# the reel 02 stage on WSL Linux headless, and do its frames match the baseline?
#
# Method (see scripts/hf-ab/README.md for the full description):
#   - Copy the reel 02 stage into a scratch dir outside the repo, excluding
#     media over 5 MB (constitution C7) and the .transcode-cache.
#   - Replace assets/base.mp4 with a 5 s synthetic 1080x1920 @ 30 fps video
#     (dark background, moving box) encoded twice: dense keyframes (-g 30)
#     and sparse keyframes (-g 150, the seek stress case from the playbook).
#   - Trim the scratch composition from 65.10 s to 2 s (60 frames at 30 fps)
#     so each render finishes in seconds under the machine guards (C9):
#     one worker, low-memory mode, software (CPU) browser, hard timeout.
#     The person alpha track (assets/person.webm, 180 MB in Studio) is
#     dropped from the scratch copy only: it is excluded by the 5 MB rule
#     and a synthetic VP9-alpha replacement is not reliable with this
#     ffmpeg build. The base video track carries the seek behaviour under
#     test, and both versions receive the identical scratch input.
#   - For each version: `check` (exit code recorded), then `render` to MP4
#     on the -g 30 and -g 150 stages. Peak RSS and wall time come from
#     /usr/bin/time -v plus date stamps; extracted-frame cache growth is
#     measured with du on a per-run cache dir inside the scratch tree.
#   - Frame comparison: Studio's compare_frames.py (exact decoded-pixel
#     hashes) plus ffmpeg PSNR. Exact-hash results are reported as-is;
#     see README.md for why encoded MP4 hashes differ even between repeat
#     renders of the same version.
#
# Usage: bash scripts/hf-ab/run.sh | tee hf-ab-results.txt
# Environment overrides: HF_AB_STAGE_SRC, HF_AB_SCRATCH, HF_AB_BASELINE,
# HF_AB_CANDIDATE, HF_AB_FALLBACK_CANDIDATE, HF_AB_FRAMES, HF_AB_KEEP=1
# (keep the scratch tree for inspection; default cleans /tmp/cutroom-hf-ab).
set -euo pipefail

STAGE_SRC="${HF_AB_STAGE_SRC:-/home/sina/projects/studio/creators/sina/reels/02-clean-code/stage}"
SCRATCH="${HF_AB_SCRATCH:-/tmp/cutroom-hf-ab}"
BASELINE_VERSION="${HF_AB_BASELINE:-0.8.93}"
CANDIDATE_VERSION="${HF_AB_CANDIDATE:-0.10.27}"
FALLBACK_CANDIDATE="${HF_AB_FALLBACK_CANDIDATE:-0.10.29}"
COMPARE_TOOL="${HF_AB_COMPARE:-/home/sina/projects/studio/system/studio/tools/compare_frames.py}"
FRAMES="${HF_AB_FRAMES:-60}"
FPS=30
WORKERS=1
CHECK_TIMEOUT_S="${HF_AB_CHECK_TIMEOUT_S:-300}"
RENDER_TIMEOUT_S="${HF_AB_RENDER_TIMEOUT_S:-600}"
KEEP_SCRATCH="${HF_AB_KEEP:-0}"
MAX_MEDIA_BYTES=$((5 * 1024 * 1024))

# The base video is 5 s (150 frames); the scratch composition renders only
# the first FRAMES frames of it (2 s at 30 fps for the default 60).
DURATION_S="$(awk -v f="$FRAMES" -v fps="$FPS" 'BEGIN { printf "%.2f", f / fps }')"

export PRODUCER_DISABLE_GPU=1

RESULTS_TSV=""
CANDIDATE_EFFECTIVE="$CANDIDATE_VERSION"

log() {
  printf '[hf-ab] %s\n' "$*"
}

# Guard: never rm -rf an arbitrary path. The scratch dir must live under
# /tmp and be recognisable as this benchmark's tree.
case "$SCRATCH" in
  /tmp/cutroom-hf-ab|/tmp/cutroom-hf-ab/*) ;;
  *)
    echo "hf-ab: refusing scratch dir outside /tmp/cutroom-hf-ab: $SCRATCH" >&2
    exit 2
    ;;
esac

cleanup() {
  if [[ "$KEEP_SCRATCH" != "1" ]]; then
    rm -rf "$SCRATCH"
    log "cleaned scratch tree $SCRATCH"
  else
    log "keeping scratch tree at $SCRATCH (HF_AB_KEEP=1)"
  fi
}
trap cleanup EXIT

# Run a command under /usr/bin/time -v with a hard timeout.
# Sets TIMED_EXIT, TIMED_WALL_S (date-stamp wall seconds), TIMED_RSS_KB.
TIMED_EXIT=0
TIMED_WALL_S=0
TIMED_RSS_KB=0
run_timed() {
  local timeout_s="$1"
  local run_log="$2"
  shift 2
  local start_epoch end_epoch
  start_epoch="$(date +%s.%N)"
  set +e
  /usr/bin/time -v timeout "$timeout_s" "$@" >"$run_log" 2>&1
  TIMED_EXIT=$?
  set -e
  end_epoch="$(date +%s.%N)"
  TIMED_WALL_S="$(awk -v a="$start_epoch" -v b="$end_epoch" 'BEGIN { printf "%.1f", b - a }')"
  TIMED_RSS_KB="$(grep -a 'Maximum resident set size' "$run_log" | awk '{print $NF}' | tail -n 1)"
  if [[ -z "$TIMED_RSS_KB" ]]; then
    TIMED_RSS_KB=0
  fi
}

# Build one scratch stage: copy small files, synthesise the base video,
# trim the composition duration, drop the person alpha track.
prepare_stage() {
  local dest_dir="$1"
  local gop="$2"
  log "preparing scratch stage at $dest_dir (base GOP -g $gop)"
  rm -rf "$dest_dir"
  mkdir -p "$dest_dir"
  # Copy every file under the 5 MB cap, never the transcode cache (C7).
  (cd "$STAGE_SRC" && find . -type f -size "-${MAX_MEDIA_BYTES}c" ! -path './.transcode-cache/*' -print0) \
    | while IFS= read -r -d '' rel_file; do
        mkdir -p "$dest_dir/$(dirname "$rel_file")"
        cp "$STAGE_SRC/$rel_file" "$dest_dir/$rel_file"
      done
  # Synthetic base: dark 1080x1920 @ 30 fps, 5 s, moving box so a wrong
  # seek is visible in the pixels. Dark (not testsrc2 stripes) because the
  # hook text contrast check must see a background like the real dimmed
  # wall; saturated stripes make cream text fail WCAG on any footage.
  ffmpeg -hide_banner -loglevel error -y \
    -f lavfi -i "color=c=0x14181d:s=1080x1920:r=30:d=5" \
    -vf "drawbox=x='mod(t*120,900)':y='mod(t*200,1700)':w=180:h=180:color=white@0.75:t=fill,format=yuv420p" \
    -g "$gop" -c:v libx264 -preset veryfast -crf 23 -pix_fmt yuv420p \
    "$dest_dir/assets/base.mp4"
  # Trim 65.10 s to the capped duration and drop the person track (see
  # the header comment). Clips past the new root duration are cut off by
  # HyperFrames and reported as clip_ends_past_root_duration warnings;
  # those warnings are an artefact of the trim, present for both versions.
  sed -i '/id="person"/d' "$dest_dir/index.html"
  sed -i "s/data-duration=\"65.10\"/data-duration=\"$DURATION_S\"/g" "$dest_dir/index.html"
  if ! grep -q "data-duration=\"$DURATION_S\"" "$dest_dir/index.html"; then
    echo "hf-ab: duration trim did not apply (stage schema changed?)" >&2
    exit 1
  fi
  if grep -q 'id="person"' "$dest_dir/index.html"; then
    echo "hf-ab: person track still present after trim" >&2
    exit 1
  fi
  local base_frames
  base_frames="$(ffprobe -v error -count_frames -select_streams v:0 \
    -show_entries stream=nb_read_frames -of csv=p=0 "$dest_dir/assets/base.mp4")"
  log "synthetic base: $base_frames frames at -g $gop"
}

count_output_frames() {
  local video_path="$1"
  if [[ -f "$video_path" ]]; then
    ffprobe -v error -count_frames -select_streams v:0 \
      -show_entries stream=nb_read_frames -of csv=p=0 "$video_path" || echo 0
  else
    echo 0
  fi
}

extract_render_seconds() {
  local run_log="$1"
  local rendered_in
  rendered_in="$(grep -aoE 'rendered in [0-9.]+s' "$run_log" | tail -n 1 | awk '{print $3}' || true)"
  if [[ -z "$rendered_in" ]]; then
    rendered_in="n/a"
  fi
  printf '%s' "$rendered_in"
}

extract_summary_line() {
  # Print the lines HyperFrames uses to summarise a check gate.
  local run_log="$1"
  grep -aE 'Check passed|Check failed' "$run_log" | tail -n 1 || true
}

# Run check + render for one version on the -g 30 stage and render on -g 150.
# Appends one TSV row per render to RESULTS_TSV via a temp file row.
run_version() {
  local version="$1"
  local tag="$2"
  local check_exit_file="$WORK_DIR/check-exit-$tag.txt"
  local check_log="$LOG_DIR/check-$tag.log"
  local stage_g30="$WORK_DIR/stage-g30"
  local stage_g150="$WORK_DIR/stage-g150"

  log "hyperframes@$version: CLI version line"
  npx --yes "hyperframes@$version" --version 2>&1 | head -n 1 || true
  log "hyperframes@$version: doctor (Chrome line)"
  timeout 120 npx --yes "hyperframes@$version" doctor 2>&1 | grep -ai 'chrome' | head -n 2 || true

  log "hyperframes@$version: check on trimmed stage"
  run_timed "$CHECK_TIMEOUT_S" "$check_log" \
    npx --yes "hyperframes@$version" check "$stage_g30" --no-browser-gpu
  printf '%s' "$TIMED_EXIT" >"$check_exit_file"
  printf 'CHECK\t%s\t%s\t%s\t%s\n' "$tag" "$version" "$TIMED_EXIT" \
    "$(extract_summary_line "$check_log")" >>"$RESULTS_TSV"

  local gop_label stage_dir render_log output_path cache_dir
  for gop_label in g30 g150; do
    if [[ "$gop_label" == "g30" ]]; then
      stage_dir="$stage_g30"
    else
      stage_dir="$stage_g150"
    fi
    render_log="$LOG_DIR/render-$tag-$gop_label.log"
    output_path="$OUT_DIR/$tag-$gop_label.mp4"
    cache_dir="$CACHE_ROOT/$tag-$gop_label"
    mkdir -p "$cache_dir"
    log "hyperframes@$version: render ($gop_label, $FRAMES frames capped)"
    run_timed "$RENDER_TIMEOUT_S" "$render_log" \
      npx --yes "hyperframes@$version" render "$stage_dir" \
      --no-browser-gpu --workers "$WORKERS" --low-memory-mode \
      --frames-cache-dir "$cache_dir" -o "$output_path"
    local frames_out cache_bytes output_bytes
    frames_out="$(count_output_frames "$output_path")"
    cache_bytes="$(du -sb "$cache_dir" | awk '{print $1}')"
    if [[ -f "$output_path" ]]; then
      output_bytes="$(stat -c %s "$output_path")"
    else
      output_bytes=0
    fi
    printf 'RENDER\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\n' \
      "$tag" "$version" "$gop_label" "$TIMED_EXIT" \
      "$(extract_render_seconds "$render_log")" "$TIMED_WALL_S" \
      "$TIMED_RSS_KB" "$frames_out" "$cache_bytes" >>"$RESULTS_TSV"
    log "render $tag-$gop_label: exit=$TIMED_EXIT frames=$frames_out output_bytes=$output_bytes cache_bytes=$cache_bytes"
  done
}

psnr_between() {
  local baseline_path="$1"
  local candidate_path="$2"
  local label="$3"
  if [[ ! -f "$baseline_path" || ! -f "$candidate_path" ]]; then
    printf 'PSNR\t%s\tn/a (missing output)\n' "$label" >>"$RESULTS_TSV"
    return 0
  fi
  local psnr_line
  psnr_line="$(ffmpeg -hide_banner -i "$baseline_path" -i "$candidate_path" \
    -filter_complex "[0:v][1:v]psnr" -f null - 2>&1 | grep -a 'PSNR y:' | tail -n 1 || true)"
  printf 'PSNR\t%s\t%s\n' "$label" "${psnr_line:-n/a}" >>"$RESULTS_TSV"
  log "PSNR $label: ${psnr_line:-n/a}"
}

compare_exact() {
  local baseline_path="$1"
  local candidate_path="$2"
  local label="$3"
  if [[ ! -f "$baseline_path" || ! -f "$candidate_path" ]]; then
    printf 'COMPARE\t%s\tn/a (missing output)\n' "$label" >>"$RESULTS_TSV"
    return 0
  fi
  if [[ ! -f "$COMPARE_TOOL" ]]; then
    printf 'COMPARE\t%s\tn/a (compare tool missing: %s)\n' "$label" "$COMPARE_TOOL" >>"$RESULTS_TSV"
    return 0
  fi
  local compare_log="$LOG_DIR/compare-$label.log"
  local compare_exit=0
  set +e
  python3 "$COMPARE_TOOL" --frames "$FRAMES" "$baseline_path" "$candidate_path" \
    >"$compare_log" 2>&1
  compare_exit=$?
  set -e
  local verdict
  verdict="$(tail -n 1 "$compare_log")"
  printf 'COMPARE\t%s\texit=%s %s\n' "$label" "$compare_exit" "$verdict" >>"$RESULTS_TSV"
  log "compare_frames $label: exit=$compare_exit $verdict"
}

main() {
  WORK_DIR="$SCRATCH/work"
  LOG_DIR="$SCRATCH/logs"
  OUT_DIR="$SCRATCH/out"
  CACHE_ROOT="$SCRATCH/frames-cache"
  RESULTS_TSV="$SCRATCH/results.tsv"

  if [[ ! -d "$STAGE_SRC/index.html" && ! -f "$STAGE_SRC/index.html" ]]; then
    echo "hf-ab: stage source not found at $STAGE_SRC" >&2
    echo "hf-ab: set HF_AB_STAGE_SRC to the reel stage folder" >&2
    exit 1
  fi
  if ! command -v ffmpeg >/dev/null || ! command -v ffprobe >/dev/null || ! command -v npx >/dev/null; then
    echo "hf-ab: ffmpeg, ffprobe and npx are required" >&2
    exit 1
  fi

  rm -rf "$SCRATCH"
  mkdir -p "$WORK_DIR" "$LOG_DIR" "$OUT_DIR" "$CACHE_ROOT"
  printf 'kind\tlabel\tversion\tvariant\texit\thf_seconds\twall_seconds\trss_kb\tframes\tcache_bytes\n' \
    >"$RESULTS_TSV"

  local tmp_avail_before tmp_avail_after
  tmp_avail_before="$(df --output=avail -k /tmp | tail -n 1 | tr -d ' ')"

  prepare_stage "$WORK_DIR/stage-g30" 30
  prepare_stage "$WORK_DIR/stage-g150" 150

  run_version "$BASELINE_VERSION" "baseline"
  run_version "$CANDIDATE_VERSION" "candidate"

  # Fallback: if the candidate renders nothing on the dense base, try the
  # latest 0.10.x once and compare against that instead.
  local candidate_frames
  candidate_frames="$(count_output_frames "$OUT_DIR/candidate-g30.mp4")"
  if [[ "$candidate_frames" == "0" && "$FALLBACK_CANDIDATE" != "$CANDIDATE_VERSION" ]]; then
    log "candidate $CANDIDATE_VERSION produced no frames; trying fallback $FALLBACK_CANDIDATE"
    CANDIDATE_EFFECTIVE="$FALLBACK_CANDIDATE"
    run_version "$FALLBACK_CANDIDATE" "candidate"
  fi

  compare_exact "$OUT_DIR/baseline-g30.mp4" "$OUT_DIR/candidate-g30.mp4" "baseline-vs-candidate-g30"
  psnr_between "$OUT_DIR/baseline-g30.mp4" "$OUT_DIR/candidate-g30.mp4" "baseline-vs-candidate-g30"
  compare_exact "$OUT_DIR/baseline-g150.mp4" "$OUT_DIR/candidate-g150.mp4" "baseline-vs-candidate-g150"
  psnr_between "$OUT_DIR/baseline-g150.mp4" "$OUT_DIR/candidate-g150.mp4" "baseline-vs-candidate-g150"
  psnr_between "$OUT_DIR/baseline-g30.mp4" "$OUT_DIR/baseline-g150.mp4" "baseline-g30-vs-g150-seek"
  psnr_between "$OUT_DIR/candidate-g30.mp4" "$OUT_DIR/candidate-g150.mp4" "candidate-g30-vs-g150-seek"

  tmp_avail_after="$(df --output=avail -k /tmp | tail -n 1 | tr -d ' ')"
  printf 'TMP\tavail_kb_before=%s\tavail_kb_after=%s\tdelta_kb=%s\n' \
    "$tmp_avail_before" "$tmp_avail_after" \
    "$(awk -v a="$tmp_avail_before" -v b="$tmp_avail_after" 'BEGIN { print a - b }')" >>"$RESULTS_TSV"

  printf '\n===== hf-ab results (also in %s before cleanup) =====\n' "$RESULTS_TSV"
  cat "$RESULTS_TSV"
  printf '\nSUMMARY baseline=%s candidate_requested=%s candidate_effective=%s frames=%s fps=%s\n' \
    "$BASELINE_VERSION" "$CANDIDATE_VERSION" "$CANDIDATE_EFFECTIVE" "$FRAMES" "$FPS"
}

WORK_DIR=""
LOG_DIR=""
OUT_DIR=""
CACHE_ROOT=""
main "$@"
