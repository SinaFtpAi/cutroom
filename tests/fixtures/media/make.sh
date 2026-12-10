#!/usr/bin/env bash
# Build the deterministic synthetic media of plan/testing.md section 3.
#
# Outputs (each under 5 MB, constitution C7) into tests/fixtures/media/out/
# by default, or into the directory given as the first argument:
#   pattern-1080p.mp4        3 s 1080x1920 @30 testsrc2, burnt frame numbers
#   pattern-4k.mp4           2 s 3840x2160 @30 testsrc2, burnt frame numbers (P2.05 seek tests)
#   tone-silences.wav        4 s 48 kHz mono sine tone with measured silences
#   claps.wav                3 s 48 kHz mono, 10 ms bursts at frames 15/45/75
#   talking-head.mp4         2 s 720x1280 @30 moving ellipse ("head")
#   talking-head-matte.mp4   matching white-on-black ellipse matte
#   probe-709.mp4            1 s 320x240 @30, explicit BT.709 colour tags (P2.01 probe tests)
#   probe-rotated.mov        probe-709 remuxed with a -90 degree display matrix (P2.01)
#   probe-hlg.mp4            1 s 320x240 @30, BT.2020 / HLG transfer tags (P2.01)
#   probe-pq.mp4             1 s 320x240 @30, BT.2020 / PQ transfer tags (P2.01)
#
# Determinism (C3): every encode uses -bitexact, -threads 2, fixed encoder
# parameters and an empty creation_time, and every source is a pure
# function of its frame/sample number (testsrc2, sine bursts, a geq ellipse
# whose centre is 360 + 80*sin(2*PI*N/60)). Running this script twice must
# produce byte-identical SHA-256 hashes for every output; the test suite
# (scripts/test/fixtures.test.ts) asserts exactly that.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
OUT_DIR="${1:-$SCRIPT_DIR/out}"
mkdir -p "$OUT_DIR"

if ! command -v ffmpeg >/dev/null 2>&1; then
  echo "make.sh: ffmpeg not found; install it with: sudo apt install ffmpeg" >&2
  exit 1
fi

# A monospace font for the burnt-in frame numbers. The first candidate that
# exists wins, so two runs on the same machine always pick the same font.
FONT_FILE=""
for candidate in \
  /usr/share/fonts/truetype/dejavu/DejaVuSansMono.ttf \
  /usr/share/fonts/truetype/dejavu/DejaVuSans.ttf \
  /usr/share/fonts/truetype/freefont/FreeSansMono.ttf; do
  if [[ -f "$candidate" ]]; then
    FONT_FILE="$candidate"
    break
  fi
done
if [[ -z "$FONT_FILE" ]]; then
  echo "make.sh: no font found for drawtext; install fonts with: sudo apt install fonts-dejavu-core" >&2
  exit 1
fi

# 1080x1920 test pattern (3 s = 90 frames at 30 fps) with burnt frame numbers.
echo "building pattern-1080p.mp4"
ffmpeg -nostdin -hide_banner -loglevel warning -y -bitexact \
  -f lavfi -i "testsrc2=size=1080x1920:rate=30:duration=3" \
  -vf "drawtext=fontfile=${FONT_FILE}:text='%{n}':fontsize=72:fontcolor=white:box=1:boxcolor=black@0.6:boxborderw=12:x=(w-text_w)/2:y=48" \
  -map 0:v -c:v libx264 -pix_fmt yuv420p -preset veryfast -crf 24 -threads 2 \
  -metadata creation_time= "$OUT_DIR/pattern-1080p.mp4"

# 4K test pattern (2 s = 60 frames at 30 fps) for the P2.05 frame-server
# seek tests, with large burnt-in frame numbers so P2.05 can read the
# frame number back after a seek. crf 32 keeps this noisy source well
# under the 5 MB ceiling.
echo "building pattern-4k.mp4"
ffmpeg -nostdin -hide_banner -loglevel warning -y -bitexact \
  -f lavfi -i "testsrc2=size=3840x2160:rate=30:duration=2" \
  -vf "drawtext=fontfile=${FONT_FILE}:text='%{n}':fontsize=144:fontcolor=white:box=1:boxcolor=black@0.6:boxborderw=24:x=(w-text_w)/2:y=96" \
  -map 0:v -c:v libx264 -pix_fmt yuv420p -preset veryfast -crf 32 -threads 2 \
  -metadata creation_time= "$OUT_DIR/pattern-4k.mp4"

# Sine tone with measured silences: 440 Hz at half amplitude during
# 0-1 s and 2-3 s, digital silence during 1-2 s and 3-4 s.
echo "building tone-silences.wav"
ffmpeg -nostdin -hide_banner -loglevel warning -y -bitexact \
  -f lavfi -i "aevalsrc='0.5*sin(2*PI*440*t)*if(between(t\,0\,1)+between(t\,2\,3)\,1\,0)':sample_rate=48000:duration=4:channel_layout=mono" \
  -map 0:a -c:a pcm_s16le -threads 2 \
  -metadata creation_time= "$OUT_DIR/tone-silences.wav"

# Clap track: three 10 ms 2 kHz bursts delayed to frames 15, 45 and 75 at
# 30 fps, i.e. sample 24000, 72000 and 120000 at 48 kHz. The first sample
# of each sine burst is exactly zero, so the first non-zero sample lands
# one sample (1/1600 of a frame) after the nominal onset.
echo "building claps.wav"
ffmpeg -nostdin -hide_banner -loglevel warning -y -bitexact \
  -f lavfi -i "anullsrc=channel_layout=mono:sample_rate=48000" \
  -f lavfi -i "sine=frequency=2000:sample_rate=48000:duration=0.01" \
  -f lavfi -i "sine=frequency=2000:sample_rate=48000:duration=0.01" \
  -f lavfi -i "sine=frequency=2000:sample_rate=48000:duration=0.01" \
  -filter_complex "[1:a]adelay=500,volume=0.9[c1];[2:a]adelay=1500,volume=0.9[c2];[3:a]adelay=2500,volume=0.9[c3];[0:a][c1][c2][c3]amix=inputs=4:normalize=0:duration=first[a]" \
  -map "[a]" -t 3 -c:a pcm_s16le -threads 2 \
  -metadata creation_time= "$OUT_DIR/claps.wav"

# Fake talking head: an ellipse (radii 170x260 px around y=640) whose centre
# x sweeps 360 +/- 80 px over the 2 s clip, on a flat background. The matte
# uses the identical ellipse equation, white inside on black, so the two
# files match pixel-for-pixel in geometry.
HEAD_CENTRE_X='360+80*sin(2*PI*N/60)'
HEAD_INSIDE="lt(pow((X-(${HEAD_CENTRE_X}))/170\,2)+pow((Y-640)/260\,2)\,1)"
echo "building talking-head.mp4"
ffmpeg -nostdin -hide_banner -loglevel warning -y -bitexact \
  -f lavfi -i "color=c=0x303030:size=720x1280:rate=30:duration=2" \
  -vf "geq=lum='if(${HEAD_INSIDE}\,200\,48)':cb='if(${HEAD_INSIDE}\,100\,128)':cr='if(${HEAD_INSIDE}\,160\,128)'" \
  -map 0:v -c:v libx264 -pix_fmt yuv420p -preset veryfast -crf 24 -threads 2 \
  -metadata creation_time= "$OUT_DIR/talking-head.mp4"
echo "building talking-head-matte.mp4"
ffmpeg -nostdin -hide_banner -loglevel warning -y -bitexact \
  -f lavfi -i "color=c=black:size=720x1280:rate=30:duration=2" \
  -vf "geq=lum='if(${HEAD_INSIDE}\,255\,0)':cb='if(${HEAD_INSIDE}\,128\,128)':cr='if(${HEAD_INSIDE}\,128\,128)'" \
  -map 0:v -c:v libx264 -pix_fmt yuv420p -preset veryfast -crf 24 -threads 2 \
  -metadata creation_time= "$OUT_DIR/talking-head-matte.mp4"

# Probe cases for P2.01 (`packages/media`): the `setparams` filter writes
# colour metadata into the encoded stream itself, because plain output-side
# `-color_*` options are dropped for the BT.709 defaults by the MP4/MOV
# muxers and ffprobe then reports no primaries/transfer at all. All clips
# are 1 s at 30 fps (30 frames) so frame counts stay trivial to assert.
echo "building probe-709.mp4"
ffmpeg -nostdin -hide_banner -loglevel warning -y -bitexact \
  -f lavfi -i "testsrc2=size=320x240:rate=30:duration=1" \
  -vf "setparams=range=tv:color_primaries=bt709:color_trc=bt709:colorspace=bt709" \
  -an -c:v libx264 -pix_fmt yuv420p -preset veryfast -crf 28 -threads 2 \
  -metadata creation_time= "$OUT_DIR/probe-709.mp4"

# Rotated case: current ffmpeg writes a display matrix only from the input
# `-display_rotation` option during a stream-copy remux, so encode the
# BT.709 clip to a scratch file outside OUT_DIR (the exact output list is
# asserted by scripts/test/fixtures.test.ts), remux it to MOV, delete it.
echo "building probe-rotated.mov"
PROBE_SRC_TMP="$(mktemp)"
ffmpeg -nostdin -hide_banner -loglevel warning -y -bitexact \
  -f lavfi -i "testsrc2=size=320x240:rate=30:duration=1" \
  -vf "setparams=range=tv:color_primaries=bt709:color_trc=bt709:colorspace=bt709" \
  -an -c:v libx264 -pix_fmt yuv420p -preset veryfast -crf 28 -threads 2 \
  -metadata creation_time= "${PROBE_SRC_TMP}.mp4"
ffmpeg -nostdin -hide_banner -loglevel warning -y -bitexact \
  -display_rotation:v:0 -90 -i "${PROBE_SRC_TMP}.mp4" \
  -c copy -metadata creation_time= "$OUT_DIR/probe-rotated.mov"
rm -f "${PROBE_SRC_TMP}.mp4" "$PROBE_SRC_TMP"

echo "building probe-hlg.mp4"
ffmpeg -nostdin -hide_banner -loglevel warning -y -bitexact \
  -f lavfi -i "testsrc2=size=320x240:rate=30:duration=1" \
  -vf "setparams=range=tv:color_primaries=bt2020:color_trc=arib-std-b67:colorspace=bt2020nc,format=yuv420p10le" \
  -an -c:v libx264 -preset veryfast -crf 28 -threads 2 \
  -metadata creation_time= "$OUT_DIR/probe-hlg.mp4"

echo "building probe-pq.mp4"
ffmpeg -nostdin -hide_banner -loglevel warning -y -bitexact \
  -f lavfi -i "testsrc2=size=320x240:rate=30:duration=1" \
  -vf "setparams=range=tv:color_primaries=bt2020:color_trc=smpte2084:colorspace=bt2020nc,format=yuv420p10le" \
  -an -c:v libx264 -preset veryfast -crf 28 -threads 2 \
  -metadata creation_time= "$OUT_DIR/probe-pq.mp4"

# Guard the C7 ceiling here too, so an encoder change that bloats a file
# fails loudly at generation time instead of only in the test suite.
MAX_BYTES=$((5 * 1024 * 1024))
for output_file in \
  pattern-1080p.mp4 pattern-4k.mp4 tone-silences.wav claps.wav \
  talking-head.mp4 talking-head-matte.mp4 \
  probe-709.mp4 probe-rotated.mov probe-hlg.mp4 probe-pq.mp4; do
  output_path="$OUT_DIR/$output_file"
  output_bytes="$(stat -c%s "$output_path")"
  if [[ "$output_bytes" -ge "$MAX_BYTES" ]]; then
    echo "make.sh: $output_file is $output_bytes bytes, over the 5 MB ceiling" >&2
    exit 1
  fi
  sha256sum "$output_path"
done
