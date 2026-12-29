/**
 * What the studio effects do to a signal, from the same formulas as `crates/daw-dsp/src`
 * ({limiter,gate,drive,modulation,utility,delay,auto_filter,tape}.rs). `fxDsp.test.ts` compares them with values
 * measured on the Rust nodes.
 */

import { biquadDb, highpass, onePoleLowpassDb, peaking, type Biquad } from "./dsp";

const SAMPLE_RATE = 48_000;

const dbToLinear = (db: number) => 10 ** (db / 20);

/** What the limiter stays below its ceiling. */
const LIMITER_SAFETY_DB = 0.1;

/** Output level for a steady input. */
export const limiterOutputDb = (p: { gain_db: number; ceiling_db: number }, inDb: number) =>
  Math.min(inDb + p.gain_db, p.ceiling_db - LIMITER_SAFETY_DB);

export const GATE_HYSTERESIS_DB = 3;

/** Gain for a steady input that comes from below. */
export const gateGainDb = (p: { threshold_db: number; range_db: number }, inDb: number) =>
  inDb >= p.threshold_db ? 0 : p.range_db;

// ─── drive.rs ────────────────────────────────────────────────────────────────

const clamp = (v: number, min: number, max: number) => Math.min(max, Math.max(min, v));

function soft(x: number): number {
  const u = clamp(x, -3, 3);
  return (u * (27 + u * u)) / (27 + 9 * u * u);
}

const TUBE_BIAS = 0.4;
const TUBE_REST = soft(TUBE_BIAS);

/** By the value of `model`. */
const SHAPES: ReadonlyArray<(u: number) => number> = [
  (u) => 2 * soft(u / 2),
  (u) => {
    const v = clamp(u, -1.5, 1.5);
    return v - (4 / 27) * v ** 3;
  },
  (u) => (soft(u + TUBE_BIAS) - TUBE_REST) / (1 - TUBE_REST ** 2),
  (u) => clamp(4 * u, -0.6, 1),
];

/** One sample through the shaper and the mix, before the filters and the output gain. */
export function driveSample(p: { model: number; drive_db: number; mix_pct: number }, x: number): number {
  const shape = SHAPES[clamp(Math.round(p.model), 0, SHAPES.length - 1)];
  const wet = shape(x * dbToLinear(p.drive_db)) * dbToLinear(-p.drive_db / 2);
  return x + (wet - x) * (p.mix_pct / 100);
}

function lowpass(freqHz: number, q: number): Biquad {
  const w0 = (2 * Math.PI * freqHz) / SAMPLE_RATE;
  const alpha = Math.sin(w0) / (2 * q);
  const a0 = 1 + alpha;
  const b1 = (1 - Math.cos(w0)) / a0;
  return { b0: b1 / 2, b1, b2: b1 / 2, a1: (-2 * Math.cos(w0)) / a0, a2: (1 - alpha) / a0 };
}

const DC_BLOCK_POLE = Math.exp((-2 * Math.PI * 10) / SAMPLE_RATE);
const CABINET = [highpass(80), peaking(2800, 5, 1.2), lowpass(4800, 0.5411961), lowpass(4800, 1.306563)];

/** What the DC blocker, the tone control and the cabinet do to the distorted signal. */
export function driveToneDb(p: { tone_hz: number; cab_sim: number }, freqHz: number): number {
  const w = (2 * Math.PI * freqHz) / SAMPLE_RATE;
  const dcBlock =
    (DC_BLOCK_POLE * 2 * Math.sin(w / 2)) / Math.hypot(1 - DC_BLOCK_POLE * Math.cos(w), DC_BLOCK_POLE * Math.sin(w));
  const cabinet = p.cab_sim >= 0.5 ? CABINET.reduce((db, stage) => db + biquadDb(stage, freqHz), 0) : 0;
  return 20 * Math.log10(dcBlock) + onePoleLowpassDb(p.tone_hz, freqHz) + cabinet;
}

// ─── modulation.rs ───────────────────────────────────────────────────────────

export const TREMOLO = 2;
const FLANGER = 1;

/** Delay in ms, or the gain of the tremolo, `sec` after the start. The right LFO is a quarter ahead. */
export function modAt(p: { mode: number; rate_hz: number; depth_pct: number }, sec: number, channel: "l" | "r"): number {
  const mode = Math.round(p.mode);
  const depth = p.depth_pct / 100;
  const quarter = channel === "r" && mode !== TREMOLO ? 0.25 : 0;
  const lfo = Math.sin(2 * Math.PI * (p.rate_hz * sec + quarter));
  if (mode === TREMOLO) return 1 - (depth / 2) * (1 - lfo);
  return mode === FLANGER ? 0.5 + 3 * depth * (1 + lfo) : 14 + 7 * depth * lfo;
}

/** The highest value of `modAt`, by the value of `mode`. */
export const MOD_MAX = [21, 6.5, 1] as const;

// ─── utility.rs ──────────────────────────────────────────────────────────────

/** The mono bass is off below this. */
export const MIN_MONO_BELOW_HZ = 10;

/** Gain of the side signal: 0 is mono, 1 leaves the stereo image alone. */
export function utilitySideGain(p: { width_pct: number; mono_below_hz: number }, freqHz: number): number {
  const filterDb = p.mono_below_hz < MIN_MONO_BELOW_HZ ? 0 : biquadDb(highpass(p.mono_below_hz), freqHz);
  return (p.width_pct / 100) * dbToLinear(filterDb);
}

// ─── delay.rs, and the sync of modulation.rs ─────────────────────────────────

/** Length in quarter notes, by the value of `sync`. */
const SYNC_BEATS = [null, 1, 0.5, 0.75, 0.25] as const;
const MAX_DELAY_MS = 2000;

const syncBeats = (sync: number) => SYNC_BEATS[clamp(Math.round(sync), 0, SYNC_BEATS.length - 1)];

/** `null` while the time is free. A note that is too long for the delay is halved until it fits. */
export function syncedDelayMs(sync: number, bpm: number): number | null {
  const beats = syncBeats(sync);
  if (beats === null) return null;
  let ms = (beats * 60_000) / bpm;
  while (ms > MAX_DELAY_MS) ms /= 2;
  return ms;
}

/** `null` while the rate is free. */
export function syncedRateHz(sync: number, bpm: number): number | null {
  const beats = syncBeats(sync);
  return beats === null ? null : bpm / (60 * beats);
}

// ─── auto_filter.rs ──────────────────────────────────────────────────────────

const FLAT_Q = Math.SQRT1_2;
const MAX_Q = 12;
const LFO_OCTAVES = 3;
const ENV_OCTAVES = 5;

export const filterQ = (resonancePct: number) => FLAT_Q * (MAX_Q / FLAT_Q) ** (resonancePct / 100);

/** Inverse of `filterQ`. */
export const filterResonancePct = (q: number) => (100 * Math.log(q / FLAT_Q)) / Math.log(MAX_Q / FLAT_Q);

/** Where the LFO (-1 to 1) and the envelope (0 to 1) take the cutoff. */
export function sweptCutoffHz(
  p: { cutoff_hz: number; lfo_depth_pct: number; env_amount_pct: number },
  lfo: number,
  envelope: number,
): number {
  const octaves = (lfo * p.lfo_depth_pct * LFO_OCTAVES + envelope * p.env_amount_pct * ENV_OCTAVES) / 100;
  return clamp(p.cutoff_hz * 2 ** octaves, 20, 20_000);
}

const warp = (hz: number) => Math.tan(Math.PI * Math.min(hz / SAMPLE_RATE, 0.49));

/** Gain of the state-variable filter in dB. `mode` is low-pass, band-pass, high-pass or notch. */
export function filterResponseDb(
  p: { mode: number; cutoff_hz: number; resonance_pct: number; mix_pct: number },
  freqHz: number,
): number {
  return svfDb(p.mode, p.cutoff_hz, 1 / filterQ(p.resonance_pct), p.mix_pct / 100, freqHz);
}

function svfDb(mode: number, cutoffHz: number, damping: number, mix: number, freqHz: number): number {
  const w = warp(freqHz) / warp(cutoffHz);
  // Over 1 - w^2 + j*damping*w, which is what `low` divides by.
  const [re, im] = [
    [1, 0],
    [0, damping * w],
    [-w * w, 0],
    [1 - w * w, 0],
  ][clamp(Math.round(mode), 0, 3)];
  const [dRe, dIm] = [1 - w * w, damping * w];
  const above = Math.hypot(dRe + (re - dRe) * mix, dIm + (im - dIm) * mix);
  return 20 * Math.log10(Math.max(1e-7, above / Math.hypot(dRe, dIm)));
}

// ─── tape.rs ─────────────────────────────────────────────────────────────────

/** One sample through the saturation and the mix. */
export function tapeSample(p: { drive_db: number; mix_pct: number }, x: number): number {
  const wet = soft(x * dbToLinear(p.drive_db)) * dbToLinear(-p.drive_db / 2);
  return x + (wet - x) * (p.mix_pct / 100);
}

export const tapeToneDb = (toneHz: number, freqHz: number) => svfDb(0, toneHz, Math.SQRT2, 1, freqHz);

/** `[Hz, share]`. */
const WOW = [[0.5, 0.7], [0.83, 0.3]] as const;
const FLUTTER = [[6.7, 0.6], [10.9, 0.4]] as const;
const WOW_SWING_MS = 7;
const FLUTTER_SWING_MS = 0.25;

const sum = (parts: readonly (readonly [number, number])[], of: (hz: number) => number) =>
  parts.reduce((total, [hz, share]) => total + share * of(hz), 0);

/** How far behind the tape is, `sec` after the start. */
export function tapeDelayMs(p: { wow_pct: number; flutter_pct: number }, sec: number): number {
  const wow = (p.wow_pct / 100) * WOW_SWING_MS;
  const flutter = (p.flutter_pct / 100) * FLUTTER_SWING_MS;
  const sway = (hz: number) => 1 + Math.sin(2 * Math.PI * hz * sec);
  const spare = Math.min(1, (4 * (wow + flutter) * SAMPLE_RATE) / 1000);
  return wow * sum(WOW, sway) + flutter * sum(FLUTTER, sway) + (spare * 1000) / SAMPLE_RATE;
}

/** What that does to the pitch. */
export function tapePitchCents(p: { wow_pct: number; flutter_pct: number }, sec: number): number {
  const slope = (hz: number) => 2 * Math.PI * hz * Math.cos(2 * Math.PI * hz * sec);
  const msPerSec =
    (p.wow_pct / 100) * WOW_SWING_MS * sum(WOW, slope) + (p.flutter_pct / 100) * FLUTTER_SWING_MS * sum(FLUTTER, slope);
  return 1200 * Math.log2(1 - msPerSec / 1000);
}
