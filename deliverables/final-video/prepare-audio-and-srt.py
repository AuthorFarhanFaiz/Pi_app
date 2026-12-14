#!/usr/bin/env python3
"""
Trims leading/trailing silence on Gemini TTS WAV cues, computes exact timeline
locked to 172.0s (02:52), masters narration_master.wav (48 kHz stereo),
and generates synchronized .srt and broadcast-styled .ass subtitles.
"""
import json
import os
import subprocess

MANIFEST_PATH = "deliverables/final-video/audio/voice_manifest.json"
TRIM_DIR = "deliverables/final-video/audio/cues_trimmed"
FINAL_DIR = "deliverables/final-video/audio/cues_final"
NARRATION_WAV = "deliverables/final-video/audio/narration_master.wav"
SRT_PATH = "deliverables/final-video/TRADE_CONNECT_PI_FINAL_DEMO.srt"
ASS_PATH = "deliverables/final-video/audio/subtitles.ass"

TARGET_TOTAL_SEC = 172.0  # 02:52 — dead center of 2:48-2:55!
XFADE_SEC = 0.8


def probe_duration(path: str) -> float:
    out = subprocess.check_output(
        ["ffprobe", "-v", "error", "-show_entries", "format=duration",
         "-of", "default=noprint_wrappers=1:nokey=1", path],
        text=True,
    ).strip()
    return float(out)


def fmt_srt_time(sec: float) -> str:
    ms = int(round(max(0.0, sec) * 1000))
    h = ms // 3600000
    m = (ms % 3600000) // 60000
    s = (ms % 60000) // 1000
    rem = ms % 1000
    return f"{h:02d}:{m:02d}:{s:02d},{rem:03d}"


def fmt_ass_time(sec: float) -> str:
    cs = int(round(max(0.0, sec) * 100))
    h = cs // 360000
    m = (cs % 360000) // 6000
    s = (cs % 6000) // 100
    rem = cs % 100
    return f"{h:d}:{m:02d}:{s:02d}.{rem:02d}"


def main():
    os.makedirs(TRIM_DIR, exist_ok=True)
    os.makedirs(FINAL_DIR, exist_ok=True)

    with open(MANIFEST_PATH, "r", encoding="utf-8") as f:
        manifest = json.load(f)

    scenes = manifest["scenes"]

    # Step 1: Trim leading & trailing silence gently on each raw TTS WAV
    trimmed_durs = []
    for s in scenes:
        src = s["audioFile"]
        dst = os.path.join(TRIM_DIR, f"{s['id']}.wav")
        subprocess.run(
            [
                "ffmpeg", "-y", "-v", "error", "-i", src,
                "-af",
                "silenceremove=start_periods=1:start_duration=0.04:start_threshold=-42dB,"
                "areverse,"
                "silenceremove=start_periods=1:start_duration=0.04:start_threshold=-42dB,"
                "areverse",
                dst,
            ],
            check=True,
        )
        d = probe_duration(dst)
        s["trimmedAudioFile"] = dst
        s["trimmedDurationSec"] = round(d, 3)
        trimmed_durs.append(d)

    # Set clean, consistent cinematic lead-ins and tail-outs
    for i, s in enumerate(scenes):
        if i == 0:
            s["leadInSec"] = 1.0
            s["tailOutSec"] = 1.5
        elif i == len(scenes) - 1:
            s["leadInSec"] = 0.9
            s["tailOutSec"] = 3.8
        else:
            s["leadInSec"] = 0.75
            s["tailOutSec"] = 1.15

    raw_speech_sum = sum(trimmed_durs)
    padding_sum = sum(s["leadInSec"] + s["tailOutSec"] for s in scenes) - XFADE_SEC * (len(scenes) - 1)
    desired_speech_sum = TARGET_TOTAL_SEC - padding_sum
    tempo = max(1.0, min(1.25, raw_speech_sum / desired_speech_sum))
    tempo = round(tempo, 4)
    print(f"Trimmed speech sum: {raw_speech_sum:.2f}s | Padding net: {padding_sum:.2f}s | Tempo: {tempo}x")

    # Step 2: Process each cue with broadcast voice chain + pitch-preserving atempo
    final_speech_sum = 0.0
    for s in scenes:
        src = s["trimmedAudioFile"]
        dst = os.path.join(FINAL_DIR, f"{s['id']}.wav")
        af = (
            f"atempo={tempo},"
            "highpass=f=75,"
            "equalizer=f=200:width_type=o:width=1.0:g=1.8,"
            "equalizer=f=3200:width_type=o:width=1.2:g=2.4,"
            "acompressor=threshold=-18dB:ratio=2.4:attack=15:release=160:makeup=2,"
            "aresample=48000"
        )
        subprocess.run(
            ["ffmpeg", "-y", "-v", "error", "-i", src, "-af", af, "-ac", "2", "-ar", "48000", dst],
            check=True,
        )
        d = probe_duration(dst)
        s["finalAudioFile"] = dst
        s["audioDurationSec"] = round(d, 3)
        s["tempoFactor"] = tempo
        final_speech_sum += d

    # Adjust tailOutSec very slightly so total duration lands dead-on TARGET_TOTAL_SEC (172.0s)
    current_total = sum(s["leadInSec"] + s["audioDurationSec"] + s["tailOutSec"] for s in scenes) - XFADE_SEC * (len(scenes) - 1)
    diff = TARGET_TOTAL_SEC - current_total
    per_scene = diff / len(scenes)
    for s in scenes:
        s["tailOutSec"] = max(0.85, round(s["tailOutSec"] + per_scene, 3))

    # Compute final exact timestamps
    cursor = 0.0
    for i, s in enumerate(scenes):
        dur = round(s["leadInSec"] + s["audioDurationSec"] + s["tailOutSec"], 3)
        s["sceneStartSec"] = round(cursor, 3)
        s["sceneDurationSec"] = dur
        s["voiceStartSec"] = round(cursor + s["leadInSec"], 3)
        s["voiceEndSec"] = round(cursor + s["leadInSec"] + s["audioDurationSec"], 3)
        cursor += (dur - XFADE_SEC) if i < len(scenes) - 1 else dur

    total_sec = round(cursor, 3)
    manifest["xfadeSec"] = XFADE_SEC
    manifest["tempoFactor"] = tempo
    manifest["totalDurationSec"] = total_sec

    with open(MANIFEST_PATH, "w", encoding="utf-8") as f:
        json.dump(manifest, f, indent=2)
    print(f"Final timeline locked -> {total_sec:.3f}s ({int(total_sec//60):02d}:{total_sec%60:05.2f})")

    # Step 3: Mix all positioned voice cues into one 48kHz stereo narration_master.wav
    ffmpeg_inputs = []
    filter_parts = []
    labels = []
    for i, s in enumerate(scenes):
        ffmpeg_inputs += ["-i", s["finalAudioFile"]]
        delay_ms = int(round(s["voiceStartSec"] * 1000))
        lbl = f"v{i}"
        filter_parts.append(f"[{i}:a]adelay={delay_ms}|{delay_ms},apad=whole_dur={total_sec:.3f}[{lbl}]")
        labels.append(f"[{lbl}]")

    amix_chain = (
        f"{''.join(labels)}amix=inputs={len(scenes)}:duration=first:dropout_transition=0:normalize=0,"
        f"atrim=0:{total_sec:.3f},asetpts=PTS-STARTPTS,"
        "loudnorm=I=-16:TP=-1.5:LRA=9[vout]"
    )
    filter_parts.append(amix_chain)
    subprocess.run(
        ["ffmpeg", "-y", "-v", "error"]
        + ffmpeg_inputs
        + ["-filter_complex", ";".join(filter_parts), "-map", "[vout]", "-ar", "48000", "-ac", "2", NARRATION_WAV],
        check=True,
    )
    print(f"Mastered narration -> {NARRATION_WAV} ({probe_duration(NARRATION_WAV):.2f}s)")

    # Step 4: Generate synced .SRT and broadcast .ASS subtitles
    srt_lines = []
    ass_events = []
    cue_idx = 1
    for s in scenes:
        subs = s["subtitles"]
        weights = [max(8, len(line.replace("\n", " "))) for line in subs]
        w_sum = sum(weights)
        v_start = s["voiceStartSec"]
        v_dur = s["audioDurationSec"]
        t_cur = v_start
        for j, text in enumerate(subs):
            seg_dur = v_dur * (weights[j] / w_sum)
            t_end = min(s["voiceEndSec"] + 0.15, t_cur + seg_dur - 0.06) if j < len(subs) - 1 else (s["voiceEndSec"] + 0.15)
            srt_lines.append(f"{cue_idx}\n{fmt_srt_time(t_cur)} --> {fmt_srt_time(t_end)}\n{text}\n")
            ass_text = text.replace("\n", "\\N")
            ass_events.append(f"Dialogue: 0,{fmt_ass_time(t_cur)},{fmt_ass_time(t_end)},Default,,0,0,0,,{ass_text}")
            t_cur += seg_dur
            cue_idx += 1

    with open(SRT_PATH, "w", encoding="utf-8") as f:
        f.write("\n".join(srt_lines))

    ass_header = """[Script Info]
ScriptType: v4.00+
PlayResX: 1920
PlayResY: 1080
WrapStyle: 0
ScaledBorderAndShadow: yes

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Default,Liberation Sans,34,&H00F7F6F2,&H005AC0E4,&H500B0D12,&HB80B0D12,0,0,0,0,100,100,0.4,0,3,14,0,2,140,140,42,1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
"""
    with open(ASS_PATH, "w", encoding="utf-8") as f:
        f.write(ass_header + "\n".join(ass_events) + "\n")

    print(f"Wrote {cue_idx - 1} synchronized subtitle cues -> {SRT_PATH} & {ASS_PATH}")


if __name__ == "__main__":
    main()
