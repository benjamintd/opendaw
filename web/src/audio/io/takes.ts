/** Drains the capture ring and turns each session into a take or a loopback measurement. */
import {
  MAX_ASSET_SAMPLES,
  type AudioAssetDto,
  type EntityId,
  type LivePeaksPacket,
  type RecordingFinalizedEvent,
} from "../../contracts/types.ts";
import { captureRead } from "../shared/captureRing.ts";
import { Cap, CaptureEnd, CaptureKind, CaptureState } from "../shared/layout.ts";
import { LOOPBACK_CAPTURE_SAMPLES, generateChirp, measureLoopback, type LoopbackResult } from "../shared/rtl.ts";
import { placePasses, type TakeLoop } from "../shared/takeMath.ts";
import { clockToTimeline } from "../shared/timeline.ts";
import { AssetWriter, uploadAsset } from "./assetWriter.ts";
import type { BlobClient } from "./blobClient.ts";
import type { BlobStore } from "./blobStore.ts";
import { PEAK_BIN_SAMPLES } from "./pcm.ts";

const DRAIN_FRAMES = 16_384;

type ReadyEvent = Extract<RecordingFinalizedEvent, { status: "ready" }>;

export interface TakeEvents {
  onLivePeaks(packet: LivePeaksPacket): void;
  /** `sessionId` is 0 for takes recovered by `retryPending`. */
  onFinalized(event: RecordingFinalizedEvent, sessionId: number): void;
  onLoopback(result: LoopbackResult): void;
  /** The asset is complete in the local store, so it can play before the song sync echoes it. */
  onLocalAsset(asset: AudioAssetDto): void;
}

interface Session {
  id: number;
  kind: number;
  channels: 1 | 2;
  captureStart: number;
  punchIn: number;
  /** Set when the take goes round a loop. */
  loop: TakeLoop | null;
  rtlSamples: number;
  drained: number;
  /** Peak bins emitted by the writer so far. */
  bins: number;
  writer: AssetWriter | null;
  loopback: Float32Array | null;
}

interface PendingManifest {
  songId: string;
  event: ReadyEvent;
}

export class TakeRecorder {
  private readonly ring: Int32Array;
  private readonly samples: Float32Array;
  private readonly store: BlobStore;
  private readonly client: BlobClient;
  private readonly songId: string;
  private readonly events: TakeEvents;
  private readonly trackBySession = new Map<number, EntityId>();
  private readonly left = new Float32Array(DRAIN_FRAMES);
  private readonly right = new Float32Array(DRAIN_FRAMES);
  private session: Session | null = null;
  /** Failed takes of this page load; the only record of them when OPFS is unavailable. */
  private readonly failed = new Map<string, PendingManifest>();

  constructor(
    capture: SharedArrayBuffer,
    store: BlobStore,
    client: BlobClient,
    songId: string,
    events: TakeEvents,
  ) {
    this.ring = new Int32Array(capture);
    this.samples = new Float32Array(capture);
    this.store = store;
    this.client = client;
    this.songId = songId;
    this.events = events;
  }

  /** The capture header has no track, so the main thread names it before `start_record`. */
  setTrack(sessionId: number, trackId: EntityId): void {
    this.trackBySession.set(sessionId, trackId);
  }

  /** Drains everything available. Returns `true` while a session is open. */
  tick(): boolean {
    const id = Atomics.load(this.ring, Cap.SessionId);
    if (id === Atomics.load(this.ring, Cap.AckSessionId)) return false;
    const s = this.session ?? (this.session = this.open(id));
    // State before the drain: Idle here means every frame is already in the ring.
    const state = Atomics.load(this.ring, Cap.State);
    if (state !== CaptureState.CountIn) s.writer?.startUploads();
    this.drain(s);
    if (state !== CaptureState.Idle) return true;
    this.close(s);
    return false;
  }

  private open(id: number): Session {
    const r = this.ring;
    const channels = r[Cap.Channels] === 2 ? 2 : 1;
    const loopback = r[Cap.Kind] === CaptureKind.Loopback;
    return {
      id,
      kind: r[Cap.Kind],
      channels,
      captureStart: r[Cap.StartTransport],
      punchIn: r[Cap.PunchIn],
      loop: r[Cap.LoopEnd] > r[Cap.LoopStart] ? { startSample: r[Cap.LoopStart], endSample: r[Cap.LoopEnd] } : null,
      rtlSamples: r[Cap.Rtl],
      drained: 0,
      bins: 0,
      writer: loopback ? null : new AssetWriter(this.store, this.client, channels),
      loopback: loopback ? new Float32Array(LOOPBACK_CAPTURE_SAMPLES) : null,
    };
  }

  private drain(s: Session): void {
    for (;;) {
      const right = s.channels === 2 ? this.right : null;
      const n = captureRead(this.ring, this.samples, this.left, right, DRAIN_FRAMES);
      if (n === 0) return;
      this.accept(s, n);
    }
  }

  private accept(s: Session, frames: number): void {
    if (s.loopback) {
      s.loopback.set(this.left.subarray(0, Math.min(frames, s.loopback.length - s.drained)), s.drained);
      s.drained += frames;
      return;
    }
    const n = Math.min(frames, MAX_ASSET_SAMPLES - s.drained);
    s.drained += n;
    if (n > 0) this.emitPeaks(s, s.writer!.push([this.left, this.right].slice(0, s.channels), n));
  }

  /**
   * Live bins sit where the clip will: shifted back by the round-trip latency, and back to the
   * loop start on every pass. A packet never crosses that point.
   */
  private emitPeaks(s: Session, bins: Int16Array): void {
    const wordsPerBin = s.channels * 2;
    const count = bins.length / wordsPerBin;
    const first = s.bins;
    s.bins += count;
    const base = s.captureStart - s.rtlSamples;
    const map = {
      seq: 0,
      base,
      loopEnabled: s.loop !== null,
      loopStart: s.loop?.startSample ?? 0,
      loopEnd: s.loop?.endSample ?? 0,
    };
    let at = 0;
    while (at < count && base + (first + at) * PEAK_BIN_SAMPLES < Math.max(0, s.punchIn)) at++;
    while (at < count) {
      const startSample = clockToTimeline(map, (first + at) * PEAK_BIN_SAMPLES);
      const untilWrap = s.loop ? Math.ceil((s.loop.endSample - startSample) / PEAK_BIN_SAMPLES) : count;
      const end = Math.min(count, at + untilWrap);
      this.events.onLivePeaks({
        sessionId: s.id,
        startSample,
        samplesPerBin: PEAK_BIN_SAMPLES,
        channels: s.channels,
        bins: bins.slice(at * wordsPerBin, end * wordsPerBin),
      });
      at = end;
    }
  }

  private close(s: Session): void {
    const r = this.ring;
    const aborted = r[Cap.EndReason] === CaptureEnd.Aborted;
    const captureEnd = r[Cap.EndTransport];
    const overrunCount = r[Cap.OverrunCount];
    this.session = null;
    const trackId = this.trackBySession.get(s.id);
    this.trackBySession.delete(s.id);

    if (!s.loopback && !aborted) {
      // Silence still owed for an overrun when the take ended.
      const expected = Math.min(MAX_ASSET_SAMPLES, captureEnd - s.captureStart + s.rtlSamples);
      this.left.fill(0);
      this.right.fill(0);
      while (s.drained < expected) this.accept(s, Math.min(DRAIN_FRAMES, expected - s.drained));
    }
    // Everything needed has been copied out: the AudioWorklet may start the next session.
    Atomics.store(r, Cap.AckSessionId, s.id);

    if (s.loopback) {
      this.events.onLoopback(
        aborted ? { ok: false, reason: "Calibration interrupted" } : measureLoopback(s.loopback, generateChirp()),
      );
      return;
    }
    void this.finalize(s, trackId, captureEnd, overrunCount, aborted);
  }

  private async finalize(
    s: Session,
    trackId: EntityId | undefined,
    captureEnd: number,
    overrunCount: number,
    aborted: boolean,
  ): Promise<void> {
    const writer = s.writer!;
    let kept = false;
    let manifest: PendingManifest | null = null;
    try {
      const { captureStart, punchIn, rtlSamples } = s;
      const { passes, dropped } = placePasses(
        { captureStart, punchIn, captureEnd, rtlSamples, totalSamples: writer.totalSamples },
        s.loop,
      );
      const last = passes.at(-1);
      if (aborted || !last) {
        await writer.discard();
        this.events.onFinalized({ status: "discarded", reason: aborted ? "aborted" : "empty_take" }, s.id);
        return;
      }
      if (trackId === undefined) throw new Error("no track was armed");
      writer.startUploads();
      const asset = await writer.finish();
      const event: ReadyEvent = { status: "ready", asset, trackId, ...last, overrunCount };
      if (passes.length > 1) Object.assign(event, { passes, droppedPasses: dropped });
      const durable =
        asset.chunk_hashes.every((hash) => this.store.isDurable("chunks", hash)) &&
        this.store.isDurable("peaks", asset.peaks_hash);
      manifest = { songId: this.songId, event };
      kept = (await this.store.writePending(asset.hash, JSON.stringify(manifest))) && durable;
      await writer.upload(asset);
      await this.commit(event, s.id);
      writer.release();
    } catch (error) {
      // The blobs stay pinned, and `retryPending` can finish the job.
      if (manifest) this.failed.set(manifest.event.asset.hash, manifest);
      const where = kept ? "The take is saved in this browser." : "Keep this tab open: the take is only in memory.";
      const message = `Take upload failed: ${messageOf(error)}. ${where}`;
      this.events.onFinalized({ status: "error", message }, s.id);
    }
  }

  private async commit(event: ReadyEvent, sessionId: number): Promise<void> {
    this.failed.delete(event.asset.hash);
    await this.store.removePending(event.asset.hash);
    this.events.onLocalAsset(event.asset);
    this.events.onFinalized(event, sessionId);
  }

  /** Keeps chunks of unsaved takes from being evicted. Call once after the store loads. */
  async pinPending(): Promise<void> {
    for (const { event } of await this.pending()) {
      for (const hash of event.asset.chunk_hashes) this.store.pin("chunks", hash);
      this.store.pin("peaks", event.asset.peaks_hash);
    }
  }

  private async pending(): Promise<PendingManifest[]> {
    const out = new Map(this.failed);
    for (const json of await this.store.readPending()) {
      try {
        const manifest = JSON.parse(json) as PendingManifest;
        out.set(manifest.event.asset.hash, manifest);
      } catch {
        // A manifest torn by a crash has nothing to recover.
      }
    }
    return [...out.values()];
  }

  /** Re-uploads takes of this song kept after a failure; each success emits `ready`. */
  async retryPending(): Promise<number> {
    let recovered = 0;
    for (const { songId, event } of await this.pending()) {
      if (songId !== this.songId) continue;
      try {
        await uploadAsset(this.store, this.client, event.asset, true);
        await this.commit(event, 0);
        recovered++;
      } catch (error) {
        console.warn(`[daw-audio] take ${event.asset.hash} still pending: ${messageOf(error)}`);
      }
    }
    return recovered;
  }
}

export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
