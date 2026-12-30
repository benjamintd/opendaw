/**
 * Assigns the 16 playback slots to clips and keeps their rings full.
 *
 * Each tick recomputes from the current graph and transport map which clip streams should have
 * a slot, so graph edits, seeks and slot reuse all take the same path.
 */
import type { GraphClip } from "../shared/graphReader.ts";
import { MAX_STREAMING_VOICES, SLOT_CAPACITY, Tel } from "../shared/layout.ts";
import type { SlotProducer } from "../shared/playbackSlots.ts";
import {
  clockToTimeline,
  loopWraps,
  nextActiveClock,
  readTransportMap,
  streamEndClock,
  type TransportMap,
} from "../shared/timeline.ts";
import type { StreamSource } from "./library.ts";

/** How far ahead of its first sample a stream may claim a slot. */
export const LOOKAHEAD_SAMPLES = 96_000;
/** A slot bound to an already sounding clip starts this far ahead, so it opens without underruns. */
export const LEAD_SAMPLES = 1_024;
const FILL_FRAMES = 16_384;
/** Frames written before a slot is made READY, and before Play is told to go. */
const PREFILL_FRAMES = 8_192;
/** Streams starting within this many samples hold back Play until prefilled. */
const CUE_WINDOW_SAMPLES = 24_000;
/** Longest stream; keeps slot positions inside `i32`. */
const MAX_STREAM_SAMPLES = 2 ** 30;

interface Stream {
  clip: GraphClip;
  start: number;
  end: number;
}

interface BoundSlot extends Stream {
  /** Unwrapped clock of stream position 0. */
  origin: number;
  /** Frames appended or skipped so far; unwrapped `write_pos`. */
  written: number;
  ended: boolean;
}

export class StreamScheduler {
  private readonly producer: SlotProducer;
  private readonly source: StreamSource;
  private readonly tel: Int32Array;
  private readonly bound: (BoundSlot | null)[] = new Array(MAX_STREAMING_VOICES).fill(null);
  /** Bitmask of slots whose `Slot.Epoch` is odd and still awaiting quiesce completion. */
  private pendingQuiesce = 0;
  private readonly left = new Float32Array(FILL_FRAMES);
  private readonly right = new Float32Array(FILL_FRAMES);
  private readonly zeros = new Float32Array(FILL_FRAMES);
  private clips: readonly GraphClip[] = [];
  private isResident: (hash: string) => boolean = () => false;
  private map: TransportMap | null = null;
  private clock = 0;
  private rawClock = 0;

  constructor(producer: SlotProducer, source: StreamSource) {
    this.producer = producer;
    this.source = source;
    this.tel = producer.telemetry;
  }

  /** `clips` must be sorted by `voicePriorityRank`. */
  setClips(clips: readonly GraphClip[]): void {
    this.clips = clips;
  }

  setResidency(isResident: (hash: string) => boolean): void {
    this.isResident = isResident;
  }

  /** Clip bound to each slot, for tests and diagnostics. */
  boundClipIds(): (string | null)[] {
    return this.bound.map((b) => b?.clip.clipId ?? null);
  }

  /** Whether any slot still has an unfinished odd-epoch quiesce waiting on the AudioWorklet. */
  hasPendingQuiesce(): boolean {
    return this.pendingQuiesce !== 0;
  }

  /** Runs one scheduling pass. Returns `true` when rings still have room that data could fill. */
  tick(): boolean {
    if (!this.syncClock()) return true;
    const map = this.map!;
    this.assign(map, this.plan(map));
    const more = this.fill(map);
    this.publishCue(map);
    return more;
  }

  private syncClock(): boolean {
    const snapshot = readTransportMap(this.tel);
    if (!snapshot) return false;
    if (this.map?.seq !== snapshot.seq) {
      this.map = snapshot;
      this.clock = 0;
      this.rawClock = 0;
      // Slots of the previous map are invisible to the AudioWorklet already.
      this.bound.fill(null);
    }
    this.clock += (snapshot.clock - this.rawClock) | 0;
    this.rawClock = snapshot.clock;
    return true;
  }

  // ─── Planning ─────────────────────────────────────────────────────────────

  /** Streams that deserve a slot, highest priority first, never more than 16 at any instant. */
  private plan(map: TransportMap): Stream[] {
    const accepted: Stream[] = [];
    const horizon = this.clock + LOOKAHEAD_SAMPLES;
    for (const clip of this.clips) {
      if (this.isResident(clip.assetHash) || this.source.channels(clip.assetHash) === null) continue;
      let at = this.clock;
      while (at < horizon) {
        const start = nextActiveClock(map, clip, at);
        if (start >= horizon) break;
        const end = Math.min(streamEndClock(map, clip, start), start + MAX_STREAM_SAMPLES);
        const stream = { clip, start, end };
        if (this.fits(accepted, stream)) accepted.push(stream);
        at = end;
      }
    }
    return accepted;
  }

  private fits(accepted: readonly Stream[], s: Stream): boolean {
    // Overlap can only peak where some stream starts.
    const peakAt = (t: number) => accepted.filter((a) => a.start <= t && t < a.end).length;
    if (peakAt(s.start) >= MAX_STREAMING_VOICES) return false;
    return accepted.every((a) => a.start <= s.start || a.start >= s.end || peakAt(a.start) < MAX_STREAMING_VOICES);
  }

  // ─── Slot assignment ──────────────────────────────────────────────────────

  private assign(map: TransportMap, plan: Stream[]): void {
    const kept = new Array<boolean>(MAX_STREAMING_VOICES).fill(false);
    const unbound: Stream[] = [];
    for (const stream of plan) {
      const slot = this.bound.findIndex((b, i) => b !== null && !kept[i] && this.serves(map, b, stream));
      if (slot < 0) {
        unbound.push(stream);
        continue;
      }
      kept[slot] = true;
      const b = this.bound[slot]!;
      b.clip = stream.clip;
      if (!b.ended && b.origin + b.written <= stream.end) b.end = stream.end;
    }

    unbound.sort((a, b) => a.start - b.start);
    const claimed = new Array<boolean>(MAX_STREAMING_VOICES).fill(false);
    const next: { slot: number; stream: Stream }[] = [];
    for (const stream of unbound) {
      // Binding before the data is local would only count underruns.
      const from = this.openingClock(stream);
      if (from >= stream.end) continue;
      if (!this.source.prepare(stream.clip.assetHash, this.assetPos(map, stream.clip, from))) continue;
      const slot = this.claimSlot(kept, claimed, stream);
      if (slot < 0) break;
      kept[slot] = true;
      claimed[slot] = true;
      next.push({ slot, stream });
    }

    const released: number[] = [];
    for (let i = 0; i < MAX_STREAMING_VOICES; i++) {
      if (!kept[i] && (this.bound[i] !== null || (this.pendingQuiesce & (1 << i)) !== 0)) {
        released.push(i);
      }
    }
    const changed = [...next.map((n) => n.slot), ...released];
    if (changed.length === 0) return;
    // Once quiesce begins, Slot.Epoch is odd until unbound/rebound and marked ready.
    for (const slot of changed) {
      this.bound[slot] = null;
      this.pendingQuiesce |= 1 << slot;
    }
    if (!this.producer.quiesce(changed)) return;
    for (const slot of released) {
      this.producer.unbind(slot);
      this.producer.ready(slot);
      this.pendingQuiesce &= ~(1 << slot);
    }
    // The clock moved on while the AudioWorklet acknowledged.
    if (!this.syncClock() || this.map?.seq !== map.seq) {
      for (const { slot } of next) {
        this.producer.unbind(slot);
        this.producer.ready(slot);
        this.pendingQuiesce &= ~(1 << slot);
      }
      return;
    }
    for (const { slot, stream } of next) {
      this.bind(map, slot, stream);
      this.pendingQuiesce &= ~(1 << slot);
    }
  }

  private openingClock(stream: Stream): number {
    if (stream.start > this.clock) return stream.start;
    return Atomics.load(this.tel, Tel.PlaybackClock) === 0 ? this.clock : this.clock + LEAD_SAMPLES;
  }

  private claimSlot(kept: readonly boolean[], claimed: readonly boolean[], stream: Stream): number {
    const free = kept.findIndex((k) => !k);
    if (free >= 0) return free;
    // Everything is spoken for: take the slot of the stream that starts last, if later than ours.
    let latest = -1;
    this.bound.forEach((b, i) => {
      if (b && !claimed[i] && b.start > stream.start && (latest < 0 || b.start > this.bound[latest]!.start)) latest = i;
    });
    return latest;
  }

  /** Whether the audio already in a slot is right for `s`. */
  private serves(map: TransportMap, b: BoundSlot, s: Stream): boolean {
    const [x, y] = [b.clip, s.clip];
    if (x.clipId !== y.clipId || x.assetHash !== y.assetHash) return false;
    if (x.assetOffsetSamples - x.startSample !== y.assetOffsetSamples - y.startSample) return false;
    // With a loop, buffered gaps depend on the exact clip edges.
    if (loopWraps(map) && (x.startSample !== y.startSample || x.endSample !== y.endSample)) return false;
    if (b.origin > Math.max(s.start, this.clock + LEAD_SAMPLES)) return false;
    if (b.end <= Math.max(s.start, this.clock)) return false;
    // After a long background throttle the ring can be >1 full capacity behind: rebind cleanly.
    if (!b.ended && this.clock - (b.origin + b.written) >= SLOT_CAPACITY) return false;
    return !(b.ended && s.end > b.end);
  }

  private bind(map: TransportMap, slot: number, stream: Stream): void {
    const origin = this.openingClock(stream);
    if (origin >= stream.end) {
      this.producer.unbind(slot);
      this.producer.ready(slot);
      return;
    }
    const { clip } = stream;
    this.producer.bind(slot, {
      originClock: origin,
      channels: this.source.channels(clip.assetHash) ?? 1,
      clipIdWords: clip.clipIdWords,
      mapSeq: map.seq,
    });
    const b: BoundSlot = { ...stream, origin, written: 0, ended: false };
    this.bound[slot] = b;
    this.fillSlot(map, slot, b, PREFILL_FRAMES);
    this.producer.ready(slot);
  }

  // ─── Filling ──────────────────────────────────────────────────────────────

  private fill(map: TransportMap): boolean {
    // Emptiest ring first.
    const order = this.bound
      .flatMap((b, slot) => (b && !b.ended ? [{ b, slot }] : []))
      .sort((x, y) => x.b.origin + x.b.written - (y.b.origin + y.b.written));
    let more = false;
    for (const { b, slot } of order) {
      if (this.fillSlot(map, slot, b, FILL_FRAMES) === FILL_FRAMES) more = true;
    }
    return more;
  }

  /** Appends up to `limit` frames. Returns how many were written. */
  private fillSlot(map: TransportMap, slot: number, b: BoundSlot, limit: number): number {
    const behind = Math.min(this.clock - b.origin - b.written, this.producer.space(slot));
    if (behind > 0) {
      // Late: these positions have already played as silence.
      this.producer.skip(slot, behind);
      b.written += behind;
    }
    let total = 0;
    while (total < limit && !b.ended) {
      const at = b.origin + b.written;
      const room = Math.min(limit - total, FILL_FRAMES, this.producer.space(slot), b.end - at);
      if (b.end <= at) {
        this.finish(slot, b);
        break;
      }
      if (room <= 0) break;
      const n = this.appendRun(map, slot, b, at, room);
      if (n === 0) break;
      total += n;
    }
    return total;
  }

  /** Appends one run of audio or gap silence starting at clock `at`. */
  private appendRun(map: TransportMap, slot: number, b: BoundSlot, at: number, room: number): number {
    const { clip } = b;
    const stereo = this.source.channels(clip.assetHash) === 2;
    const active = nextActiveClock(map, clip, at);
    let n: number;
    let left = this.zeros;
    let right = this.zeros;
    if (active > at) {
      n = Math.min(room, active - at);
    } else {
      const t = clockToTimeline(map, at);
      const passEnd = loopWraps(map) && t < map.loopEnd ? map.loopEnd : Infinity;
      const want = Math.min(room, clip.endSample - t, passEnd - t);
      n = this.source.read(clip.assetHash, this.assetPos(map, clip, at), want, this.left, this.right);
      left = this.left;
      right = this.right;
    }
    if (n <= 0) return 0;
    if (at + n >= b.end) this.finish(slot, b);
    this.producer.append(slot, left, stereo ? right : null, n);
    b.written += n;
    return n;
  }

  private finish(slot: number, b: BoundSlot): void {
    b.ended = true;
    this.producer.setStreamEnd(slot, b.end - b.origin);
  }

  private assetPos(map: TransportMap, clip: GraphClip, clock: number): number {
    return clip.assetOffsetSamples + clockToTimeline(map, clock) - clip.startSample;
  }

  // ─── Cue ──────────────────────────────────────────────────────────────────

  /**
   * Lets Play start once everything audible near the playhead is prefilled. Audio that still
   * has to be downloaded keeps this waiting, and the AudioWorklet stops waiting on its own.
   */
  private publishCue(map: TransportMap): void {
    if (Atomics.load(this.tel, Tel.CueReadySeq) === map.seq) return;
    const waiting = this.plan(map).some((s) => {
      if (s.start >= this.clock + CUE_WINDOW_SAMPLES) return false;
      const b = this.bound.find((x) => x !== null && this.serves(map, x, s));
      if (!b) return true;
      return !b.ended && b.written < Math.min(PREFILL_FRAMES, SLOT_CAPACITY);
    });
    if (!waiting) Atomics.store(this.tel, Tel.CueReadySeq, map.seq);
  }
}
