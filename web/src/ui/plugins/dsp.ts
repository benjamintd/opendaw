/**
 * What the built-in plugins do to a signal, from the same formulas as `crates/daw-dsp/src`
 * ({eq4,comp,delay,reverb}.rs). `dsp.test.ts` compares them with values measured on the Rust nodes.
 */

const SAMPLE_RATE = 48_000;

const dbToLinear = (db: number) => 10 ** (db / 20);
/** Floored like `linear_to_db` in math.rs. */
const linearToDb = (v: number) => (v <= 1e-10 ? -200 : 20 * Math.log10(v));

// ─── eq4.rs ──────────────────────────────────────────────────────────────────

export interface Biquad {
  b0: number;
  b1: number;
  b2: number;
  a1: number;
  a2: number;
}

const MIN_GAIN_DB = 1e-5;
const UNITY: Biquad = { b0: 1, b1: 0, b2: 0, a1: 0, a2: 0 };

function normalized(b0: number, b1: number, b2: number, a0: number, a1: number, a2: number): Biquad {
  return { b0: b0 / a0, b1: b1 / a0, b2: b2 / a0, a1: a1 / a0, a2: a2 / a0 };
}

export function highpass(freqHz: number): Biquad {
  const w0 = (2 * Math.PI * freqHz) / SAMPLE_RATE;
  const cos = Math.cos(w0);
  const alpha = Math.sin(w0) * Math.SQRT1_2;
  return normalized((1 + cos) / 2, -(1 + cos), (1 + cos) / 2, 1 + alpha, -2 * cos, 1 - alpha);
}

/** `side` is +1 for the low shelf and -1 for the high shelf, which mirror each other. */
function shelf(freqHz: number, gainDb: number, side: 1 | -1): Biquad {
  if (Math.abs(gainDb) < MIN_GAIN_DB) return UNITY;
  const a = 10 ** (gainDb / 40);
  const w0 = (2 * Math.PI * freqHz) / SAMPLE_RATE;
  const cos = side * Math.cos(w0);
  const slope = 2 * Math.sqrt(a) * Math.sin(w0) * Math.SQRT1_2;
  return normalized(
    a * (a + 1 - (a - 1) * cos + slope),
    side * 2 * a * (a - 1 - (a + 1) * cos),
    a * (a + 1 - (a - 1) * cos - slope),
    a + 1 + (a - 1) * cos + slope,
    side * -2 * (a - 1 + (a + 1) * cos),
    a + 1 + (a - 1) * cos - slope,
  );
}

export const lowShelf = (freqHz: number, gainDb: number) => shelf(freqHz, gainDb, 1);
export const highShelf = (freqHz: number, gainDb: number) => shelf(freqHz, gainDb, -1);

export function peaking(freqHz: number, gainDb: number, q: number): Biquad {
  if (Math.abs(gainDb) < MIN_GAIN_DB) return UNITY;
  const a = 10 ** (gainDb / 40);
  const w0 = (2 * Math.PI * freqHz) / SAMPLE_RATE;
  const cos = Math.cos(w0);
  const alpha = Math.sin(w0) / (2 * q);
  return normalized(1 + alpha * a, -2 * cos, 1 - alpha * a, 1 + alpha / a, -2 * cos, 1 - alpha / a);
}

export function biquadDb(c: Biquad, freqHz: number): number {
  const w = (2 * Math.PI * freqHz) / SAMPLE_RATE;
  const cos1 = Math.cos(w);
  const sin1 = Math.sin(w);
  const cos2 = Math.cos(2 * w);
  const sin2 = Math.sin(2 * w);
  const num = Math.hypot(c.b0 + c.b1 * cos1 + c.b2 * cos2, c.b1 * sin1 + c.b2 * sin2);
  const den = Math.hypot(1 + c.a1 * cos1 + c.a2 * cos2, c.a1 * sin1 + c.a2 * sin2);
  return linearToDb(num / den);
}

export interface Eq4Params {
  hpf_enabled: number;
  hpf_hz: number;
  low_freq_hz: number;
  low_gain_db: number;
  mid_freq_hz: number;
  mid_gain_db: number;
  mid_q: number;
  high_freq_hz: number;
  high_gain_db: number;
}

export function eq4Stages(p: Eq4Params): Biquad[] {
  return [
    p.hpf_enabled >= 0.5 ? highpass(p.hpf_hz) : UNITY,
    lowShelf(p.low_freq_hz, p.low_gain_db),
    peaking(p.mid_freq_hz, p.mid_gain_db, p.mid_q),
    highShelf(p.high_freq_hz, p.high_gain_db),
  ].filter((stage) => stage !== UNITY);
}

export const cascadeDb = (stages: readonly Biquad[], freqHz: number) =>
  stages.reduce((db, stage) => db + biquadDb(stage, freqHz), 0);

// ─── comp.rs ─────────────────────────────────────────────────────────────────

export interface CompParams {
  threshold_db: number;
  ratio: number;
  knee_db: number;
  makeup_db: number;
  mix_pct: number;
}

/** How far the detector counts the input as over the threshold, soft knee included. */
export function compOverDb(p: Pick<CompParams, "threshold_db" | "knee_db">, inDb: number): number {
  const diff = inDb - p.threshold_db;
  const half = p.knee_db / 2;
  if (p.knee_db <= 1e-4 || diff >= half) return Math.max(0, diff);
  return diff <= -half ? 0 : (diff + half) ** 2 / (2 * p.knee_db);
}

/** Output level for a steady input, once attack and release have settled. */
export function compOutputDb(p: CompParams, inDb: number): number {
  const wet = dbToLinear(p.makeup_db - compOverDb(p, inDb) * (1 - 1 / p.ratio));
  const mix = p.mix_pct / 100;
  return inDb + linearToDb(1 - mix + mix * wet);
}

// ─── delay.rs ────────────────────────────────────────────────────────────────

/** Level of the nth echo (from 1) below the high cut, which only the feedback path goes through. */
export function delayTapDb(p: { feedback_pct: number; mix_pct: number }, n: number): number {
  return linearToDb((p.mix_pct / 100) * (p.feedback_pct / 100) ** (n - 1));
}

// ─── reverb.rs ───────────────────────────────────────────────────────────────

const FDN_DELAY_LENGTHS = [1117, 1361, 1627, 1933, 2267, 2609, 2953, 3299];
const FDN_MEAN_DELAY_SEC = FDN_DELAY_LENGTHS.reduce((a, b) => a + b, 0) / FDN_DELAY_LENGTHS.length / SAMPLE_RATE;
/** The wet signal starts when the shortest line comes round. */
export const REVERB_FIRST_ECHO_SEC = FDN_DELAY_LENGTHS[0] / SAMPLE_RATE;

export function roomSizeToRt60Sec(roomSizePct: number): number {
  const norm = Math.min(1, Math.max(0, (roomSizePct - 5) / 95));
  return 0.2 + 4.8 * norm * norm;
}

export function rt60SecToRoomSize(rt60Sec: number): number {
  return 5 + 95 * Math.sqrt(Math.min(1, Math.max(0, (rt60Sec - 0.2) / 4.8)));
}

export function onePoleLowpassDb(cutoffHz: number, freqHz: number): number {
  const alpha = 1 - Math.exp((-2 * Math.PI * cutoffHz) / SAMPLE_RATE);
  const w = (2 * Math.PI * freqHz) / SAMPLE_RATE;
  return linearToDb(alpha / Math.hypot(1 - (1 - alpha) * Math.cos(w), (1 - alpha) * Math.sin(w)));
}

/**
 * Decay time at `freqHz`. Every trip through a line loses the damping filter's attenuation on top of
 * the RT60 gain; the lines differ in length, so the average trip stands for all of them.
 */
export function reverbRt60AtSec(p: { room_size_pct: number; damping_hz: number }, freqHz: number): number {
  const dbPerSec =
    60 / roomSizeToRt60Sec(p.room_size_pct) - onePoleLowpassDb(p.damping_hz, freqHz) / FDN_MEAN_DELAY_SEC;
  return 60 / dbPerSec;
}
