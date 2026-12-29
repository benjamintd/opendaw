/**
 * The open song's assets: which chunks are local, background download of the rest, and
 * synchronous sample reads for the stream scheduler.
 */
import {
  ASSET_CHUNK_SAMPLES,
  CANONICAL_SAMPLE_RATE_HZ,
  type AssetHash,
  type AudioAssetDto,
} from "../../contracts/types.ts";
import type { BlobClient } from "./blobClient.ts";
import type { BlobStore } from "./blobStore.ts";
import { chunkFrames } from "./pcm.ts";

const MAX_DOWNLOADS = 6;
/** After a failed download (which already retried with backoff), leave the chunk alone this long. */
const RETRY_COOLDOWN_MS = 30_000;

/** Reads samples without waiting; the scheduler retries next tick on a short read. */
export interface StreamSource {
  channels(asset: AssetHash): 1 | 2 | null;
  /** Requests the data around `pos` and says whether it can be read right now. */
  prepare(asset: AssetHash, pos: number): boolean;
  /** Reads up to `frames`; returns how many were available. `right` is filled for stereo only. */
  read(asset: AssetHash, pos: number, frames: number, left: Float32Array, right: Float32Array): number;
}

export class Library implements StreamSource {
  /** Called when chunks become readable, so the scheduler can run early. */
  onReadable: () => void = () => {};
  onHydrationChange: (unhydrated: AssetHash[]) => void = () => {};

  private readonly store: BlobStore;
  private readonly client: BlobClient;
  private readonly now: () => number;
  private readonly assets = new Map<AssetHash, AudioAssetDto>();
  /** Chunks still to fetch, in background order. */
  private readonly wanted = new Set<AssetHash>();
  private readonly urgent = new Set<AssetHash>();
  private readonly active = new Set<AssetHash>();
  private readonly failedAt = new Map<AssetHash, number>();
  private lastUnhydrated = "";
  private retryTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(store: BlobStore, client: BlobClient, now: () => number = () => performance.now()) {
    this.store = store;
    this.client = client;
    this.now = now;
  }

  get(hash: AssetHash): AudioAssetDto | undefined {
    return this.assets.get(hash);
  }

  /** Adds assets. Assets are immutable and never leave a song, so nothing is removed. */
  add(assets: readonly AudioAssetDto[]): void {
    for (const asset of assets) {
      this.assets.set(asset.hash, asset);
      if (!this.isPlayable(asset)) continue;
      for (const chunk of asset.chunk_hashes) {
        if (!this.store.has("chunks", chunk)) this.wanted.add(chunk);
      }
    }
    const referenced = new Set<string>();
    for (const asset of this.assets.values()) {
      for (const chunk of asset.chunk_hashes) referenced.add(chunk);
      referenced.add(asset.peaks_hash);
    }
    this.store.setReferenced(referenced);
    this.reportHydration(true);
    this.pump();
  }

  private isPlayable(asset: AudioAssetDto): boolean {
    return asset.codec === "pcm_f32_le" && asset.sample_rate_hz === CANONICAL_SAMPLE_RATE_HZ;
  }

  private isHydrated(asset: AudioAssetDto): boolean {
    return this.isPlayable(asset) && asset.chunk_hashes.every((c) => this.store.has("chunks", c));
  }

  private reportHydration(always = false): void {
    const unhydrated = [...this.assets.values()].filter((a) => !this.isHydrated(a)).map((a) => a.hash);
    const key = unhydrated.join();
    if (!always && key === this.lastUnhydrated) return;
    this.lastUnhydrated = key;
    this.onHydrationChange(unhydrated);
  }

  // ─── Downloads ────────────────────────────────────────────────────────────

  private pump(): void {
    while (this.active.size < MAX_DOWNLOADS) {
      const hash = this.nextDownload();
      if (hash === null) break;
      void this.download(hash);
    }
    if (this.active.size === 0 && this.wanted.size > 0 && this.retryTimer === null) {
      this.retryTimer = setTimeout(() => {
        this.retryTimer = null;
        this.pump();
      }, RETRY_COOLDOWN_MS);
    }
  }

  private nextDownload(): AssetHash | null {
    for (const queue of [this.urgent, this.wanted]) {
      for (const hash of queue) {
        if (this.active.has(hash)) continue;
        const failed = this.failedAt.get(hash);
        if (failed !== undefined && this.now() - failed < RETRY_COOLDOWN_MS) continue;
        return hash;
      }
    }
    return null;
  }

  private async download(hash: AssetHash): Promise<void> {
    this.active.add(hash);
    try {
      if (!this.store.has("chunks", hash)) {
        const bytes = await this.client.get("chunks", hash);
        if (!bytes) throw new Error(`chunk ${hash} is not on the server`);
        await this.store.put("chunks", hash, bytes);
      }
      this.failedAt.delete(hash);
      this.wanted.delete(hash);
      this.urgent.delete(hash);
      this.reportHydration();
      this.onReadable();
    } catch (error) {
      this.failedAt.set(hash, this.now());
      console.warn(`[daw-audio] ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      this.active.delete(hash);
      this.pump();
    }
  }

  async peaks(hash: AssetHash): Promise<Uint8Array<ArrayBuffer> | null> {
    const local = await this.store.readAll("peaks", hash);
    if (local) return local;
    const bytes = await this.client.get("peaks", hash).catch(() => null);
    if (bytes) await this.store.put("peaks", hash, bytes);
    return bytes;
  }

  // ─── StreamSource ─────────────────────────────────────────────────────────

  channels(hash: AssetHash): 1 | 2 | null {
    const asset = this.assets.get(hash);
    if (!asset || !this.isPlayable(asset)) return null;
    return asset.channels === 1 ? 1 : 2;
  }

  prepare(hash: AssetHash, pos: number): boolean {
    const asset = this.assets.get(hash);
    if (!asset || !this.isPlayable(asset) || pos >= asset.total_samples) return false;
    const index = Math.floor(pos / ASSET_CHUNK_SAMPLES);
    // The following chunk too, so streaming never waits at a chunk boundary.
    if (index + 1 < asset.chunk_hashes.length) this.prepareChunk(asset, index + 1);
    return this.prepareChunk(asset, index);
  }

  private prepareChunk(asset: AudioAssetDto, index: number): boolean {
    const hash = asset.chunk_hashes[index];
    if (this.store.peek("chunks", hash)) return true;
    if (this.store.has("chunks", hash)) {
      const bytes = chunkFrames(asset.total_samples, index) * asset.channels * 4;
      void this.store.open("chunks", hash, bytes).then(
        (handle) => {
          if (handle) this.onReadable();
          else this.request(hash);
        },
        () => undefined,
      );
    } else {
      this.request(hash);
    }
    return false;
  }

  private request(hash: AssetHash): void {
    this.wanted.add(hash);
    if (this.urgent.has(hash)) return;
    this.urgent.add(hash);
    this.reportHydration();
    this.pump();
  }

  read(hash: AssetHash, pos: number, frames: number, left: Float32Array, right: Float32Array): number {
    const asset = this.assets.get(hash);
    if (!asset) return 0;
    let done = 0;
    while (done < frames && pos + done < asset.total_samples) {
      const at = pos + done;
      if (!this.prepare(hash, at)) break;
      const index = Math.floor(at / ASSET_CHUNK_SAMPLES);
      const handle = this.store.peek("chunks", asset.chunk_hashes[index]);
      if (!handle) break;
      const inChunk = chunkFrames(asset.total_samples, index);
      const offset = at - index * ASSET_CHUNK_SAMPLES;
      const n = Math.min(frames - done, inChunk - offset);
      const plane = (dst: Float32Array, channel: number) => {
        const into = new Uint8Array(dst.buffer, dst.byteOffset + done * 4, n * 4);
        return handle.read(into, (channel * inChunk + offset) * 4) === n * 4;
      };
      if (!plane(left, 0) || (asset.channels === 2 && !plane(right, 1))) break;
      done += n;
    }
    return done;
  }

  /** Whole asset as planar samples, for the resident pool. `null` until every chunk is local. */
  async readWhole(hash: AssetHash): Promise<Float32Array<ArrayBuffer> | null> {
    const asset = this.assets.get(hash);
    if (!asset || !this.isPlayable(asset)) return null;
    const total = asset.total_samples;
    const out = new Float32Array(total * asset.channels);
    for (let i = 0; i < asset.chunk_hashes.length; i++) {
      const chunk = asset.chunk_hashes[i];
      const frames = chunkFrames(total, i);
      const handle = this.store.has("chunks", chunk)
        ? await this.store.open("chunks", chunk, frames * asset.channels * 4)
        : null;
      if (!handle) {
        this.request(chunk);
        return null;
      }
      for (let c = 0; c < asset.channels; c++) {
        const into = new Uint8Array(out.buffer, (c * total + i * ASSET_CHUNK_SAMPLES) * 4, frames * 4);
        if (handle.read(into, c * frames * 4) !== into.byteLength) return null;
      }
    }
    return out;
  }
}
