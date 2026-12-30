/**
 * Spectrum analysis tap ring (PRD 0022 §2): lock-free SPSC ring buffer carrying simultaneous
 * pre- and post-FX stereo samples from the AudioWorklet to the main thread.
 *
 * Follows the `tunerRing.ts` pattern: zero BigInt and zero heap allocations in the audio thread.
 * The writer never blocks; a slow UI frame simply reads the newest window ending at `WritePos`.
 */
import type { SpectrumTapReader } from "../../contracts/types.ts";
import {
  QUANTUM,
  SPECTRUM_CAPACITY,
  SPECTRUM_HEADER_WORDS,
  SPECTRUM_MASK,
  Spec,
} from "./layout.ts";

const PLANE_PRE_L = 0;
const PLANE_PRE_R = 1;
const PLANE_POST_L = 2;
const PLANE_POST_R = 3;

/** Audio thread: resets the valid sample window when the tapped plugin changes or clears. */
export function spectrumReset(ring: Int32Array): void {
  const writePos = ring[Spec.WritePos];
  Atomics.store(ring, Spec.OriginPos, writePos);
  Atomics.store(ring, Spec.HasPre, 0);
  Atomics.store(ring, Spec.Epoch, (ring[Spec.Epoch] + 1) | 0);
}

/**
 * Audio thread: appends one 128-frame stereo pre/post quantum from WASM staging memory.
 * `src` holds four consecutive 128-sample planes starting at `at`: preL, preR, postL, postR.
 */
export function spectrumWrite(
  ring: Int32Array,
  samples: Float32Array,
  src: Float32Array,
  at: number,
  hasPre: number,
): void {
  const writePos = ring[Spec.WritePos];
  // Capacity is a power-of-two multiple of QUANTUM, so a 128-frame write never wraps.
  const off = writePos & SPECTRUM_MASK;
  const preL = SPECTRUM_HEADER_WORDS + off;
  const preR = SPECTRUM_HEADER_WORDS + SPECTRUM_CAPACITY + off;
  const postL = SPECTRUM_HEADER_WORDS + 2 * SPECTRUM_CAPACITY + off;
  const postR = SPECTRUM_HEADER_WORDS + 3 * SPECTRUM_CAPACITY + off;
  if (hasPre !== 0) {
    for (let i = 0; i < QUANTUM; i++) {
      samples[preL + i] = src[at + i];
      samples[preR + i] = src[at + QUANTUM + i];
    }
  }
  for (let i = 0; i < QUANTUM; i++) {
    samples[postL + i] = src[at + 2 * QUANTUM + i];
    samples[postR + i] = src[at + 3 * QUANTUM + i];
  }
  Atomics.store(ring, Spec.HasPre, hasPre);
  Atomics.store(ring, Spec.WritePos, (writePos + QUANTUM) | 0);
}

/** Main thread: copies the newest `out.length` samples from one planar channel ring into `out`. */
export function spectrumReadChannel(
  samples: Float32Array,
  writePos: number,
  originPos: number,
  planeIndex: number,
  out: Float32Array,
): number {
  const n = out.length;
  const available = Math.max(0, Math.min(SPECTRUM_CAPACITY, (writePos - originPos) | 0));
  const valid = Math.min(n, available);
  const pad = n - valid;
  for (let i = 0; i < pad; i++) out[i] = 0;
  const base = SPECTRUM_HEADER_WORDS + planeIndex * SPECTRUM_CAPACITY;
  const from = writePos - valid;
  for (let i = 0; i < valid; i++) {
    out[pad + i] = samples[base + ((from + i) & SPECTRUM_MASK)];
  }
  return valid;
}

/** Main thread: copies newest stereo frames for `"pre"` or `"post"` into `outL`/`outR` (zero alloc). */
export function spectrumReadStereo(
  samples: Float32Array,
  writePos: number,
  originPos: number,
  stage: "pre" | "post",
  outL: Float32Array,
  outR: Float32Array,
): number {
  const planeL = stage === "pre" ? PLANE_PRE_L : PLANE_POST_L;
  const planeR = stage === "pre" ? PLANE_PRE_R : PLANE_POST_R;
  const n = Math.min(outL.length, outR.length);
  const available = Math.max(0, Math.min(SPECTRUM_CAPACITY, (writePos - originPos) | 0));
  const valid = Math.min(n, available);
  const pad = n - valid;
  for (let i = 0; i < pad; i++) {
    outL[i] = 0;
    outR[i] = 0;
  }
  const baseL = SPECTRUM_HEADER_WORDS + planeL * SPECTRUM_CAPACITY;
  const baseR = SPECTRUM_HEADER_WORDS + planeR * SPECTRUM_CAPACITY;
  const from = writePos - valid;
  for (let i = 0; i < valid; i++) {
    const idx = (from + i) & SPECTRUM_MASK;
    outL[pad + i] = samples[baseL + idx];
    outR[pad + i] = samples[baseR + idx];
  }
  return valid;
}

/** Main thread: copies newest mono-summed `(L + R) * 0.5` samples for `"pre"` or `"post"` into `out` (zero alloc). */
export function spectrumReadMono(
  samples: Float32Array,
  writePos: number,
  originPos: number,
  stage: "pre" | "post",
  out: Float32Array,
): number {
  const planeL = stage === "pre" ? PLANE_PRE_L : PLANE_POST_L;
  const planeR = stage === "pre" ? PLANE_PRE_R : PLANE_POST_R;
  const n = out.length;
  const available = Math.max(0, Math.min(SPECTRUM_CAPACITY, (writePos - originPos) | 0));
  const valid = Math.min(n, available);
  const pad = n - valid;
  for (let i = 0; i < pad; i++) out[i] = 0;
  const baseL = SPECTRUM_HEADER_WORDS + planeL * SPECTRUM_CAPACITY;
  const baseR = SPECTRUM_HEADER_WORDS + planeR * SPECTRUM_CAPACITY;
  const from = writePos - valid;
  for (let i = 0; i < valid; i++) {
    const idx = (from + i) & SPECTRUM_MASK;
    out[pad + i] = 0.5 * (samples[baseL + idx] + samples[baseR + idx]);
  }
  return valid;
}

/** Creates a reusable zero-allocation {@link SpectrumTapReader} backed by `sab`. */
export function createSpectrumTapReader(sab: SharedArrayBuffer, sampleRateHz: number): SpectrumTapReader {
  const ring = new Int32Array(sab);
  const samples = new Float32Array(sab);
  return {
    sampleRateHz,
    writePos: () => Atomics.load(ring, Spec.WritePos),
    epoch: () => Atomics.load(ring, Spec.Epoch),
    hasPre: () => Atomics.load(ring, Spec.HasPre) !== 0,
    readMono: (stage, out) => {
      const writePos = Atomics.load(ring, Spec.WritePos);
      const originPos = Atomics.load(ring, Spec.OriginPos);
      if (stage === "pre" && Atomics.load(ring, Spec.HasPre) === 0) {
        out.fill(0);
        return 0;
      }
      return spectrumReadMono(samples, writePos, originPos, stage, out);
    },
    readStereo: (stage, outL, outR) => {
      const writePos = Atomics.load(ring, Spec.WritePos);
      const originPos = Atomics.load(ring, Spec.OriginPos);
      if (stage === "pre" && Atomics.load(ring, Spec.HasPre) === 0) {
        outL.fill(0);
        outR.fill(0);
        return 0;
      }
      return spectrumReadStereo(samples, writePos, originPos, stage, outL, outR);
    },
  };
}
