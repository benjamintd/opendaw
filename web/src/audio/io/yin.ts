/** YIN pitch estimation (de Cheveigné & Kawahara, 2002) for the tuner. */

/** Samples per estimate. The lowest detectable pitch is `sampleRate / 2048`: 23.4 Hz at 48 kHz. */
export const YIN_WINDOW = 4_096;
const HALF = YIN_WINDOW / 2;
/** Normalized difference below which a period counts as found. */
const MAX_DIFFERENCE = 0.15;
/** -55 dBFS. */
const MIN_RMS = 10 ** (-55 / 20);

/** The fundamental of `x` (`YIN_WINDOW` samples) in Hz, or `null` for silence and noise. */
export function estimatePitchHz(x: Float32Array, sampleRateHz: number): number | null {
  let mean = 0;
  for (let i = 0; i < YIN_WINDOW; i++) mean += x[i];
  mean /= YIN_WINDOW;
  let power = 0;
  for (let i = 0; i < YIN_WINDOW; i++) power += (x[i] - mean) ** 2;
  // Negated so that NaN input is silence too.
  if (!(Math.sqrt(power / YIN_WINDOW) >= MIN_RMS)) return null;

  let sum = 0;
  let before = 0;
  let here = difference(x, 1);
  let normalizedBefore = 1;
  for (let tau = 1; tau < HALF; tau++) {
    sum += here;
    const normalized = sum > 0 ? (here * tau) / sum : 1;
    const after = difference(x, tau + 1);
    // The first dip below the threshold, at its lowest point. Later dips are its multiples.
    const normalizedAfter = (after * (tau + 1)) / (sum + after);
    if (normalized < MAX_DIFFERENCE && normalized <= normalizedBefore && normalized <= normalizedAfter) {
      return sampleRateHz / (tau + parabolaOffset(before, here, after));
    }
    normalizedBefore = normalized;
    before = here;
    here = after;
  }
  return null;
}

function difference(x: Float32Array, tau: number): number {
  let sum = 0;
  for (let i = 0; i < HALF; i++) {
    const d = x[i] - x[i + tau];
    sum += d * d;
  }
  return sum;
}

/** Where, in -1..=1 around the middle point, the parabola through three points is lowest. */
function parabolaOffset(before: number, here: number, after: number): number {
  const curvature = before - 2 * here + after;
  if (!(curvature > 0)) return 0;
  return Math.min(1, Math.max(-1, (before - after) / (2 * curvature)));
}
