/** Round-trip-latency measurement (ADR 0003 §2.3). */
import { MAX_RTL_SAMPLES } from "../../contracts/types.ts";

export const MIN_LOOPBACK_SNR = 5.0;
export const CHIRP_SAMPLES = 4_096;
/** Frames captured from the first chirp sample: the longest latency plus the whole chirp. */
export const LOOPBACK_CAPTURE_SAMPLES = MAX_RTL_SAMPLES + CHIRP_SAMPLES;

const SAMPLE_RATE_HZ = 48_000;
const CHIRP_START_HZ = 300;
const CHIRP_END_HZ = 8_000;
const CHIRP_PEAK = 0.5;
/** Below this the input is unplugged or muted, whatever its correlation looks like. */
const MIN_INPUT_RMS = 1e-5;
/**
 * Fraction of the matched window's energy the chirp must explain. The maximum of 24_001 noise
 * lags sits near 4.5 sigma, so SNR alone would accept an unplugged input about once in 100 runs,
 * and a tone or beep in the room far more often.
 */
const MIN_MATCH = 0.1;

/** Hann-windowed linear sweep. */
export function generateChirp(): Float32Array<ArrayBuffer> {
  const out = new Float32Array(CHIRP_SAMPLES);
  const durationS = CHIRP_SAMPLES / SAMPLE_RATE_HZ;
  const rate = (CHIRP_END_HZ - CHIRP_START_HZ) / durationS;
  for (let i = 0; i < CHIRP_SAMPLES; i++) {
    const t = i / SAMPLE_RATE_HZ;
    const window = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (CHIRP_SAMPLES - 1));
    out[i] = CHIRP_PEAK * window * Math.sin(2 * Math.PI * (CHIRP_START_HZ * t + 0.5 * rate * t * t));
  }
  return out;
}

export type LoopbackResult =
  | { ok: true; rtlSamples: number; snrRatio: number }
  | { ok: false; reason: string };

/** Cross-correlates the capture with the chirp over lags `0..=MAX_RTL_SAMPLES`. */
export function measureLoopback(captured: Float32Array, chirp: Float32Array): LoopbackResult {
  const maxLag = Math.min(MAX_RTL_SAMPLES, captured.length - chirp.length);
  if (maxLag < 0) return { ok: false, reason: "Loopback recording too short" };

  let energy = 0;
  for (const x of captured) energy += x * x;
  if (!(Math.sqrt(energy / captured.length) >= MIN_INPUT_RMS)) {
    return { ok: false, reason: "No input signal" };
  }

  const corr = new Float64Array(maxLag + 1);
  let peakLag = 0;
  for (let lag = 0; lag <= maxLag; lag++) {
    let sum = 0;
    for (let i = 0; i < chirp.length; i++) sum += captured[lag + i] * chirp[i];
    corr[lag] = Math.abs(sum);
    if (corr[lag] > corr[peakLag]) peakLag = lag;
  }

  // Noise is the correlation away from the main lobe and its near sidelobes.
  const guard = chirp.length / 8;
  let noise = 0;
  let count = 0;
  for (let lag = 0; lag <= maxLag; lag++) {
    if (Math.abs(lag - peakLag) <= guard) continue;
    noise += corr[lag] * corr[lag];
    count++;
  }
  const peak = corr[peakLag];
  const noiseRms = count > 0 ? Math.sqrt(noise / count) : 0;
  // A noiseless digital loopback has no floor; report a large finite ratio.
  const snrRatio = Math.min(1e6, peak / Math.max(noiseRms, peak * 1e-6));

  let chirpEnergy = 0;
  let windowEnergy = 0;
  for (let i = 0; i < chirp.length; i++) {
    chirpEnergy += chirp[i] * chirp[i];
    windowEnergy += captured[peakLag + i] * captured[peakLag + i];
  }
  const match = peak / Math.sqrt(chirpEnergy * windowEnergy);

  if (!(snrRatio >= MIN_LOOPBACK_SNR)) return { ok: false, reason: `Loopback SNR ${snrRatio.toFixed(1)} too low` };
  if (!(match >= MIN_MATCH)) return { ok: false, reason: "Loopback signal not detected" };
  return { ok: true, rtlSamples: peakLag, snrRatio };
}

/** Uncalibrated estimate. Safari has no `outputLatency`; Firefox may report `NaN`. */
export function baselineRtlSamples(ctx: { baseLatency?: number; outputLatency?: number }): number {
  const samples = Math.round(((ctx.baseLatency || 0) + (ctx.outputLatency || 0)) * SAMPLE_RATE_HZ);
  return Math.min(MAX_RTL_SAMPLES, Math.max(0, samples));
}
