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

const A4_MIDI = 69;
const SILENCE_EPS = 1e-6;
const FLOOR_SNAP_DB = 0.15;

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
}

/**
 * Stateful log-frequency spectrum analyzer with configurable pink-noise visual tilt,
 * exponential attack/release ballistics, and decaying peak-hold curve. Zero per-frame allocations.
 */
export class SpectrumAnalyzer {
  readonly fft: Radix2Fft;
  readonly sampleRateHz: number;
  readonly columns: number;
  readonly rawDb: Float32Array;
  readonly smoothedDb: Float32Array;
  readonly peakHoldDb: Float32Array;

  private readonly peakHoldAgeSec: Float32Array;
  private readonly colBinLo: Int32Array;
  private readonly colBinHi: Int32Array;
  private readonly colBinExact: Float32Array;
  private readonly colTiltDb: Float32Array;
  private readonly attackTimeSec: number;
  private readonly releaseTimeSec: number;
  private readonly peakHoldSec: number;
  private readonly peakDecayDbPerSec: number;
  private tiltDbPerOct: SpectrumTiltDbPerOct;
  private atFloor = true;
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

    this.rawDb = new Float32Array(this.columns).fill(SPECTRUM_FLOOR_DB);
    this.smoothedDb = new Float32Array(this.columns).fill(SPECTRUM_FLOOR_DB);
    this.peakHoldDb = new Float32Array(this.columns).fill(SPECTRUM_FLOOR_DB);
    this.peakHoldAgeSec = new Float32Array(this.columns);

    this.colBinLo = new Int32Array(this.columns);
    this.colBinHi = new Int32Array(this.columns);
    this.colBinExact = new Float32Array(this.columns);
    this.colTiltDb = new Float32Array(this.columns);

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
    const slope = this.tiltDbPerOct;
    for (let x = 0; x < this.columns; x++) {
      const hz = normXToHz(x / (this.columns - 1));
      this.colTiltDb[x] = slope === 0 ? 0 : slope * Math.log2(hz / SPECTRUM_TILT_PIVOT_HZ);
    }
  }

  setTilt(tiltDbPerOct: SpectrumTiltDbPerOct): void {
    if (this.tiltDbPerOct === tiltDbPerOct) return;
    this.tiltDbPerOct = tiltDbPerOct;
    this.recomputeTilt();
  }

  /** Immediately clears curves to the `-90 dBFS` floor. */
  reset(): void {
    this.rawDb.fill(SPECTRUM_FLOOR_DB);
    this.smoothedDb.fill(SPECTRUM_FLOOR_DB);
    this.peakHoldDb.fill(SPECTRUM_FLOOR_DB);
    this.peakHoldAgeSec.fill(0);
    this.fft.binsDb.fill(SPECTRUM_FLOOR_DB);
    this.atFloor = true;
    this.hasLiveBins = false;
  }

  /** True once both smoothed and peak-hold curves have settled completely at `-90 dBFS`. */
  isAtFloor(): boolean {
    return this.atFloor;
  }

  /**
   * Analyzes `timeDomain` samples and updates smoothed + peak-hold curves.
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
      this.rawDb[x] = Math.max(SPECTRUM_FLOOR_DB, Math.min(SPECTRUM_CEIL_DB, tilted));
    }

    return this.applyBallistics(dtSec);
  }

  /** Decays smoothed and peak-hold curves smoothly toward `-90 dBFS`. Returns `true` while moving. */
  decay(dtSec: number): boolean {
    this.hasLiveBins = false;
    if (this.atFloor) return false;
    this.rawDb.fill(SPECTRUM_FLOOR_DB);
    return this.applyBallistics(dtSec);
  }

  /** Dominant un-tilted peak frequency of the latest non-silent frame, or `null` in silence. */
  peakFrequencyHz(): PeakFrequency | null {
    if (!this.hasLiveBins) return null;
    return findPeakFrequencyHz(this.fft.binsDb, this.sampleRateHz, this.fft.size);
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

  private applyBallistics(dtSec: number): boolean {
    const dt = Math.max(0.001, Math.min(0.1, dtSec));
    const attackAlpha = 1 - Math.exp(-dt / this.attackTimeSec);
    const releaseAlpha = 1 - Math.exp(-dt / this.releaseTimeSec);
    const peakStep = this.peakDecayDbPerSec * dt;

    let allFloor = true;
    for (let x = 0; x < this.columns; x++) {
      const target = this.rawDb[x];
      let cur = this.smoothedDb[x];
      const alpha = target > cur ? attackAlpha : releaseAlpha;
      cur += (target - cur) * alpha;
      if (target <= SPECTRUM_FLOOR_DB + 0.01 && cur - SPECTRUM_FLOOR_DB < FLOOR_SNAP_DB) {
        cur = SPECTRUM_FLOOR_DB;
      }
      this.smoothedDb[x] = cur;

      let peak = this.peakHoldDb[x];
      if (cur >= peak) {
        peak = cur;
        this.peakHoldAgeSec[x] = 0;
      } else {
        this.peakHoldAgeSec[x] += dt;
        if (this.peakHoldAgeSec[x] >= this.peakHoldSec) {
          peak = Math.max(SPECTRUM_FLOOR_DB, peak - peakStep);
          if (peak < cur) peak = cur;
          if (peak - SPECTRUM_FLOOR_DB < FLOOR_SNAP_DB) peak = SPECTRUM_FLOOR_DB;
        }
      }
      this.peakHoldDb[x] = peak;

      if (cur > SPECTRUM_FLOOR_DB || peak > SPECTRUM_FLOOR_DB) {
        allFloor = false;
      }
    }

    const wasFloor = this.atFloor;
    this.atFloor = allFloor;
    return !(wasFloor && allFloor);
  }
}
