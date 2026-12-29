#!/usr/bin/env python3
"""Builds a sample pack from its source recordings.

    python3 -I tools/packs/build.py <pack> <recordings> <out> [zones.json]

<recordings> is what `fetch.py` downloaded. <out> receives one 16-bit stereo FLAC per zone.
Needs numpy, ffmpeg and flac.

Each recording is cut to start at the attack, faded out where it has decayed, stored at the
lowest sample rate that keeps its treble, and normalized. The zone keeps the gain that restores
its loudness, and the correction of its pitch.
"""
import concurrent.futures
import json
import math
import pathlib
import subprocess
import sys

import numpy as np

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
from recipes import RECIPES, recordings  # noqa: E402

QUIET_DB = -52
PEAK = 10 ** (-1 / 20)
TREBLE_DB = -66
# K-weighted level of the loudest 0.4 s at velocity 124: that of the piano's middle octaves.
FULL_DB = -10.0


def decode(path):
    probe = subprocess.run(["ffprobe", "-v", "error", "-show_entries", "stream=sample_rate", "-of", "csv=p=0", path],
                           check=True, capture_output=True)
    raw = subprocess.run(["ffmpeg", "-v", "error", "-i", path, "-f", "f32le", "-ac", "2", "-"],
                         check=True, capture_output=True).stdout
    return np.frombuffer(raw, "<f4").reshape(-1, 2).astype(np.float64), int(probe.stdout)


def store_rate(x, source):
    """The lowest rate whose missing treble is inaudible next to the loudest moment."""
    n = 1024
    frames = x[: len(x) // n * n].mean(1).reshape(-1, n) * np.hanning(n)
    power = np.abs(np.fft.rfft(frames, axis=1)) ** 2
    hz = np.fft.rfftfreq(n, 1 / source)
    loudest = power.sum(1).max()
    for rate in (24_000, 32_000):
        if 10 * math.log10(power[:, hz > rate * 0.45].sum(1).max() / loudest + 1e-20) < TREBLE_DB:
            return rate
    return source


def resample(x, source, rate):
    if rate == source:
        return x
    n = len(x)
    m = -(-n * rate // source)
    # Whole-signal FFT: exact and phase-true. The padding stops the end from wrapping around.
    whole = 6 if source == 48_000 else 2 * source // math.gcd(source, rate)
    size = (n + source // 1000 * 1000) // whole * whole + 6000 // whole * whole
    spectrum = np.fft.rfft(x, size, axis=0)
    out = size * rate // source
    return (np.fft.irfft(spectrum[: out // 2 + 1], out, axis=0) * (out / size))[:m]


def off_pitch(x, rate, root, partials):
    """How far a recording is from its root, in cents: the median of its partials by weight."""
    mid = x.mean(1)[rate // 10: rate // 10 + 2 * rate]
    size = 1 << 19
    power = np.abs(np.fft.rfft(mid * np.hanning(len(mid)), size))
    nominal = 440 * 2 ** ((root - 69) / 12)
    found = []
    for k in range(1, partials + 1):
        low, high = (int(k * nominal * 2 ** (c / 1200) * size / rate) for c in (-60, 60))
        if high >= len(power) - 1:
            break
        top = low + int(np.argmax(power[low: high + 1]))
        a, b, c = np.log(power[top - 1: top + 2] + 1e-20)
        hz = (top + 0.5 * (a - c) / (a - 2 * b + c)) * rate / size
        found.append((1200 * math.log2(hz / (k * nominal)), power[top] / k))
    found.sort()
    total = np.cumsum([weight for _, weight in found])
    return found[int(np.searchsorted(total, total[-1] / 2))][0]


def loudness_db(x, rate):
    """K-weighted level of the loudest 0.4 s (ITU-R BS.1770)."""
    size = 1 << math.ceil(math.log2(len(x) + rate))
    s = 2j * np.pi * np.fft.rfftfreq(size, 1 / rate)
    s[0] = 1e-9
    w1, w2 = 2 * np.pi * 1681.97, 2 * np.pi * 38.135
    shelf = (1.58486 * s**2 + 1.25872 * w1 / 0.70718 * s + w1**2) / (s**2 + w1 / 0.70718 * s + w1**2)
    high_pass = s**2 / (s**2 + w2 / 0.50033 * s + w2**2)
    y = np.fft.irfft(np.fft.rfft(x, size, axis=0) * (shelf * high_pass)[:, None], size, axis=0)[: len(x)]
    total = np.concatenate([[0], np.cumsum((y**2).sum(1))])
    window = min(len(x), int(0.4 * rate))
    return 10 * math.log10((total[window:] - total[:-window]).max() / window + 1e-20)


def velocity_db(velocity):
    """The curve of `sampler.rs`."""
    return float(np.interp(velocity, [1, 40, 60, 92, 124, 127], [-30, -13.5, -10, -6, -1.5, -1]))


def build(job):
    key, (index, root, layer, source), src, out = job
    recipe = RECIPES[key]
    x, sample_rate = decode(f"{src}/{source}")
    x -= x[-sample_rate // 10:].mean(0)
    level = np.abs(x).max(1)
    start = max(0, int(np.argmax(level > level.max() * recipe["onset"])) - 48)
    attack = 32
    if "lead" in recipe:
        lead = int(recipe["lead"] * sample_rate)
        start = max(start, int(np.argmax(level > level.max() * 0.5)) - lead)
        attack = lead // 2
    x = x[start:]
    hop = sample_rate // 20
    rms = np.sqrt((x[: len(x) // hop * hop] ** 2).sum(1).reshape(-1, hop).mean(1) + 1e-20)
    rms_db = 20 * np.log10(rms / rms.max())
    # Where only the noise of the room is left, the note is over.
    quiet = max(QUIET_DB, np.median(rms_db[-10:]) + 5) if "partials" in recipe else QUIET_DB
    audible = int(np.nonzero(rms_db > quiet)[0][-1] + 1) * hop
    length = min(len(x), audible, int(float(np.interp(root, *recipe["seconds"])) * sample_rate))
    x = x[:length].copy()
    x[:attack] *= np.linspace(0, 1, attack)[:, None]
    fade = min(int(recipe["fade"] * sample_rate), length // 2)
    x[-fade:] *= (np.cos(np.linspace(0, math.pi, fade)) * 0.5 + 0.5)[:, None]
    rate = store_rate(x, sample_rate)
    y = resample(x, sample_rate, rate)
    gain = np.abs(y).max() / PEAK
    pcm = np.round(y / gain * 32767).astype("<i2")
    if "partials" in recipe:
        tune = round(-off_pitch(pcm / 32767, rate, root, recipe["partials"]), 1)
        target = FULL_DB + velocity_db(recipe["velocities"][layer]) - velocity_db(124)
        gain = 10 ** ((target - loudness_db(pcm / 32767, rate)) / 20)
    else:
        tune = recipe["tune_cents"][index // len(recipe["velocities"])]
    name = f"{root}_{layer}.flac"
    subprocess.run(["flac", "--silent", "--best", "--force", "--no-padding", "--no-seektable",
                    "--force-raw-format", "--endian=little", "--sign=signed", "--channels=2", "--bps=16",
                    f"--sample-rate={rate}", "-o", f"{out}/{name}", "-"], input=pcm.tobytes(), check=True)
    return {"index": index, "file": name, "root": root, "layer": layer, "rate": rate,
            "tune_cents": tune, "gain": round(float(gain), 6), "frames": len(pcm),
            "bytes": pathlib.Path(out, name).stat().st_size,
            "loudness_db": round(loudness_db(pcm / 32767 * gain, rate), 1),
            "peak_db": round(20 * math.log10(gain * PEAK), 1)}


def main():
    key, src, out = sys.argv[1:4]
    pathlib.Path(out).mkdir(parents=True, exist_ok=True)
    jobs = [(key, zone, src, out) for zone in recordings(RECIPES[key])]
    with concurrent.futures.ProcessPoolExecutor(6) as pool:
        zones = list(pool.map(build, jobs))
    if len(sys.argv) > 4:
        pathlib.Path(sys.argv[4]).write_text(json.dumps(zones, indent=1))
    print("root layer  rate seconds  cents  peak loudness")
    for z in zones:
        print(f"{z['root']:4} {z['layer']:5} {z['rate']:5} {z['frames'] / z['rate']:7.1f} "
              f"{z['tune_cents']:6.1f} {z['peak_db']:5.1f} {z['loudness_db']:8.1f}")
    print(f"{len(zones)} zones, FLAC {sum(z['bytes'] for z in zones) / 1e6:.1f} MB, "
          f"PCM {sum(z['frames'] for z in zones) * 4 / 2**20:.1f} MiB")


if __name__ == "__main__":
    main()
