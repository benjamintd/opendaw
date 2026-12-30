/**
 * Off-audio-thread pure-TS radix-2 FFT & log-frequency spectrum analyzer (PRD 0022 §2).
 *
 * Pre-allocates all scratch/window/twiddle/smoothing buffers upfront so `rAF` frames
 * perform zero heap allocations.
 */
import { pitchName } from "../../state/notes";

export const SPECTRUM_MIN_HZ = 20;
export const SPECTRUM_MAX_HZ = 20_000;
export const SPECTRUM_DECADES = 3; // log10(20_000 / 20)
export const SPECTRUM_FLOOR_DB = -90;
export const SPECTRUM_CEIL_DB = 0;
export const SPECTRUM_TILT_PIVOT_HZ = 1_000;

export type SpectrumFftSize = 2048 | 4096;
export type SpectrumTiltDbPerOct = 0 | 3 | 4.5;
export type SpectrumDisplayMode = "fill" | "line" | "third_oct";
export type SpectrumChannelMode = "lr_sum" | "lr_split" | "ms";

const A4_MIDI = 69;
const SILENCE_EPS = 1e-6;
const FLOOR_SNAP_DB = 0.15;
const HANN_ENBW = 1.5;
const SIXTH_OCTAVE_RATIO = 2 ** (1 / 6);

/** Standard 31 ISO 266 / IEC 61260 nominal 1/3-octave center frequencies (20 Hz – 20 kHz). */
export const THIRD_OCTAVE_NOMINAL_HZ: readonly number[] = [
  20, 25, 31.5, 40, 50, 63, 80, 100, 125, 160, 200, 250, 315, 400, 500, 630, 800, 1_000, 1_250,
  1_600, 2_000, 2_500, 3_150, 4_000, 5_000, 6_300, 8_000, 10_000, 12_500, 16_000, 20_000,
];

export const THIRD_OCTAVE_BAND_COUNT = THIRD_OCTAVE_NOMINAL_HZ.length;

export interface ThirdOctaveBand {
  readonly index: number;
  readonly nominalHz: number;
  readonly centerHz: number;
  readonly loHz: number;
  readonly hiHz: number;
  readonly x0Norm: number;
  readonly x1Norm: number;
}

export interface PeakThirdOctaveBand {
  readonly band: ThirdOctaveBand;
  readonly db: number;
}

export interface SpectrumFreezeSnapshot {
  readonly columns: number;
  readonly channelMode: SpectrumChannelMode;
  readonly tiltDbPerOct: SpectrumTiltDbPerOct;
  readonly primaryDb: Float32Array;
  readonly secondaryDb: Float32Array | null;
  readonly primaryThirdOctDb: Float32Array;
  readonly secondaryThirdOctDb: Float32Array | null;
}

export interface MusicalNote {
  readonly name: string;
  /** Whole cents offset from equal-temperament note center in `-50..=50`. */
  readonly cents: number;
  readonly midi: number;
}

export interface PeakFrequency {
  readonly hz: number;
  readonly db: number;
  readonly bin: number;
}

/** Maps frequency in `[20, 20_000]` Hz to normalized `[0, 1]` logarithmic X coordinate. */
export function hzToNormX(hz: number): number {
  const clamped = Math.max(SPECTRUM_MIN_HZ, Math.min(SPECTRUM_MAX_HZ, hz));
  return Math.log10(clamped / SPECTRUM_MIN_HZ) / SPECTRUM_DECADES;
}

/** Maps normalized `[0, 1]` logarithmic X coordinate to frequency in `[20, 20_000]` Hz. */
export function normXToHz(u: number): number {
  const clamped = Math.max(0, Math.min(1, u));
  return SPECTRUM_MIN_HZ * 10 ** (clamped * SPECTRUM_DECADES);
}

/** Maps dBFS in `[-90, 0]` to normalized `[0, 1]` Y coordinate (`0` at top = 0 dBFS, `1` at bottom = -90 dBFS). */
export function dbToNormY(db: number): number {
  const clamped = Math.max(SPECTRUM_FLOOR_DB, Math.min(SPECTRUM_CEIL_DB, db));
  return (SPECTRUM_CEIL_DB - clamped) / (SPECTRUM_CEIL_DB - SPECTRUM_FLOOR_DB);
}

/** Maps normalized `[0, 1]` Y coordinate to dBFS in `[-90, 0]`. */
export function normYToDb(v: number): number {
  const clamped = Math.max(0, Math.min(1, v));
  return SPECTRUM_CEIL_DB - clamped * (SPECTRUM_CEIL_DB - SPECTRUM_FLOOR_DB);
}

/** Precomputed contiguous IEC 61260 base-2 1/3-octave bands (`20 Hz – 20 kHz`, 31 bands). */
export const THIRD_OCTAVE_BANDS: readonly ThirdOctaveBand[] = THIRD_OCTAVE_NOMINAL_HZ.map(
  (nominalHz, index) => {
    const centerHz = 1_000 * 2 ** ((index - 17) / 3);
    const loHz = centerHz / SIXTH_OCTAVE_RATIO;
    const hiHz = centerHz * SIXTH_OCTAVE_RATIO;
    return {
      index,
      nominalHz,
      centerHz,
      loHz,
      hiHz,
      x0Norm: hzToNormX(Math.max(SPECTRUM_MIN_HZ, loHz)),
      x1Norm: hzToNormX(Math.min(SPECTRUM_MAX_HZ, hiHz)),
    };
  },
);

/** Zero-allocation stereo sum `(L + R) * 0.5` into `outMono`. */
export function mixStereoToMono(left: Float32Array, right: Float32Array, outMono: Float32Array): void {
  const n = Math.min(left.length, right.length, outMono.length);
  for (let i = 0; i < n; i++) {
    outMono[i] = 0.5 * (left[i] + right[i]);
  }
}

/**
 * Zero-allocation Mid/Side matrix: `M = (L + R) * 0.5`, `S = (L - R) * 0.5`.
 * Mono center (`L == R`) yields exact zero Side energy; inverted stereo (`L == -R`) yields zero Mid.
 */
export function encodeMidSide(
  left: Float32Array,
  right: Float32Array,
  outMid: Float32Array,
  outSide: Float32Array,
): void {
  const n = Math.min(left.length, right.length, outMid.length, outSide.length);
  for (let i = 0; i < n; i++) {
    const l = left[i];
    const r = right[i];
    outMid[i] = 0.5 * (l + r);
    outSide[i] = 0.5 * (l - r);
  }
}

/**
 * Aggregates single-sided FFT bin magnitudes (`binsDb`) into 31 ISO 1/3-octave bands (`outBandsDb`).
 * Uses Hann ENBW-normalized power integration bounded below by peak bin level so both pure tones
 * and broadband noise read accurately in dBFS. Zero heap allocations.
 */
export function aggregateThirdOctaveBands(
  binsDb: Float32Array,
  sampleRateHz: number,
  fftSize: number,
  tiltDbPerOct: SpectrumTiltDbPerOct,
  outBandsDb: Float32Array,
): Float32Array {
  const binHz = sampleRateHz / fftSize;
  const maxBin = binsDb.length - 1;
  for (let i = 0; i < THIRD_OCTAVE_BAND_COUNT; i++) {
    const band = THIRD_OCTAVE_BANDS[i];
    const loBin = Math.max(1, Math.ceil(band.loHz / binHz));
    const hiBin = Math.min(maxBin, Math.floor(band.hiHz / binHz));
    let db: number;
    if (hiBin < loBin) {
      const exact = Math.min(maxBin, band.centerHz / binHz);
      const b0 = Math.max(0, Math.min(maxBin, Math.floor(exact)));
      const b1 = Math.min(maxBin, b0 + 1);
      db = binsDb[b0] + (binsDb[b1] - binsDb[b0]) * (exact - b0);
    } else {
      let maxDb = SPECTRUM_FLOOR_DB;
      let powerSum = 0;
      for (let k = loBin; k <= hiBin; k++) {
        const binDb = binsDb[k];
        if (binDb > maxDb) maxDb = binDb;
        if (binDb > SPECTRUM_FLOOR_DB + 0.01) {
          powerSum += 10 ** (binDb / 10);
        }
      }
      const integratedDb = powerSum > 0 ? 10 * Math.log10(powerSum / HANN_ENBW) : SPECTRUM_FLOOR_DB;
      db = Math.max(maxDb, integratedDb);
    }
    if (db > SPECTRUM_FLOOR_DB + 0.01) {
      // Above 0 dBFS after the tilt is kept, and only clipped when drawn, so that readouts stay exact.
      const tilt = tiltGainDb(band.centerHz, tiltDbPerOct);
      outBandsDb[i] = Math.max(SPECTRUM_FLOOR_DB, Math.min(SPECTRUM_CEIL_DB, db) + tilt);
    } else {
      outBandsDb[i] = SPECTRUM_FLOOR_DB;
    }
  }
  return outBandsDb;
}

/** Returns the loudest 1/3-octave band above the floor, or `null` in silence. */
export function findPeakThirdOctaveBand(bandsDb: Float32Array): PeakThirdOctaveBand | null {
  let bestIdx = -1;
  let bestDb = SPECTRUM_FLOOR_DB + 0.5;
  const len = Math.min(THIRD_OCTAVE_BAND_COUNT, bandsDb.length);
  for (let i = 0; i < len; i++) {
    if (bandsDb[i] > bestDb) {
      bestDb = bandsDb[i];
      bestIdx = i;
    }
  }
  return bestIdx >= 0 ? { band: THIRD_OCTAVE_BANDS[bestIdx], db: bestDb } : null;
}

/** Visual gain in dB at `hz` of a `tiltDbPerOct` slope around 1 kHz. */
export function tiltGainDb(hz: number, tiltDbPerOct: number): number {
  return tiltDbPerOct === 0 ? 0 : tiltDbPerOct * Math.log2(hz / SPECTRUM_TILT_PIVOT_HZ);
}

/** Finds the 1/3-octave band index closest to `hz` on the log frequency axis. */
export function thirdOctaveBandIndexAtHz(hz: number): number {
  const clamped = Math.max(SPECTRUM_MIN_HZ, Math.min(SPECTRUM_MAX_HZ, hz));
  const idx = Math.round(17 + 3 * Math.log2(clamped / 1_000));
  return Math.max(0, Math.min(THIRD_OCTAVE_BAND_COUNT - 1, idx));
}

/** Samples a curve buffer at normalized X `u in [0, 1]` via linear interpolation (for resized frozen curves). */
export function sampleCurveAtNormX(valuesDb: Float32Array, u: number): number {
  const n = valuesDb.length;
  if (n === 0) return SPECTRUM_FLOOR_DB;
  if (n === 1) return valuesDb[0];
  const pos = Math.max(0, Math.min(1, u)) * (n - 1);
  const i0 = Math.floor(pos);
  const i1 = Math.min(n - 1, i0 + 1);
  const frac = pos - i0;
  return valuesDb[i0] + (valuesDb[i1] - valuesDb[i0]) * frac;
}

/** Converts a frequency in Hz to the nearest equal-temperament musical note and cents offset. */
export function hzToMusicalNote(hz: number, a4Hz = 440): MusicalNote | null {
  if (!Number.isFinite(hz) || hz <= 0 || !Number.isFinite(a4Hz) || a4Hz <= 0) return null;
  const exact = A4_MIDI + 12 * Math.log2(hz / a4Hz);
  const midi = Math.round(exact);
  if (midi < 0) return null;
  const cents = Math.round((exact - midi) * 100) + 0;
  return { name: pitchName(midi), cents, midi };
}

/** Formats frequency concisely (e.g. `440 Hz`, `1.25 kHz`, `12.4 kHz`). */
export function formatFrequencyHz(hz: number): string {
  if (hz >= 10_000) return `${(hz / 1_000).toFixed(1)} kHz`;
  if (hz >= 1_000) return `${(hz / 1_000).toFixed(2)} kHz`;
  if (hz >= 100) return `${Math.round(hz)} Hz`;
  return `${hz.toFixed(1)} Hz`;
}

/** Formats frequency + nearest musical note (and cents when non-zero), e.g. `440 Hz · A4`. */
export function formatFreqNote(hz: number, a4Hz = 440): string {
  const freq = formatFrequencyHz(hz);
  const note = hzToMusicalNote(hz, a4Hz);
  if (!note) return freq;
  if (note.cents === 0) return `${freq} · ${note.name}`;
  const sign = note.cents > 0 ? "+" : "";
  return `${freq} · ${note.name} ${sign}${note.cents}¢`;
}

/** Formats hover readout `Hz · Note · dBFS`. */
export function formatCursorReadout(hz: number, db: number, a4Hz = 440): string {
  const dbText = db <= SPECTRUM_FLOOR_DB + 0.5 ? `${SPECTRUM_FLOOR_DB} dBFS` : `${db.toFixed(1)} dBFS`;
  return `${formatFreqNote(hz, a4Hz)} · ${dbText}`;
}

/**
 * Reusable in-place radix-2 Cooley-Tukey FFT with Hann window and 0 dBFS full-scale calibration.
 * All scratch buffers are allocated once in the constructor.
 */
export class Radix2Fft {
  readonly size: number;
  readonly binCount: number;
  readonly binsDb: Float32Array;

  private readonly bitRev: Uint32Array;
  private readonly twiddleRe: Float32Array;
  private readonly twiddleIm: Float32Array;
  private readonly hann: Float32Array;
  private readonly real: Float32Array;
  private readonly imag: Float32Array;

  constructor(size: number) {
    if (size < 16 || (size & (size - 1)) !== 0) {
      throw new RangeError(`FFT size must be a power of 2 >= 16, got ${size}`);
    }
    this.size = size;
    this.binCount = (size >>> 1) + 1;
    this.binsDb = new Float32Array(this.binCount).fill(SPECTRUM_FLOOR_DB);

    const bits = Math.round(Math.log2(size));
    this.bitRev = new Uint32Array(size);
    for (let i = 0; i < size; i++) {
      let x = i;
      let r = 0;
      for (let b = 0; b < bits; b++) {
        r = (r << 1) | (x & 1);
        x >>>= 1;
      }
      this.bitRev[i] = r;
    }

    const half = size >>> 1;
    this.twiddleRe = new Float32Array(half);
    this.twiddleIm = new Float32Array(half);
    for (let i = 0; i < half; i++) {
      const angle = (-2 * Math.PI * i) / size;
      this.twiddleRe[i] = Math.cos(angle);
      this.twiddleIm[i] = Math.sin(angle);
    }

    // Periodic Hann window (coherent gain = 0.5 -> full-scale sine reads 0.0 dBFS).
    this.hann = new Float32Array(size);
    for (let i = 0; i < size; i++) {
      this.hann[i] = 0.5 * (1 - Math.cos((2 * Math.PI * i) / size));
    }

    this.real = new Float32Array(size);
    this.imag = new Float32Array(size);
  }

  /**
   * Computes single-sided Hann-windowed magnitude spectrum in dBFS into `outDb` (defaults to
   * `this.binsDb`). Zero heap allocations.
   */
  computeMagnitudesDb(input: Float32Array, outDb: Float32Array = this.binsDb): Float32Array {
    const n = this.size;
    const real = this.real;
    const imag = this.imag;
    const bitRev = this.bitRev;
    const hann = this.hann;
    const inLen = Math.min(n, input.length);

    for (let i = 0; i < inLen; i++) {
      const s = input[i];
      real[bitRev[i]] = Number.isFinite(s) ? s * hann[i] : 0;
      imag[bitRev[i]] = 0;
    }
    for (let i = inLen; i < n; i++) {
      real[bitRev[i]] = 0;
      imag[bitRev[i]] = 0;
    }

    const twRe = this.twiddleRe;
    const twIm = this.twiddleIm;
    for (let len = 2; len <= n; len <<= 1) {
      const half = len >>> 1;
      const step = n / len;
      for (let start = 0; start < n; start += len) {
        for (let k = 0; k < half; k++) {
          const twIdx = k * step;
          const wr = twRe[twIdx];
          const wi = twIm[twIdx];
          const i0 = start + k;
          const i1 = i0 + half;
          const tr = wr * real[i1] - wi * imag[i1];
          const ti = wr * imag[i1] + wi * real[i1];
          real[i1] = real[i0] - tr;
          imag[i1] = imag[i0] - ti;
          real[i0] += tr;
          imag[i0] += ti;
        }
      }
    }

    const half = n >>> 1;
    const invCoherentSingle = 4 / n;
    const invCoherentEdge = 2 / n;
    for (let k = 0; k <= half; k++) {
      const scale = k === 0 || k === half ? invCoherentEdge : invCoherentSingle;
      const mag = Math.sqrt(real[k] * real[k] + imag[k] * imag[k]) * scale;
      outDb[k] = mag > SILENCE_EPS ? Math.max(SPECTRUM_FLOOR_DB, 20 * Math.log10(mag)) : SPECTRUM_FLOOR_DB;
    }
    return outDb;
  }
}

/**
 * Finds the dominant peak frequency in `[minHz, maxHz]` using parabolic interpolation in
 * log-magnitude around the peak FFT bin.
 */
export function findPeakFrequencyHz(
  binsDb: Float32Array,
  sampleRateHz: number,
  fftSize: number,
  minHz = SPECTRUM_MIN_HZ,
  maxHz = SPECTRUM_MAX_HZ,
): PeakFrequency | null {
  const binHz = sampleRateHz / fftSize;
  const maxBin = Math.min(binsDb.length - 1, Math.floor(maxHz / binHz));
  const minBin = Math.max(1, Math.ceil(minHz / binHz));
  let bestBin = -1;
  let bestDb = SPECTRUM_FLOOR_DB + 0.5;
  for (let k = minBin; k <= maxBin; k++) {
    if (binsDb[k] > bestDb) {
      bestDb = binsDb[k];
      bestBin = k;
    }
  }
  if (bestBin < 0) return null;

  let interp = bestBin;
  if (bestBin > 0 && bestBin < binsDb.length - 1) {
    const y0 = binsDb[bestBin - 1];
    const y1 = binsDb[bestBin];
    const y2 = binsDb[bestBin + 1];
    const denom = y0 - 2 * y1 + y2;
    if (denom < -1e-9) {
      const delta = Math.max(-0.5, Math.min(0.5, (0.5 * (y0 - y2)) / denom));
      interp = bestBin + delta;
    }
  }
  return { hz: interp * binHz, db: bestDb, bin: bestBin };
}

export interface SpectrumAnalyzerOptions {
  readonly fftSize?: SpectrumFftSize;
  readonly sampleRateHz: number;
  readonly columns: number;
  readonly tiltDbPerOct?: SpectrumTiltDbPerOct;
  readonly attackTimeSec?: number;
  readonly releaseTimeSec?: number;
  readonly peakHoldSec?: number;
  readonly peakDecayDbPerSec?: number;
  readonly peakHoldInfinite?: boolean;
  /** Keeps what the tilt lifts above 0 dBFS (clipped when drawn), so that `levelDbAtHz` stays exact. */
  readonly keepTiltHeadroom?: boolean;
}

/**
 * Stateful log-frequency spectrum analyzer with configurable pink-noise visual tilt,
 * exponential attack/release ballistics, optional infinite peak hold, and 1/3-octave band
 * aggregation. Zero per-frame allocations.
 */
export class SpectrumAnalyzer {
  readonly fft: Radix2Fft;
  readonly sampleRateHz: number;
  readonly columns: number;
  readonly rawDb: Float32Array;
  readonly smoothedDb: Float32Array;
  readonly peakHoldDb: Float32Array;
  readonly thirdOctRawDb: Float32Array;
  readonly thirdOctSmoothedDb: Float32Array;
  readonly thirdOctPeakHoldDb: Float32Array;

  private readonly peakHoldAgeSec: Float32Array;
  private readonly thirdOctPeakAgeSec: Float32Array;
  private readonly colBinLo: Int32Array;
  private readonly colBinHi: Int32Array;
  private readonly colBinExact: Float32Array;
  private readonly colTiltDb: Float32Array;
  private readonly thirdOctTiltDb: Float32Array;
  private readonly attackTimeSec: number;
  private readonly releaseTimeSec: number;
  private readonly peakHoldSec: number;
  private readonly peakDecayDbPerSec: number;
  private tiltDbPerOct: SpectrumTiltDbPerOct;
  private peakHoldInfinite: boolean;
  private readonly columnCeilDb: number;
  private atFloor = true;
  private settled = true;
  private hasLiveBins = false;

  constructor(opts: SpectrumAnalyzerOptions) {
    const fftSize = opts.fftSize ?? 4096;
    this.fft = new Radix2Fft(fftSize);
    this.sampleRateHz = opts.sampleRateHz;
    this.columns = Math.max(2, Math.floor(opts.columns));
    this.tiltDbPerOct = opts.tiltDbPerOct ?? 3;
    this.attackTimeSec = opts.attackTimeSec ?? 0.015;
    this.releaseTimeSec = opts.releaseTimeSec ?? 0.18;
    this.peakHoldSec = opts.peakHoldSec ?? 0.8;
    this.peakDecayDbPerSec = opts.peakDecayDbPerSec ?? 18;
    this.peakHoldInfinite = opts.peakHoldInfinite ?? false;
    this.columnCeilDb = opts.keepTiltHeadroom ? Infinity : SPECTRUM_CEIL_DB;

    this.rawDb = new Float32Array(this.columns).fill(SPECTRUM_FLOOR_DB);
    this.smoothedDb = new Float32Array(this.columns).fill(SPECTRUM_FLOOR_DB);
    this.peakHoldDb = new Float32Array(this.columns).fill(SPECTRUM_FLOOR_DB);
    this.peakHoldAgeSec = new Float32Array(this.columns);

    this.thirdOctRawDb = new Float32Array(THIRD_OCTAVE_BAND_COUNT).fill(SPECTRUM_FLOOR_DB);
    this.thirdOctSmoothedDb = new Float32Array(THIRD_OCTAVE_BAND_COUNT).fill(SPECTRUM_FLOOR_DB);
    this.thirdOctPeakHoldDb = new Float32Array(THIRD_OCTAVE_BAND_COUNT).fill(SPECTRUM_FLOOR_DB);
    this.thirdOctPeakAgeSec = new Float32Array(THIRD_OCTAVE_BAND_COUNT);

    this.colBinLo = new Int32Array(this.columns);
    this.colBinHi = new Int32Array(this.columns);
    this.colBinExact = new Float32Array(this.columns);
    this.colTiltDb = new Float32Array(this.columns);
    this.thirdOctTiltDb = new Float32Array(THIRD_OCTAVE_BAND_COUNT);

    const binHz = this.sampleRateHz / fftSize;
    const maxBin = this.fft.binCount - 1;
    for (let x = 0; x < this.columns; x++) {
      const uCenter = x / (this.columns - 1);
      const uLo = Math.max(0, (x - 0.5) / (this.columns - 1));
      const uHi = Math.min(1, (x + 0.5) / (this.columns - 1));
      const hz = normXToHz(uCenter);
      this.colBinExact[x] = Math.min(maxBin, hz / binHz);
      this.colBinLo[x] = Math.max(1, Math.min(maxBin, Math.floor(normXToHz(uLo) / binHz)));
      this.colBinHi[x] = Math.max(this.colBinLo[x], Math.min(maxBin, Math.ceil(normXToHz(uHi) / binHz)));
    }
    this.recomputeTilt();
  }

  private recomputeTilt(): void {
    for (let x = 0; x < this.columns; x++) {
      const hz = normXToHz(x / (this.columns - 1));
      this.colTiltDb[x] = tiltGainDb(hz, this.tiltDbPerOct);
    }
    for (let i = 0; i < THIRD_OCTAVE_BAND_COUNT; i++) {
      const hz = THIRD_OCTAVE_BANDS[i].centerHz;
      this.thirdOctTiltDb[i] = tiltGainDb(hz, this.tiltDbPerOct);
    }
  }

  setTilt(tiltDbPerOct: SpectrumTiltDbPerOct): void {
    if (this.tiltDbPerOct === tiltDbPerOct) return;
    const delta = tiltDbPerOct - this.tiltDbPerOct;
    this.tiltDbPerOct = tiltDbPerOct;
    this.recomputeTilt();
    // What is already on screen, held peaks above all, moves to the new slope.
    const shift = (curve: Float32Array, i: number, hz: number) => {
      if (curve[i] > SPECTRUM_FLOOR_DB) curve[i] = Math.max(SPECTRUM_FLOOR_DB, curve[i] + tiltGainDb(hz, delta));
    };
    for (let x = 0; x < this.columns; x++) {
      const hz = normXToHz(x / (this.columns - 1));
      shift(this.smoothedDb, x, hz);
      shift(this.peakHoldDb, x, hz);
    }
    for (let i = 0; i < THIRD_OCTAVE_BAND_COUNT; i++) {
      const hz = THIRD_OCTAVE_BANDS[i].centerHz;
      shift(this.thirdOctSmoothedDb, i, hz);
      shift(this.thirdOctPeakHoldDb, i, hz);
    }
  }

  get tilt(): SpectrumTiltDbPerOct {
    return this.tiltDbPerOct;
  }

  setPeakHoldInfinite(infinite: boolean): void {
    if (this.peakHoldInfinite === infinite) return;
    this.peakHoldInfinite = infinite;
    if (!infinite) {
      // Allow held peaks to decay smoothly when switching from infinite back to decaying hold.
      this.settled = this.atFloor;
    }
  }

  /** Takes over the curves of an analyzer with another width or FFT size, so that a held peak survives. */
  adoptCurves(from: SpectrumAnalyzer): void {
    for (let x = 0; x < this.columns; x++) {
      const u = x / (this.columns - 1);
      this.smoothedDb[x] = sampleCurveAtNormX(from.smoothedDb, u);
      this.peakHoldDb[x] = sampleCurveAtNormX(from.peakHoldDb, u);
    }
    this.thirdOctSmoothedDb.set(from.thirdOctSmoothedDb);
    this.thirdOctPeakHoldDb.set(from.thirdOctPeakHoldDb);
    this.atFloor = from.atFloor;
    this.settled = from.settled;
  }

  /** Immediately clears curves to the `-90 dBFS` floor. */
  reset(): void {
    this.rawDb.fill(SPECTRUM_FLOOR_DB);
    this.smoothedDb.fill(SPECTRUM_FLOOR_DB);
    this.peakHoldDb.fill(SPECTRUM_FLOOR_DB);
    this.peakHoldAgeSec.fill(0);
    this.thirdOctRawDb.fill(SPECTRUM_FLOOR_DB);
    this.thirdOctSmoothedDb.fill(SPECTRUM_FLOOR_DB);
    this.thirdOctPeakHoldDb.fill(SPECTRUM_FLOOR_DB);
    this.thirdOctPeakAgeSec.fill(0);
    this.fft.binsDb.fill(SPECTRUM_FLOOR_DB);
    this.atFloor = true;
    this.settled = true;
    this.hasLiveBins = false;
  }

  /** True once both smoothed and peak-hold curves have settled completely at `-90 dBFS`. */
  isAtFloor(): boolean {
    return this.atFloor;
  }

  /**
   * True when no curve is moving (either completely at `-90 dBFS` floor, or smoothed curve is
   * at floor while infinite peak-hold traces are resting steady).
   */
  isSettled(): boolean {
    return this.settled;
  }

  /**
   * Analyzes `timeDomain` samples and updates smoothed + peak-hold curves (and 1/3-octave bands).
   * Returns `true` if the visual curve changed (false when already settled in silence).
   */
  pushSamples(timeDomain: Float32Array, dtSec: number): boolean {
    let maxAbs = 0;
    const len = Math.min(this.fft.size, timeDomain.length);
    for (let i = 0; i < len; i++) {
      const a = Math.abs(timeDomain[i]);
      if (a > maxAbs) maxAbs = a;
    }
    if (maxAbs < SILENCE_EPS) {
      this.hasLiveBins = false;
      return this.decay(dtSec);
    }

    const bins = this.fft.computeMagnitudesDb(timeDomain);
    this.hasLiveBins = true;
    const maxBin = bins.length - 1;
    for (let x = 0; x < this.columns; x++) {
      const lo = this.colBinLo[x];
      const hi = this.colBinHi[x];
      let db: number;
      if (hi - lo <= 1) {
        // Low frequencies: linearly interpolate between adjacent bins to avoid stair-stepping.
        const exact = this.colBinExact[x];
        const b0 = Math.max(0, Math.min(maxBin, Math.floor(exact)));
        const b1 = Math.min(maxBin, b0 + 1);
        const frac = exact - b0;
        db = bins[b0] + (bins[b1] - bins[b0]) * frac;
      } else {
        // Mid/high frequencies: max-pool across bins covered by this pixel column.
        db = SPECTRUM_FLOOR_DB;
        for (let b = lo; b <= hi; b++) {
          if (bins[b] > db) db = bins[b];
        }
      }
      const tilted = db > SPECTRUM_FLOOR_DB + 0.01 ? db + this.colTiltDb[x] : SPECTRUM_FLOOR_DB;
      this.rawDb[x] = Math.max(SPECTRUM_FLOOR_DB, Math.min(this.columnCeilDb, tilted));
    }

    aggregateThirdOctaveBands(bins, this.sampleRateHz, this.fft.size, this.tiltDbPerOct, this.thirdOctRawDb);
    return this.applyBallistics(dtSec);
  }

  /** Decays smoothed and peak-hold curves smoothly toward `-90 dBFS`. Returns `true` while moving. */
  decay(dtSec: number): boolean {
    this.hasLiveBins = false;
    if (this.settled) return false;
    this.rawDb.fill(SPECTRUM_FLOOR_DB);
    this.thirdOctRawDb.fill(SPECTRUM_FLOOR_DB);
    return this.applyBallistics(dtSec);
  }

  /** Dominant un-tilted peak frequency of the latest non-silent frame, or `null` in silence. */
  peakFrequencyHz(): PeakFrequency | null {
    if (!this.hasLiveBins) return null;
    return findPeakFrequencyHz(this.fft.binsDb, this.sampleRateHz, this.fft.size);
  }

  /** Dominant 1/3-octave band of the latest non-silent frame, or `null` in silence. */
  peakThirdOctaveBand(): PeakThirdOctaveBand | null {
    if (!this.hasLiveBins) return null;
    return findPeakThirdOctaveBand(this.thirdOctSmoothedDb);
  }

  /** Un-tilted FFT level at `hz` (in dBFS) for hover inspection, or `SPECTRUM_FLOOR_DB` if silent. */
  levelDbAtHz(hz: number): number {
    if (this.atFloor) return SPECTRUM_FLOOR_DB;
    const x = Math.round(hzToNormX(hz) * (this.columns - 1));
    const idx = Math.max(0, Math.min(this.columns - 1, x));
    const smoothed = this.smoothedDb[idx];
    if (smoothed <= SPECTRUM_FLOOR_DB + 0.01) return SPECTRUM_FLOOR_DB;
    return Math.max(SPECTRUM_FLOOR_DB, Math.min(SPECTRUM_CEIL_DB, smoothed - this.colTiltDb[idx]));
  }

  /** Un-tilted 1/3-octave band level at `hz` (in dBFS) for hover inspection. */
  thirdOctaveLevelDbAtHz(hz: number): number {
    if (this.atFloor) return SPECTRUM_FLOOR_DB;
    const idx = thirdOctaveBandIndexAtHz(hz);
    const smoothed = this.thirdOctSmoothedDb[idx];
    if (smoothed <= SPECTRUM_FLOOR_DB + 0.01) return SPECTRUM_FLOOR_DB;
    return Math.max(SPECTRUM_FLOOR_DB, Math.min(SPECTRUM_CEIL_DB, smoothed - this.thirdOctTiltDb[idx]));
  }

  private stepSeries(
    raw: Float32Array,
    smoothed: Float32Array,
    peakHold: Float32Array,
    peakAge: Float32Array,
    attackAlpha: number,
    releaseAlpha: number,
    peakStep: number,
    dt: number,
  ): { allFloor: boolean; smoothedFloor: boolean; moved: boolean } {
    let allFloor = true;
    let smoothedFloor = true;
    let moved = false;
    const n = raw.length;
    for (let i = 0; i < n; i++) {
      const target = raw[i];
      const prevCur = smoothed[i];
      let cur = prevCur;
      const alpha = target > cur ? attackAlpha : releaseAlpha;
      cur += (target - cur) * alpha;
      if (target <= SPECTRUM_FLOOR_DB + 0.01 && cur - SPECTRUM_FLOOR_DB < FLOOR_SNAP_DB) {
        cur = SPECTRUM_FLOOR_DB;
      }
      smoothed[i] = cur;
      if (cur !== prevCur) moved = true;

      const prevPeak = peakHold[i];
      let peak = prevPeak;
      if (cur >= peak) {
        peak = cur;
        peakAge[i] = 0;
      } else if (!this.peakHoldInfinite) {
        peakAge[i] += dt;
        if (peakAge[i] >= this.peakHoldSec) {
          peak = Math.max(SPECTRUM_FLOOR_DB, peak - peakStep);
          if (peak < cur) peak = cur;
          if (peak - SPECTRUM_FLOOR_DB < FLOOR_SNAP_DB) peak = SPECTRUM_FLOOR_DB;
        }
      }
      peakHold[i] = peak;
      if (peak !== prevPeak) moved = true;

      if (cur > SPECTRUM_FLOOR_DB) smoothedFloor = false;
      if (cur > SPECTRUM_FLOOR_DB || peak > SPECTRUM_FLOOR_DB) allFloor = false;
    }
    return { allFloor, smoothedFloor, moved };
  }

  private applyBallistics(dtSec: number): boolean {
    const dt = Math.max(0.001, Math.min(0.1, dtSec));
    const attackAlpha = 1 - Math.exp(-dt / this.attackTimeSec);
    const releaseAlpha = 1 - Math.exp(-dt / this.releaseTimeSec);
    const peakStep = this.peakDecayDbPerSec * dt;

    const cols = this.stepSeries(
      this.rawDb,
      this.smoothedDb,
      this.peakHoldDb,
      this.peakHoldAgeSec,
      attackAlpha,
      releaseAlpha,
      peakStep,
      dt,
    );
    const bands = this.stepSeries(
      this.thirdOctRawDb,
      this.thirdOctSmoothedDb,
      this.thirdOctPeakHoldDb,
      this.thirdOctPeakAgeSec,
      attackAlpha,
      releaseAlpha,
      peakStep,
      dt,
    );

    const allFloor = cols.allFloor && bands.allFloor;
    const smoothedFloor = cols.smoothedFloor && bands.smoothedFloor;
    const wasSettled = this.settled;
    this.atFloor = allFloor;
    this.settled = allFloor || (!this.hasLiveBins && smoothedFloor && this.peakHoldInfinite);
    return cols.moved || bands.moved || !(wasSettled && this.settled);
  }
}

/** Captures an immutable A/B comparison snapshot (called once on user Freeze click, never in `rAF`). */
export function captureSpectrumSnapshot(
  channelMode: SpectrumChannelMode,
  primary: SpectrumAnalyzer,
  secondary: SpectrumAnalyzer | null,
): SpectrumFreezeSnapshot {
  return {
    columns: primary.columns,
    channelMode,
    tiltDbPerOct: primary.tilt,
    primaryDb: new Float32Array(primary.smoothedDb),
    secondaryDb: secondary ? new Float32Array(secondary.smoothedDb) : null,
    primaryThirdOctDb: new Float32Array(primary.thirdOctSmoothedDb),
    secondaryThirdOctDb: secondary ? new Float32Array(secondary.thirdOctSmoothedDb) : null,
  };
}
