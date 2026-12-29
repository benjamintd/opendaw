#!/usr/bin/env python3
"""Builds the `grand_piano` sample pack from the Salamander Grand Piano V3 recordings.

    python3 -I tools/packs/build_grand_piano.py <recordings> <out> [zones.json]

<recordings> holds `<midi pitch>_<layer>.flac` for pitches 21, 24 .. 108 and layers 4, 8, 12, 16,
from https://github.com/sfzinstruments/SalamanderGrandPiano (commit 3382bf9, CC-BY 3.0,
Alexander Holm). <out> receives one 16-bit stereo FLAC per zone. Needs numpy, ffmpeg and flac.

Each recording is cut to start at the hammer, faded out where it has decayed, stored at the
lowest sample rate that keeps its treble, and normalized. The zone keeps the gain that restores
its loudness.
"""
import concurrent.futures
import json
import math
import pathlib
import subprocess
import sys

import numpy as np

RATE = 48_000
PITCHES = range(21, 109, 3)
LAYERS = (4, 8, 12, 16)
# The retuned map of the source (`Data/tune_ret.txt`), in cents.
TUNE = [10, 13, 11, -3, -9, -9, -11, -7, -4, 0, -6, -3, -3, -6, -3,
        0, -4, -8, -8, -5, -7, -8, -12, -13, -12, -17, -17, -27, -38, -38]
QUIET_DB = -52
FADE_SECONDS = 2.0
PEAK = 10 ** (-1 / 20)
TREBLE_DB = -66


def decode(path):
    raw = subprocess.run(["ffmpeg", "-v", "error", "-i", path, "-f", "f32le", "-ac", "2", "-ar", str(RATE), "-"],
                         check=True, capture_output=True).stdout
    return np.frombuffer(raw, "<f4").reshape(-1, 2).astype(np.float64)


def max_seconds(pitch):
    return float(np.interp(pitch, [21, 60, 84, 108], [11, 9, 5, 3]))


def store_rate(x):
    """The lowest rate whose missing treble is inaudible next to the loudest moment."""
    n = 1024
    frames = x[: len(x) // n * n].mean(1).reshape(-1, n) * np.hanning(n)
    power = np.abs(np.fft.rfft(frames, axis=1)) ** 2
    hz = np.fft.rfftfreq(n, 1 / RATE)
    loudest = power.sum(1).max()
    for rate in (24_000, 32_000):
        if 10 * math.log10(power[:, hz > rate * 0.45].sum(1).max() / loudest + 1e-20) < TREBLE_DB:
            return rate
    return RATE


def resample(x, rate):
    if rate == RATE:
        return x
    n = len(x)
    m = -(-n * rate // RATE)
    # Whole-signal FFT: exact and phase-true. The padding stops the end from wrapping around.
    size = (n + RATE // 1000 * 1000) // 6 * 6 + 6000
    spectrum = np.fft.rfft(x, size, axis=0)
    out = size * rate // RATE
    return (np.fft.irfft(spectrum[: out // 2 + 1], out, axis=0) * (out / size))[:m]


def build(job):
    index, pitch, layer, src, out = job
    x = decode(f"{src}/{pitch}_{layer}.flac")
    x -= x[-RATE // 10:].mean(0)
    level = np.abs(x).max(1)
    start = max(0, int(np.argmax(level > level.max() * 0.02)) - 48)
    x = x[start:]
    hop = RATE // 20
    rms = np.sqrt((x[: len(x) // hop * hop] ** 2).sum(1).reshape(-1, hop).mean(1) + 1e-20)
    audible = int(np.nonzero(20 * np.log10(rms / rms.max()) > QUIET_DB)[0][-1] + 1) * hop
    length = min(len(x), audible, int(max_seconds(pitch) * RATE))
    x = x[:length].copy()
    x[:32] *= np.linspace(0, 1, 32)[:, None]
    fade = min(int(FADE_SECONDS * RATE), length // 2)
    x[-fade:] *= (np.cos(np.linspace(0, math.pi, fade)) * 0.5 + 0.5)[:, None]
    rate = store_rate(x)
    y = resample(x, rate)
    gain = np.abs(y).max() / PEAK
    pcm = np.round(y / gain * 32767).astype("<i2")
    name = f"{pitch}_{layer}.flac"
    subprocess.run(["flac", "--silent", "--best", "--force", "--no-padding", "--no-seektable",
                    "--force-raw-format", "--endian=little", "--sign=signed", "--channels=2", "--bps=16",
                    f"--sample-rate={rate}", "-o", f"{out}/{name}", "-"], input=pcm.tobytes(), check=True)
    return {"index": index, "file": name, "root": pitch, "layer": LAYERS.index(layer), "rate": rate,
            "tune_cents": TUNE[index // len(LAYERS)], "gain": round(float(gain), 6), "frames": len(pcm),
            "bytes": pathlib.Path(out, name).stat().st_size, "damped": pitch < 89}


def main():
    src, out = sys.argv[1:3]
    pathlib.Path(out).mkdir(parents=True, exist_ok=True)
    jobs = [(i * len(LAYERS) + j, p, layer, src, out)
            for i, p in enumerate(PITCHES) for j, layer in enumerate(LAYERS)]
    with concurrent.futures.ProcessPoolExecutor(6) as pool:
        zones = list(pool.map(build, jobs))
    if len(sys.argv) > 3:
        pathlib.Path(sys.argv[3]).write_text(json.dumps(zones, indent=1))
    print(f"{len(zones)} zones, FLAC {sum(z['bytes'] for z in zones) / 1e6:.1f} MB, "
          f"PCM {sum(z['frames'] for z in zones) * 4 / 2**20:.1f} MiB")
    for rate in (24_000, 32_000, 48_000):
        print(rate, [f"{z['root']}/{z['layer']}" for z in zones if z["rate"] == rate].__len__())


if __name__ == "__main__":
    main()
