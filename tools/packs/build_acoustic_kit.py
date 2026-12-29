#!/usr/bin/env python3
"""Builds the `acoustic_kit` sample pack from CC0 recordings.

    python3 -I tools/packs/build_acoustic_kit.py --list
    python3 -I tools/packs/build_acoustic_kit.py <recordings> <out> [zones.json]

`--list` prints `<file> <url>` for every recording needed; <recordings> holds them under those
file names. They come from Virtuosity Drums (Versilian Studios, drummer Austin McMahon) and the
Versilian Community Sample Library, both CC0 1.0, at the commits below. <out> receives one
16-bit stereo FLAC per zone. Needs numpy, ffmpeg and flac.

Each hit is mixed from a close microphone and the overheads, which recorded the same take, then
cut to start at the hit, faded out and normalized. Every layer of a drum gets the loudness of
its hardest one: the instrument sets the level from the velocity, and the layers bring the tone.
"""
import json
import math
import pathlib
import subprocess
import sys

import numpy as np

RATE = 48_000
VIRTUOSITY = ("https://raw.githubusercontent.com/sfzinstruments/virtuosity_drums/"
              "9f04cf9a734527edfbb0a4eee1f674e45bbf71bc/Samples/")
VCSL = ("https://raw.githubusercontent.com/sgossner/VCSL/"
        "7f9e4b50cf48d03092cbcb8091c77bc67cd81409/Idiophones/Struck%20Idiophones/Claps/")
PEAK = 10 ** (-1 / 20)
QUIET_DB = -58

# Pad pitch, folder, hit, takes from soft to hard, close microphone and its level next to the
# overheads, longest length in seconds, loudest 50 ms in dBFS at full velocity.
PIECES = [
    (36, "kick", "kick_snon", ("vl2_rr1", "vl3_rr1", "vl4_rr1"), ("kickmic", 1.0), 0.9, -13),
    (37, "snare", "snare_crossstick", ("vl4", "vl9", "vl15"), ("snaremic", 0.7), 0.45, -20),
    (38, "snare", "snare_center", ("vl8", "vl21", "vl34"), ("snaremic", 0.7), 0.8, -14),
    (39, None, "SoloClap", ("vl1", "vl2", "vl4"), None, 0.6, -18),
    (40, "snare", "snare_rimshot", ("vl3", "vl7", "vl11"), ("snaremic", 0.7), 0.8, -13),
    (42, "hh", "hh_closed", ("vl1_rr1", "vl2_rr1", "vl4_rr1"), ("mid", 0.5), 0.5, -22),
    (43, "ltom", "ltom_center", ("vl4", "vl10", "vl15"), ("mid", 0.7), 1.8, -14),
    (44, "hh", "hh_pedal", ("vl1_rr1", "vl2_rr1", "vl3_rr1"), ("mid", 0.5), 0.5, -25),
    (46, "hh", "hh_open", ("vl1_rr1", "vl2_rr1", "vl4_rr1"), ("mid", 0.5), 2.4, -21),
    (48, "htom", "htom_center", ("vl4", "vl10", "vl15"), ("mid", 0.7), 1.4, -14),
    (49, "crash", "crash_crash", ("vl1_rr1", "vl2_rr1", "vl3_rr1"), ("mid", 0.4), 4.5, -18),
    (51, "ride", "ride_ride", ("vl1_rr1", "vl2_rr1", "vl3_rr1"), ("mid", 0.4), 3.5, -23),
]


def sources(piece, take):
    """(file name, URL, level) of each microphone of one take."""
    _, folder, hit, _, close, _, _ = piece
    if folder is None:
        name = f"{hit}_{take}.wav"
        return [(name, VCSL + name, 1.0)]
    mics = [("oh", 1.0), close]
    return [(f"{mic}_{hit}_{take}.flac", f"{VIRTUOSITY}{mic}/{folder}/{mic}_{hit}_{take}.flac", level)
            for mic, level in mics]


def decode(path):
    raw = subprocess.run(["ffmpeg", "-v", "error", "-i", path, "-f", "f32le", "-ac", "2", "-ar", str(RATE), "-"],
                         check=True, capture_output=True).stdout
    return np.frombuffer(raw, "<f4").reshape(-1, 2).astype(np.float64)


def windowed_rms(x, seconds):
    hop = int(seconds * RATE)
    return np.sqrt((x[: max(1, len(x) // hop) * hop] ** 2).mean(1)[: len(x) // hop * hop].reshape(-1, hop).mean(1))


def cut(piece, take, src):
    seconds = piece[5]
    takes = [decode(f"{src}/{name}") * level for name, _, level in sources(piece, take)]
    length = min(map(len, takes))
    x = sum(t[:length] for t in takes)
    x -= x[-RATE // 20:].mean(0)
    level = np.abs(x).max(1)
    start = max(0, int(np.argmax(level > level.max() * 0.05)) - 48)
    x = x[start: start + int(seconds * RATE)].copy()
    rms = windowed_rms(x, 0.02)
    audible = int(np.nonzero(20 * np.log10(rms / rms.max() + 1e-12) > QUIET_DB)[0][-1] + 1) * (RATE // 50)
    x = x[:audible]
    x[:32] *= np.linspace(0, 1, 32)[:, None]
    fade = len(x) * 2 // 5
    x[-fade:] *= (np.cos(np.linspace(0, math.pi, fade)) * 0.5 + 0.5)[:, None]
    return x


def build(piece, src, out):
    zones = []
    for layer, take in enumerate(piece[3]):
        x = cut(piece, take, src)
        gain = 10 ** (piece[6] / 20) / windowed_rms(x, 0.05).max() * np.abs(x).max() / PEAK
        pcm = np.round(x / np.abs(x).max() * PEAK * 32767).astype("<i2")
        name = f"{piece[0]}_{layer}.flac"
        subprocess.run(["flac", "--silent", "--best", "--force", "--no-padding", "--no-seektable",
                        "--force-raw-format", "--endian=little", "--sign=signed", "--channels=2", "--bps=16",
                        f"--sample-rate={RATE}", "-o", f"{out}/{name}", "-"], input=pcm.tobytes(), check=True)
        zones.append({"file": name, "root": piece[0], "layer": layer, "rate": RATE, "tune_cents": 0,
                      "gain": round(float(gain), 6), "frames": len(pcm),
                      "bytes": pathlib.Path(out, name).stat().st_size})
    return zones


def main():
    if sys.argv[1:] == ["--list"]:
        for piece in PIECES:
            for take in piece[3]:
                for name, url, _ in sources(piece, take):
                    print(name, url)
        return
    src, out = sys.argv[1:3]
    pathlib.Path(out).mkdir(parents=True, exist_ok=True)
    zones = [z for piece in PIECES for z in build(piece, src, out)]
    if len(sys.argv) > 3:
        pathlib.Path(sys.argv[3]).write_text(json.dumps(zones, indent=1))
    print(f"{len(zones)} zones, FLAC {sum(z['bytes'] for z in zones) / 1e6:.1f} MB, "
          f"PCM {sum(z['frames'] for z in zones) * 4 / 2**20:.1f} MiB")


if __name__ == "__main__":
    main()
