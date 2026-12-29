/**
 * Tuner ring (PRD 0014 §2.1): the AudioWorklet writes the armed input, the IO worker looks at
 * the newest samples. The writer never waits: a reader that falls behind just misses audio.
 */
import { QUANTUM, TUNER_HEADER_WORDS, TUNER_MASK, Tun } from "./layout.ts";

/** Audio thread: appends one quantum from `src[at..]`. */
export function tunerWrite(ring: Int32Array, samples: Float32Array, src: Float32Array, at: number): void {
  const writePos = ring[Tun.WritePos];
  // The capacity is a multiple of the quantum, so one quantum never wraps.
  const to = TUNER_HEADER_WORDS + (writePos & TUNER_MASK);
  for (let i = 0; i < QUANTUM; i++) samples[to + i] = src[at + i];
  Atomics.store(ring, Tun.WritePos, (writePos + QUANTUM) | 0);
}

/** IO worker: copies the `out.length` samples before `writePos`. */
export function tunerRead(samples: Float32Array, writePos: number, out: Float32Array): void {
  const from = writePos - out.length;
  for (let i = 0; i < out.length; i++) out[i] = samples[TUNER_HEADER_WORDS + ((from + i) & TUNER_MASK)];
}
