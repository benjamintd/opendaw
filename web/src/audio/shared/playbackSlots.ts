/**
 * Playback slot SPSC protocol (ADR 0003 §2.2.1): the IO worker produces, the AudioWorklet
 * consumes.
 *
 * Position in a slot's stream = `playback_clock - origin_clock`, so a stream stays contiguous
 * across loop wraps. All position arithmetic is wrapping `i32`.
 */
import {
  MAX_STREAMING_VOICES,
  QUANTUM,
  SLOT_CAPACITY,
  SLOT_HEADER_WORDS,
  SLOT_MASK,
  SLOT_WORDS,
  Slot,
  Tel,
} from "./layout.ts";

// ─── Consumer (audio thread: no allocation) ──────────────────────────────────

export const Voice = { Inactive: 0, Active: 1, Underrun: 2 } as const;

/** Acknowledges a pending quiesce. Must run every quantum, playing or not. */
export function ackEpoch(slots: Int32Array, slot: number): boolean {
  const h = slot * SLOT_WORDS;
  const epoch = Atomics.load(slots, h + Slot.Epoch);
  if ((epoch & 1) === 0) return true;
  if (Atomics.load(slots, h + Slot.AckEpoch) !== epoch) Atomics.store(slots, h + Slot.AckEpoch, epoch);
  return false;
}

/**
 * Copies one quantum of `slot` into planar staging (`dst[at..at+128]` left, then right) and
 * writes the `VOICE_META` words at `metaAt`. The caller has already seen an even epoch.
 */
export function consumeSlot(
  slots: Int32Array,
  samples: Float32Array,
  slot: number,
  playbackClock: number,
  mapSeq: number,
  dst: Float32Array,
  at: number,
  meta: Int32Array,
  metaAt: number,
): number {
  const h = slot * SLOT_WORDS;
  meta[metaAt] = 0;
  if (slots[h + Slot.MapSeq] !== mapSeq) return Voice.Inactive;

  const needed = (playbackClock - slots[h + Slot.OriginClock]) | 0;
  if (needed <= -QUANTUM) return Voice.Inactive;

  // Load order matters: the producer publishes `stream_end_pos` before the final `write_pos`.
  const writePos = Atomics.load(slots, h + Slot.WritePos);
  const streamEnd = Atomics.load(slots, h + Slot.StreamEndPos);

  const lead = needed < 0 ? -needed : 0;
  const start = needed < 0 ? 0 : needed;
  let end = (needed + QUANTUM) | 0;
  if (streamEnd >= 0 && end > streamEnd) end = streamEnd;
  const n = (end - start) | 0;
  if (n <= 0) return Voice.Inactive;

  if (((writePos - end) | 0) < 0) {
    slots[h + Slot.UnderrunCount] = (slots[h + Slot.UnderrunCount] + 1) | 0;
    // Discard whatever arrived late so the track never drifts behind the clock.
    Atomics.store(slots, h + Slot.ReadPos, writePos);
    return Voice.Underrun;
  }

  const right = at + QUANTUM;
  for (let i = 0; i < lead; i++) {
    dst[at + i] = 0;
    dst[right + i] = 0;
  }
  const ch0 = h + SLOT_HEADER_WORDS;
  const ch1 = slots[h + Slot.Channels] === 2 ? ch0 + SLOT_CAPACITY : ch0;
  const idx = start & SLOT_MASK;
  const untilWrap = SLOT_CAPACITY - idx;
  const first = n < untilWrap ? n : untilWrap;
  for (let i = 0; i < first; i++) {
    dst[at + lead + i] = samples[ch0 + idx + i];
    dst[right + lead + i] = samples[ch1 + idx + i];
  }
  for (let i = first; i < n; i++) {
    dst[at + lead + i] = samples[ch0 + i - first];
    dst[right + lead + i] = samples[ch1 + i - first];
  }
  for (let i = lead + n; i < QUANTUM; i++) {
    dst[at + i] = 0;
    dst[right + i] = 0;
  }
  Atomics.store(slots, h + Slot.ReadPos, end);

  meta[metaAt + 1] = slots[h + Slot.ClipId];
  meta[metaAt + 2] = slots[h + Slot.ClipId + 1];
  meta[metaAt + 3] = slots[h + Slot.ClipId + 2];
  meta[metaAt + 4] = slots[h + Slot.ClipId + 3];
  meta[metaAt + 5] = lead;
  meta[metaAt + 6] = lead + n;
  meta[metaAt] = 1;
  return Voice.Active;
}

// ─── Producer (IO worker) ────────────────────────────────────────────────────

export interface SlotBinding {
  originClock: number;
  channels: 1 | 2;
  clipIdWords: Int32Array;
  mapSeq: number;
}

/** Upper bound on one quiesce; a live AudioWorklet acknowledges within two quanta. */
const MAX_QUIESCE_SLEEPS = 500;

export class SlotProducer {
  readonly slots: Int32Array;
  readonly samples: Float32Array;
  readonly telemetry: Int32Array;
  readonly sleep1ms: () => void;

  constructor(playback: SharedArrayBuffer, telemetry: SharedArrayBuffer, sleep1ms?: () => void) {
    this.slots = new Int32Array(playback);
    this.samples = new Float32Array(playback);
    this.telemetry = new Int32Array(telemetry);
    this.sleep1ms = sleep1ms ?? (() => void Atomics.wait(this.telemetry, Tel.SleepWord, 0, 1));
  }

  /**
   * Odd-epoch handshake. Until this returns `true` nothing else in the slots may be touched.
   *
   * The odd epoch is stored before `worklet_running` is loaded, and the AudioWorklet stores
   * `worklet_running` before it loads epochs, so a worklet that is just starting either sees
   * the odd epoch or is seen running.
   */
  quiesce(slotIndices: readonly number[]): boolean {
    for (const s of slotIndices) {
      const at = s * SLOT_WORDS + Slot.Epoch;
      const epoch = Atomics.load(this.slots, at);
      if ((epoch & 1) === 0) Atomics.store(this.slots, at, (epoch + 1) | 0);
    }
    for (let sleeps = 0; ; sleeps++) {
      if (Atomics.load(this.telemetry, Tel.WorkletRunning) === 0) return true;
      if (slotIndices.every((s) => this.isAcked(s))) return true;
      if (sleeps >= MAX_QUIESCE_SLEEPS) return false;
      this.sleep1ms();
    }
  }

  private isAcked(slot: number): boolean {
    const h = slot * SLOT_WORDS;
    return (
      Atomics.load(this.slots, h + Slot.AckEpoch) === Atomics.load(this.slots, h + Slot.Epoch)
    );
  }

  /** Resets a quiesced slot's stream. The slot stays invisible until {@link ready}. */
  bind(slot: number, binding: SlotBinding): void {
    const h = slot * SLOT_WORDS;
    this.assertQuiesced(slot);
    this.slots[h + Slot.WritePos] = 0;
    this.slots[h + Slot.ReadPos] = 0;
    this.slots[h + Slot.OriginClock] = binding.originClock | 0;
    this.slots[h + Slot.Channels] = binding.channels;
    this.slots.set(binding.clipIdWords, h + Slot.ClipId);
    this.slots[h + Slot.StreamEndPos] = -1;
    this.slots[h + Slot.MapSeq] = binding.mapSeq;
  }

  /** Leaves a quiesced slot bound to nothing: no map ever has sequence `-1`. */
  unbind(slot: number): void {
    this.assertQuiesced(slot);
    this.slots[slot * SLOT_WORDS + Slot.MapSeq] = -1;
  }

  ready(slot: number): void {
    this.assertQuiesced(slot);
    Atomics.add(this.slots, slot * SLOT_WORDS + Slot.Epoch, 1);
  }

  private assertQuiesced(slot: number): void {
    if ((Atomics.load(this.slots, slot * SLOT_WORDS + Slot.Epoch) & 1) === 0) {
      throw new Error(`playback slot ${slot} mutated while READY`);
    }
  }

  writePos(slot: number): number {
    return Atomics.load(this.slots, slot * SLOT_WORDS + Slot.WritePos);
  }

  /** Free frames under `write_pos - read_pos <= SLOT_CAPACITY`. */
  space(slot: number): number {
    const h = slot * SLOT_WORDS;
    const used =
      (Atomics.load(this.slots, h + Slot.WritePos) - Atomics.load(this.slots, h + Slot.ReadPos)) | 0;
    return SLOT_CAPACITY - used;
  }

  /** Appends frames (`right` null for mono). The caller has checked {@link space}. */
  append(slot: number, left: Float32Array, right: Float32Array | null, frames: number): void {
    const h = slot * SLOT_WORDS;
    if (frames > this.space(slot)) throw new Error(`playback slot ${slot} overflow`);
    const writePos = this.slots[h + Slot.WritePos];
    this.copyIn(h + SLOT_HEADER_WORDS, writePos, left, frames);
    if (right) this.copyIn(h + SLOT_HEADER_WORDS + SLOT_CAPACITY, writePos, right, frames);
    Atomics.store(this.slots, h + Slot.WritePos, (writePos + frames) | 0);
  }

  private copyIn(base: number, pos: number, src: Float32Array, frames: number): void {
    const idx = pos & SLOT_MASK;
    const first = Math.min(frames, SLOT_CAPACITY - idx);
    this.samples.set(src.subarray(0, first), base + idx);
    if (first < frames) this.samples.set(src.subarray(first, frames), base);
  }

  /** Moves `write_pos` over positions the clock has already passed; they are never read. */
  skip(slot: number, frames: number): void {
    if (frames > this.space(slot)) throw new Error(`playback slot ${slot} skip overflow`);
    Atomics.add(this.slots, slot * SLOT_WORDS + Slot.WritePos, frames);
  }

  /** Must be published before the append that reaches `pos`, or the consumer sees an underrun. */
  setStreamEnd(slot: number, pos: number): void {
    Atomics.store(this.slots, slot * SLOT_WORDS + Slot.StreamEndPos, pos);
  }
}

export const ALL_SLOTS: readonly number[] = Array.from({ length: MAX_STREAMING_VOICES }, (_, i) => i);
