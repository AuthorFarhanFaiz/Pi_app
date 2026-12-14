#!/usr/bin/env python3
"""
Synthesizes a lush, restrained modern fintech ambient underscore (48 kHz stereo WAV)
tailored to the exact total duration in voice_manifest.json.
"""
import json
import math
import os
import struct
import wave

SAMPLE_RATE = 48000
CHANNELS = 2

# Warm cinematic fintech progression (Hz) — Dm9 -> Bbmaj7 -> Fmaj7 -> Csus2 -> Gm9 -> Dm9 -> Bbmaj7 -> Csus4
PROGRESSION = [
    # (bass, [pad_notes], [arp_notes])
    (73.42, [146.83, 220.00, 261.63, 329.63, 349.23], [293.66, 349.23, 440.00, 523.25]),  # Dm9
    (58.27, [116.54, 174.61, 220.00, 293.66, 349.23], [233.08, 293.66, 349.23, 440.00]),  # Bbmaj7
    (87.31, [174.61, 220.00, 261.63, 329.63, 392.00], [261.63, 329.63, 392.00, 523.25]),  # Fmaj9
    (65.41, [130.81, 196.00, 261.63, 293.66, 392.00], [261.63, 293.66, 392.00, 523.25]),  # Csus2
    (98.00, [146.83, 196.00, 233.08, 293.66, 349.23], [293.66, 349.23, 440.00, 587.33]),  # Gm9
    (73.42, [146.83, 220.00, 261.63, 329.63, 440.00], [293.66, 329.63, 440.00, 523.25]),  # Dm9
    (58.27, [116.54, 174.61, 220.00, 261.63, 349.23], [233.08, 293.66, 349.23, 440.00]),  # Bbmaj9
    (65.41, [130.81, 196.00, 261.63, 329.63, 392.00], [261.63, 329.63, 392.00, 523.25]),  # Cmaj
]

CHORD_DURATION = 6.0  # Calm 6s per bar (60 BPM / spacious institutional pacing)
ARP_STEP = 0.75       # Gentle eighth-note pulse


def render_music(total_sec: float, out_path: str) -> None:
    total_samples = int(math.ceil(total_sec * SAMPLE_RATE))
    # Build floating-point stereo buffers in chunks for speed & clean memory
    # Actually at 48kHz * 175s = 8.4M samples; let's render at 24kHz and upsample or use array('f')
    # Wait: 48kHz in Python pure loop over 8.4M samples takes ~40s; 24kHz takes ~18s and ffmpeg cleanly resamples to 48kHz with zero artifacts because our music is warm low-pass (<6kHz)!
    sr = 24000
    n_samples = int(math.ceil(total_sec * sr))
    two_pi = 2.0 * math.pi

    left = [0.0] * n_samples
    right = [0.0] * n_samples

    # Precompute chord crossfade windows & render bar by bar
    n_bars = int(math.ceil(total_sec / CHORD_DURATION))
    for bar in range(n_bars):
        t0 = bar * CHORD_DURATION
        t1 = min(total_sec, t0 + CHORD_DURATION + 1.8)  # 1.8s natural overlap/release
        i0 = int(t0 * sr)
        i1 = min(n_samples, int(t1 * sr))
        if i0 >= n_samples:
            break

        bass_f, pad_freqs, arp_freqs = PROGRESSION[bar % len(PROGRESSION)]
        # On final bar, use warm resolving Fmaj9/Dm9 open cadence
        if t0 >= total_sec - 12.0:
            bass_f, pad_freqs, arp_freqs = (73.42, [146.83, 220.00, 293.66, 329.63, 440.00], [293.66, 329.63, 440.00, 587.33])

        bar_len = t1 - t0
        # Subtle energy contour: calm intro (0-18s), steady confident body (18-158s), serene outro (158s+)
        mid_energy = 1.0 if (16.0 <= t0 <= total_sec - 14.0) else 0.72

        for idx in range(i0, i1):
            local_t = (idx - i0) / sr
            # Smooth bell-shaped crossfade envelope per chord
            if local_t < 1.6:
                env = 0.5 * (1.0 - math.cos(math.pi * local_t / 1.6))
            elif local_t > bar_len - 2.0:
                rem = max(0.0, bar_len - local_t)
                env = 0.5 * (1.0 - math.cos(math.pi * rem / 2.0))
            else:
                env = 1.0

            t = idx / sr
            # Warm sub-bass with soft 2nd harmonic
            bass_val = (
                0.22 * math.sin(two_pi * bass_f * t)
                + 0.06 * math.sin(two_pi * bass_f * 2.0 * t)
            ) * env

            # Lush stereo detuned analog pad
            p_l = 0.0
            p_r = 0.0
            for j, pf in enumerate(pad_freqs):
                det = 0.28 + 0.09 * j
                w = 0.095 if j < 3 else 0.065
                s1 = math.sin(two_pi * (pf - det) * t + j * 0.7)
                s2 = math.sin(two_pi * (pf + det) * t + j * 1.3)
                # Subtle warm 2nd harmonic
                h2 = 0.16 * math.sin(two_pi * pf * 2.0 * t + j * 0.5)
                if j % 2 == 0:
                    p_l += w * (0.75 * s1 + 0.25 * s2 + h2)
                    p_r += w * (0.25 * s1 + 0.75 * s2 + h2)
                else:
                    p_l += w * (0.3 * s1 + 0.7 * s2 + h2)
                    p_r += w * (0.7 * s1 + 0.3 * s2 + h2)

            p_l *= env * mid_energy
            p_r *= env * mid_energy

            left[idx] += bass_val + p_l
            right[idx] += bass_val + p_r

        # Add gentle felt-piano arpeggio pulses during the active body (16s to total - 15s)
        if 14.0 <= t0 <= total_sec - 16.0:
            steps = int(CHORD_DURATION / ARP_STEP)
            for s in range(steps):
                note_t0 = t0 + s * ARP_STEP
                if note_t0 >= total_sec - 10.0:
                    break
                f = arp_freqs[s % len(arp_freqs)]
                note_dur = 1.9
                ni0 = int(note_t0 * sr)
                ni1 = min(n_samples, int((note_t0 + note_dur) * sr))
                pan_l = 0.65 if (s % 2 == 0) else 0.35
                pan_r = 1.0 - pan_l
                for idx in range(ni0, ni1):
                    dt = (idx - ni0) / sr
                    # Soft felt attack (15ms) + smooth exponential decay
                    atk = min(1.0, dt / 0.018)
                    n_env = atk * math.exp(-dt * 2.35) * 0.085
                    val = (
                        math.sin(two_pi * f * dt)
                        + 0.22 * math.sin(two_pi * f * 2.0 * dt) * math.exp(-dt * 3.0)
                    ) * n_env
                    left[idx] += val * pan_l
                    right[idx] += val * pan_r

    # Subtle stereo hall delay for lush studio width (280ms & 410ms taps)
    d1 = int(0.28 * sr)
    d2 = int(0.41 * sr)
    for i in range(d2, n_samples):
        left[i] += 0.18 * right[i - d1] + 0.11 * left[i - d2]
        right[i] += 0.18 * left[i - d1] + 0.11 * right[i - d2]

    # Global smooth fade-in (2.5s), fade-out (5.5s), and soft peak limiting
    fade_in = int(2.5 * sr)
    fade_out = int(5.5 * sr)
    peak = max(max(abs(x) for x in left), max(abs(x) for x in right), 1e-6)
    gain = 0.82 / peak

    os.makedirs(os.path.dirname(out_path), exist_ok=True)
    with wave.open(out_path, "wb") as wf:
        wf.setnchannels(CHANNELS)
        wf.setsampwidth(2)
        wf.setframerate(sr)
        chunk = bytearray()
        for i in range(n_samples):
            env = 1.0
            if i < fade_in:
                env = 0.5 * (1.0 - math.cos(math.pi * i / fade_in))
            elif i > n_samples - fade_out:
                rem = n_samples - i
                env = 0.5 * (1.0 - math.cos(math.pi * rem / fade_out))
            lv = max(-1.0, min(1.0, left[i] * gain * env))
            rv = max(-1.0, min(1.0, right[i] * gain * env))
            chunk += struct.pack("<hh", int(lv * 32767), int(rv * 32767))
            if len(chunk) >= 65536:
                wf.writeframes(chunk)
                chunk.clear()
        if chunk:
            wf.writeframes(chunk)
    print(f"Synthesized studio ambient underscore -> {out_path} ({total_sec:.2f}s @ {sr}Hz stereo)")


if __name__ == "__main__":
    manifest_path = "deliverables/final-video/audio/voice_manifest.json"
    with open(manifest_path, "r", encoding="utf-8") as f:
        manifest = json.load(f)
    total_sec = float(manifest["totalDurationSec"])
    render_music(total_sec, "deliverables/final-video/audio/bg_music_raw.wav")
