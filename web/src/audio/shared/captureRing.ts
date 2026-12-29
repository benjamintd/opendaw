/** Capture ring SPSC operations (ADR 0003 §2.2.2): AudioWorklet writes, IO worker drains. */
import { CAPTURE_CAPACITY, CAPTURE_HEADER_WORDS, CAPTURE_MASK, Cap } from "./layout.ts";

/** Audio thread: frames that can still be written. */
export function captureSpace(ring: Int32Array): number {
  return CAPTURE_CAPACITY - ((ring[Cap.WritePos] - Atomics.load(ring, Cap.ReadPos)) | 0);
}

/**
 * Audio thread: appends `n` frames from planar `src` (left at `leftAt`, right at `rightAt`;
 * the right channel only when `channels === 2`). The caller has checked {@link captureSpace}.
 */
export function captureWrite(
  ring: Int32Array,
  samples: Float32Array,
  src: Float32Array,
  leftAt: number,
  rightAt: number,
  n: number,
  channels: number,
): void {
  const writePos = ring[Cap.WritePos];
  const idx = writePos & CAPTURE_MASK;
  const untilWrap = CAPTURE_CAPACITY - idx;
  const first = n < untilWrap ? n : untilWrap;
  const ch0 = CAPTURE_HEADER_WORDS;
  const ch1 = CAPTURE_HEADER_WORDS + CAPTURE_CAPACITY;
  for (let i = 0; i < first; i++) samples[ch0 + idx + i] = src[leftAt + i];
  for (let i = first; i < n; i++) samples[ch0 + i - first] = src[leftAt + i];
  if (channels === 2) {
    for (let i = 0; i < first; i++) samples[ch1 + idx + i] = src[rightAt + i];
    for (let i = first; i < n; i++) samples[ch1 + i - first] = src[rightAt + i];
  }
  Atomics.store(ring, Cap.WritePos, (writePos + n) | 0);
}

/** Audio thread: appends `n` silent frames, standing in for samples lost to an overrun. */
export function captureWriteSilence(ring: Int32Array, samples: Float32Array, n: number): void {
  const writePos = ring[Cap.WritePos];
  for (let i = 0; i < n; i++) {
    const idx = (writePos + i) & CAPTURE_MASK;
    samples[CAPTURE_HEADER_WORDS + idx] = 0;
    samples[CAPTURE_HEADER_WORDS + CAPTURE_CAPACITY + idx] = 0;
  }
  Atomics.store(ring, Cap.WritePos, (writePos + n) | 0);
}

/** IO worker: moves up to `max` frames out of the ring. Returns the frame count. */
export function captureRead(
  ring: Int32Array,
  samples: Float32Array,
  left: Float32Array,
  right: Float32Array | null,
  max: number,
): number {
  const readPos = ring[Cap.ReadPos];
  const n = Math.min(max, (Atomics.load(ring, Cap.WritePos) - readPos) | 0);
  if (n <= 0) return 0;
  const idx = readPos & CAPTURE_MASK;
  const first = Math.min(n, CAPTURE_CAPACITY - idx);
  const copy = (base: number, dst: Float32Array) => {
    dst.set(samples.subarray(base + idx, base + idx + first), 0);
    if (first < n) dst.set(samples.subarray(base, base + n - first), first);
  };
  copy(CAPTURE_HEADER_WORDS, left);
  if (right) copy(CAPTURE_HEADER_WORDS + CAPTURE_CAPACITY, right);
  Atomics.store(ring, Cap.ReadPos, (readPos + n) | 0);
  return n;
}
