#!/usr/bin/env python3
"""
Fast broadcast-grade renderer for TRADE_CONNECT_PI_OFFICIAL_FINAL_SUBMISSION.mp4
(1920x1080, 30 FPS, H.264 High Profile + Stereo AAC 48 kHz).
Uses pre-scaled 2048x1152 backgrounds and single-decode RAM looping (loop=-1:size=1)
so all 10 animated scenes render in ~60-90 seconds total with silky 30FPS motion.
"""
import json
import os
import subprocess

MANIFEST_PATH = "deliverables/final-video/audio/voice_manifest.json"
FRAMES_DIR = "deliverables/final-video/frames"
SCENES_DIR = "deliverables/final-video/scenes"
SCALED_DIR = "deliverables/final-video/assets/scaled"
ASS_PATH = "deliverables/final-video/audio/subtitles.ass"
NARRATION_WAV = "deliverables/final-video/audio/narration_master.wav"
MUSIC_WAV = "deliverables/final-video/audio/bg_music_raw.wav"
MASTER_AUDIO = "deliverables/final-video/audio/master_mix.wav"
FINAL_MP4 = "deliverables/final-video/TRADE_CONNECT_PI_OFFICIAL_FINAL_SUBMISSION.mp4"

SCENE_SPECS = {
    "01_intro": (
        "deliverables/final-video/clips/opening_bg.png",
        [("01_l1.png", 0.30, 0.80, 22), ("01_l2.png", 1.25, 0.85, 18)],
        "in_left",
    ),
    "02_vision": (
        "deliverables/final-video/assets/bg_vision_network.png",
        [("02_l1.png", 0.15, 0.65, 16), ("02_l2.png", 0.90, 0.80, 22), ("02_l3.png", 2.00, 0.85, 22)],
        "pan_right",
    ),
    "03a_marketplace": (
        "deliverables/final-video/assets/bg_vision_network.png",
        [("03a_l1.png", 0.15, 0.65, 16), ("03a_l2.png", 0.85, 0.80, 20), ("03a_l3.png", 1.70, 0.85, 24)],
        "pan_left",
    ),
    "03b_barq_buyer": (
        "deliverables/final-video/assets/bg_merchant_suite.png",
        [("03b_l1.png", 0.15, 0.65, 16), ("03b_l2.png", 0.85, 0.85, 22), ("03b_l3.png", 1.90, 0.85, 22)],
        "pan_right",
    ),
    "04a_payment_flow": (
        "deliverables/final-video/assets/bg_payment_ledger.png",
        [("04a_l1.png", 0.15, 0.65, 16), ("04a_l2.png", 0.85, 0.80, 20), ("04a_l3.png", 2.10, 0.85, 24)],
        "pan_left",
    ),
    "04b_reconciliation": (
        "deliverables/final-video/assets/bg_payment_ledger.png",
        [("04b_l1.png", 0.15, 0.65, 16), ("04b_l2.png", 0.85, 0.85, 20), ("04b_l3.png", 1.85, 0.85, 22)],
        "pan_right",
    ),
    "05a_merchant_accounting": (
        "deliverables/final-video/assets/bg_merchant_suite.png",
        [("05a_l1.png", 0.15, 0.65, 16), ("05a_l2.png", 0.85, 0.85, 20), ("05a_l3.png", 2.05, 0.85, 24)],
        "pan_left",
    ),
    "05b_ledger_integrity": (
        "deliverables/final-video/assets/bg_merchant_suite.png",
        [("05b_l1.png", 0.15, 0.65, 16), ("05b_l2.png", 0.85, 0.85, 20), ("05b_l3.png", 1.80, 0.85, 22)],
        "pan_right",
    ),
    "06_tech_security": (
        "deliverables/final-video/assets/bg_security_edge.png",
        [("06_l1.png", 0.15, 0.65, 16), ("06_l2.png", 0.85, 0.85, 22), ("06_l3.png", 2.05, 0.85, 22)],
        "pan_left",
    ),
    "07_closing": (
        "deliverables/final-video/clips/closing_bg.png",
        [("07_l1.png", 0.30, 0.85, 20), ("07_l2.png", 1.35, 0.90, 18)],
        "out_center",
    ),
}


def prepare_scaled_bgs() -> dict[str, str]:
    os.makedirs(SCALED_DIR, exist_ok=True)
    cache = {}
    for bg_path in sorted({spec[0] for spec in SCENE_SPECS.values()}):
        base = os.path.basename(bg_path)
        scaled = os.path.join(SCALED_DIR, base)
        if not os.path.exists(scaled):
            subprocess.run(
                ["convert", bg_path, "-resize", "2048x1152!", "-modulate", "95,103,100", scaled],
                check=True,
            )
        cache[bg_path] = scaled
    return cache


def render_scene(scene_id: str, duration: float, is_first: bool, is_last: bool, bg_cache: dict[str, str]) -> str:
    out_mp4 = os.path.join(SCENES_DIR, f"{scene_id}.mp4")
    if os.path.exists(out_mp4) and os.path.getsize(out_mp4) > 200000:
        print(f"Cached scene {scene_id} -> {out_mp4}")
        return out_mp4

    bg_path, layers, motion = SCENE_SPECS[scene_id]
    scaled_bg = bg_cache[bg_path]
    n_frames = int(round(duration * 30))

    # Single-frame decode + in-RAM loop=loop=-1:size=1 -> 15x faster than -loop 1!
    inputs = ["-i", scaled_bg]
    for fname, _, _, _ in layers:
        inputs += ["-i", os.path.join(FRAMES_DIR, fname)]

    if motion == "pan_right":
        crop_x = f"(128)*(t/{duration:.3f})"
        crop_y = "36+14*sin(t*0.25)"
    elif motion == "pan_left":
        crop_x = f"128-(128)*(t/{duration:.3f})"
        crop_y = "36-14*sin(t*0.25)"
    elif motion == "in_left":
        crop_x = f"64-48*(t/{duration:.3f})"
        crop_y = f"36-24*(t/{duration:.3f})"
    else:
        crop_x = f"16+48*(t/{duration:.3f})"
        crop_y = f"12+24*(t/{duration:.3f})"

    fc = [
        f"[0:v]format=rgba,loop=loop={n_frames}:size=1:start=0,setpts=N/(30*TB),"
        f"crop=1920:1080:x='{crop_x}':y='{crop_y}'[base0]"
    ]

    prev = "base0"
    for idx, (_, fade_st, fade_dur, slide_px) in enumerate(layers, start=1):
        l_lbl = f"ov{idx}"
        out_lbl = f"base{idx}"
        fc.append(
            f"[{idx}:v]format=rgba,loop=loop={n_frames}:size=1:start=0,setpts=N/(30*TB),"
            f"fade=t=in:st={fade_st:.2f}:d={fade_dur:.2f}:alpha=1[{l_lbl}]"
        )
        y_expr = (
            f"if(lt(t,{fade_st:.2f}),{slide_px},"
            f"if(lt(t,{fade_st+fade_dur:.2f}),"
            f"{slide_px}*pow(1-(t-{fade_st:.2f})/{fade_dur:.2f},2),0))"
        )
        fc.append(f"[{prev}][{l_lbl}]overlay=x=0:y='{y_expr}':shortest=1[{out_lbl}]")
        prev = out_lbl

    post = [f"[{prev}]trim=duration={duration:.3f},setpts=PTS-STARTPTS,format=yuv420p"]
    if is_first:
        post.append("fade=t=in:st=0:d=0.8")
    if is_last:
        fade_out_st = max(0.0, duration - 1.6)
        post.append(f"fade=t=out:st={fade_out_st:.3f}:d=1.6")
    fc.append(",".join(post) + "[vout]")

    cmd = (
        ["ffmpeg", "-y", "-v", "error"]
        + inputs
        + [
            "-filter_complex", ";".join(fc),
            "-map", "[vout]",
            "-r", "30",
            "-t", f"{duration:.3f}",
            "-c:v", "libx264",
            "-preset", "veryfast",
            "-crf", "16",
            "-pix_fmt", "yuv420p",
            out_mp4,
        ]
    )
    subprocess.run(cmd, check=True)
    print(f"Rendered scene {scene_id} ({duration:.2f}s) -> {out_mp4}")
    return out_mp4


def mix_master_audio(total_sec: float) -> None:
    if os.path.exists(MASTER_AUDIO) and os.path.getsize(MASTER_AUDIO) > 1000000:
        print(f"Cached stereo audio master -> {MASTER_AUDIO}")
        return
    fc = (
        f"[0:a]aresample=48000,aformat=channel_layouts=stereo,atrim=0:{total_sec:.3f},asetpts=PTS-STARTPTS,asplit=2[voice][voice_sc];"
        f"[1:a]aresample=48000,aformat=channel_layouts=stereo,atrim=0:{total_sec:.3f},asetpts=PTS-STARTPTS,"
        f"lowpass=f=6800,volume=0.22[music_pre];"
        f"[music_pre][voice_sc]sidechaincompress=threshold=0.025:ratio=4.5:attack=45:release=480:makeup=1[music_ducked];"
        f"[voice][music_ducked]amix=inputs=2:duration=first:dropout_transition=0:normalize=0,"
        f"loudnorm=I=-16:TP=-1.5:LRA=9,"
        f"afade=t=out:st={max(0.0, total_sec - 2.2):.3f}:d=2.2[aout]"
    )
    subprocess.run(
        [
            "ffmpeg", "-y", "-v", "error",
            "-i", NARRATION_WAV,
            "-i", MUSIC_WAV,
            "-filter_complex", fc,
            "-map", "[aout]",
            "-ar", "48000", "-ac", "2",
            MASTER_AUDIO,
        ],
        check=True,
    )
    print(f"Mastered stereo audio mix -> {MASTER_AUDIO}")


def assemble_final_mp4(manifest: dict, scene_files: list[str]) -> None:
    scenes = manifest["scenes"]
    xfade = float(manifest["xfadeSec"])
    total_sec = float(manifest["totalDurationSec"])

    inputs = []
    for sf in scene_files:
        inputs += ["-i", sf]
    audio_idx = len(scene_files)
    inputs += ["-i", MASTER_AUDIO]

    fc = []
    prev_lbl = "0:v"
    offset = float(scenes[0]["sceneDurationSec"]) - xfade
    for i in range(1, len(scenes)):
        out_lbl = f"xf{i}"
        fc.append(f"[{prev_lbl}][{i}:v]xfade=transition=fade:duration={xfade:.3f}:offset={offset:.3f}[{out_lbl}]")
        prev_lbl = out_lbl
        if i < len(scenes) - 1:
            offset += float(scenes[i]["sceneDurationSec"]) - xfade

    fc.append(f"color=c=#D4AF37@0.88:s=1920x4:r=30:d={total_sec:.3f},format=rgba[pbar]")
    fc.append(
        f"[{prev_lbl}]format=rgba[vpre];"
        f"[vpre][pbar]overlay=x='-1920+1920*(t/{total_sec:.3f})':y=1076:shortest=1,"
        f"ass={ASS_PATH},"
        f"format=yuv420p[vfinal]"
    )

    cmd = (
        ["ffmpeg", "-y", "-v", "error"]
        + inputs
        + [
            "-filter_complex", ";".join(fc),
            "-map", "[vfinal]",
            "-map", f"{audio_idx}:a",
            "-r", "30",
            "-c:v", "libx264",
            "-profile:v", "high",
            "-level:v", "4.1",
            "-preset", "fast",
            "-crf", "19",
            "-pix_fmt", "yuv420p",
            "-c:a", "aac",
            "-b:a", "192k",
            "-ar", "48000",
            "-ac", "2",
            "-movflags", "+faststart",
            "-shortest",
            FINAL_MP4,
        ]
    )
    print("Assembling final 1920x1080 30FPS H.264 MP4 with xfade transitions, progress bar, subtitles & stereo audio...")
    subprocess.run(cmd, check=True)
    print(f"FINAL MP4 RENDERED -> {FINAL_MP4}")


def main():
    os.makedirs(SCENES_DIR, exist_ok=True)
    with open(MANIFEST_PATH, "r", encoding="utf-8") as f:
        manifest = json.load(f)

    scenes = manifest["scenes"]
    total_sec = float(manifest["totalDurationSec"])
    print(f"Fast-rendering {len(scenes)} scenes | Target total duration: {total_sec:.2f}s")

    bg_cache = prepare_scaled_bgs()
    mix_master_audio(total_sec)

    scene_files = []
    for i, s in enumerate(scenes):
        sf = render_scene(s["id"], float(s["sceneDurationSec"]), is_first=(i == 0), is_last=(i == len(scenes) - 1), bg_cache=bg_cache)
        scene_files.append(sf)

    assemble_final_mp4(manifest, scene_files)


if __name__ == "__main__":
    main()
