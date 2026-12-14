#!/usr/bin/env bash
set -euo pipefail

# TRADE CONNECT PI — Official 1080p Final Submission Video Assembly Script
# Assembles owner-recorded genuine live Testnet screen recordings + branded
# opening/closing visuals + narration + optional background music into a
# polished 1920x1080 30fps H.264 MP4 with optional burned-in subtitles.
#
# Refuses to run if genuine live screen recordings are missing (zero fake UI).

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CLIPS_DIR="${ROOT_DIR}/clips"
AUDIO_DIR="${ROOT_DIR}/audio"
WORK_DIR="${ROOT_DIR}/.build"
SRT_FILE="${ROOT_DIR}/TRADE_CONNECT_PI_FINAL_DEMO.srt"
OUT_MP4="${ROOT_DIR}/TRADE_CONNECT_PI_FINAL_SUBMISSION.mp4"

REQUIRED_CLIPS=(
  "02_vision_overview.mp4"
  "03_live_demo.mp4"
  "04_pi_payment_evidence.mp4"
  "05_merchant_ecosystem.mp4"
  "06_tech_security.mp4"
)

mkdir -p "${WORK_DIR}"

if ! command -v ffmpeg >/dev/null 2>&1; then
  echo "ERROR: ffmpeg is required. Install ffmpeg and re-run." >&2
  exit 1
fi

missing=0
for clip in "${REQUIRED_CLIPS[@]}"; do
  if [[ ! -f "${CLIPS_DIR}/${clip}" ]]; then
    echo "MISSING GENUINE CLIP: ${CLIPS_DIR}/${clip}" >&2
    missing=1
  fi
done

if [[ ! -f "${CLIPS_DIR}/01_opening_bg.mp4" && ! -f "${CLIPS_DIR}/opening_bg.png" ]]; then
  echo "MISSING OPENING BACKDROP: place ${CLIPS_DIR}/opening_bg.png or ${CLIPS_DIR}/01_opening_bg.mp4" >&2
  missing=1
fi
if [[ ! -f "${CLIPS_DIR}/07_closing_bg.mp4" && ! -f "${CLIPS_DIR}/closing_bg.png" ]]; then
  echo "MISSING CLOSING BACKDROP: place ${CLIPS_DIR}/closing_bg.png or ${CLIPS_DIR}/07_closing_bg.mp4" >&2
  missing=1
fi

if [[ "${missing}" -ne 0 ]]; then
  echo "" >&2
  echo "Aborted: Record all genuine live clips from https://testnet.pi-trade-connect.site" >&2
  echo "according to NARRATION_AND_STORYBOARD.md and place them in ${CLIPS_DIR}/." >&2
  exit 1
fi

normalize_clip() {
  local in_file="$1"
  local target_sec="$2"
  local out_file="$3"
  ffmpeg -y -v error -i "${in_file}" \
    -t "${target_sec}" \
    -vf "scale=1920:1080:force_original_aspect_ratio=decrease,pad=1920:1080:(ow-iw)/2:(oh-ih)/2:color=#0B0D12,fps=30,format=yuv420p,fade=t=in:st=0:d=0.4,fade=t=out:st=$(awk "BEGIN{printf \"%.2f\", ${target_sec}-0.4}"):d=0.4" \
    -an -c:v libx264 -preset medium -crf 18 "${out_file}"
}

render_title_card() {
  local bg_img="$1"
  local duration="$2"
  local line1="$3"
  local line2="$4"
  local line3="$5"
  local line4="$6"
  local out_file="$7"
  ffmpeg -y -v error -loop 1 -i "${bg_img}" -t "${duration}" \
    -vf "scale=1920:1080:force_original_aspect_ratio=increase,crop=1920:1080,fps=30,eq=brightness=-0.06:contrast=1.05,\
drawbox=x=0:y=0:w=iw:h=ih:color=#0B0D12@0.42:t=fill,\
drawtext=text='${line1}':fontcolor=#F7F6F2:fontsize=72:x=(w-text_w)/2:y=360,\
drawtext=text='${line2}':fontcolor=#D4AF37:fontsize=30:x=(w-text_w)/2:y=460,\
drawtext=text='${line3}':fontcolor=#E5E7EB:fontsize=34:x=(w-text_w)/2:y=555,\
drawtext=text='${line4}':fontcolor=#9CA3AF:fontsize=24:x=(w-text_w)/2:y=635,\
fade=t=in:st=0:d=0.8,fade=t=out:st=$(awk "BEGIN{printf \"%.2f\", ${duration}-0.8}"):d=0.8,format=yuv420p" \
    -an -c:v libx264 -preset medium -crf 18 "${out_file}"
}

echo "1/4 Preparing 1080p 30fps chapter segments..."
if [[ -f "${CLIPS_DIR}/01_opening_bg.mp4" ]]; then
  normalize_clip "${CLIPS_DIR}/01_opening_bg.mp4" 15 "${WORK_DIR}/s01.mp4"
else
  render_title_card "${CLIPS_DIR}/opening_bg.png" 15 \
    "TRADE CONNECT PI" \
    "GLOBAL PI COMMERCE" \
    "Connecting Global Commerce Through Pi." \
    "Developed by Farhan Faiz  |  Pi Network Testnet" \
    "${WORK_DIR}/s01.mp4"
fi

normalize_clip "${CLIPS_DIR}/02_vision_overview.mp4" 20 "${WORK_DIR}/s02.mp4"
normalize_clip "${CLIPS_DIR}/03_live_demo.mp4" 40 "${WORK_DIR}/s03.mp4"
normalize_clip "${CLIPS_DIR}/04_pi_payment_evidence.mp4" 35 "${WORK_DIR}/s04.mp4"
normalize_clip "${CLIPS_DIR}/05_merchant_ecosystem.mp4" 25 "${WORK_DIR}/s05.mp4"
normalize_clip "${CLIPS_DIR}/06_tech_security.mp4" 20 "${WORK_DIR}/s06.mp4"

if [[ -f "${CLIPS_DIR}/07_closing_bg.mp4" ]]; then
  normalize_clip "${CLIPS_DIR}/07_closing_bg.mp4" 20 "${WORK_DIR}/s07.mp4"
else
  render_title_card "${CLIPS_DIR}/closing_bg.png" 20 \
    "TRADE CONNECT PI" \
    "GLOBAL PI COMMERCE" \
    "Built to connect buyers, merchants and the Pi ecosystem." \
    "Powered by Pi Network Testnet  |  testnet.pi-trade-connect.site" \
    "${WORK_DIR}/s07.mp4"
fi

echo "2/4 Concatenating 02:55 visual timeline..."
cat > "${WORK_DIR}/concat.txt" <<EOF
file 's01.mp4'
file 's02.mp4'
file 's03.mp4'
file 's04.mp4'
file 's05.mp4'
file 's06.mp4'
file 's07.mp4'
EOF

ffmpeg -y -v error -f concat -safe 0 -i "${WORK_DIR}/concat.txt" -c copy "${WORK_DIR}/video_only.mp4"

echo "3/4 Mastering audio track (narration + optional ducked music)..."
NARR_FILE=""
for ext in wav mp3 m4a aac; do
  if [[ -f "${AUDIO_DIR}/narration.${ext}" ]]; then
    NARR_FILE="${AUDIO_DIR}/narration.${ext}"
    break
  fi
done

MUSIC_FILE=""
for ext in wav mp3 m4a aac; do
  if [[ -f "${AUDIO_DIR}/music.${ext}" ]]; then
    MUSIC_FILE="${AUDIO_DIR}/music.${ext}"
    break
  fi
done

if [[ -n "${NARR_FILE}" && -n "${MUSIC_FILE}" ]]; then
  ffmpeg -y -v error -i "${NARR_FILE}" -stream_loop -1 -i "${MUSIC_FILE}" \
    -t 175 \
    -filter_complex "[0:a]aresample=48000,loudnorm=I=-16:TP=-1.5:LRA=11[v];[1:a]aresample=48000,volume=0.14,afade=t=in:st=0:d=1.5,afade=t=out:st=171:d=4[m];[v][m]amix=inputs=2:duration=first:dropout_transition=2[a]" \
    -map "[a]" -c:a aac -b:a 192k -ar 48000 -ac 2 "${WORK_DIR}/master_audio.m4a"
elif [[ -n "${NARR_FILE}" ]]; then
  ffmpeg -y -v error -i "${NARR_FILE}" -t 175 \
    -af "aresample=48000,loudnorm=I=-16:TP=-1.5:LRA=11" \
    -c:a aac -b:a 192k -ar 48000 -ac 2 "${WORK_DIR}/master_audio.m4a"
else
  ffmpeg -y -v error -f lavfi -i anullsrc=r=48000:cl=stereo -t 175 \
    -c:a aac -b:a 192k "${WORK_DIR}/master_audio.m4a"
  echo "NOTE: No audio/narration.* found — rendered silent stereo track for external DAW/editor voiceover."
fi

echo "4/4 Exporting 1080p submission MP4 with synchronized subtitles..."
SUB_FILTER=""
if [[ "${BURN_SUBTITLES:-1}" == "1" && -f "${SRT_FILE}" ]]; then
  SUB_FILTER="-vf subtitles=${SRT_FILE}:force_style='FontName=Sans,FontSize=20,PrimaryColour=&H00F7F6F2,OutlineColour=&H800B0D12,BorderStyle=3,Outline=1,Shadow=0,MarginV=36'"
fi

# shellcheck disable=SC2086
ffmpeg -y -v error -i "${WORK_DIR}/video_only.mp4" -i "${WORK_DIR}/master_audio.m4a" \
  ${SUB_FILTER} \
  -c:v libx264 -profile:v high -level 4.1 -pix_fmt yuv420p -crf 18 -preset medium \
  -c:a copy -shortest -movflags +faststart "${OUT_MP4}"

rm -rf "${WORK_DIR}"
echo "SUCCESS: Rendered ${OUT_MP4}"
