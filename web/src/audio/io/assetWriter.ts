/**
 * Turns a stream of frames into a stored, uploaded `AudioAsset`. Shared by recording and import.
 *
 * Every chunk goes to the local store (pinned) before it is uploaded, and the peaks blob goes
 * last, so a finished asset is complete on the server (upload-before-commit, ADR 0002 §2.5.C).
 */
import { CANONICAL_SAMPLE_RATE_HZ, type AssetHash, type AudioAssetDto } from "../../contracts/types.ts";
import { blake3Hex, computeAssetHash } from "./assetHash.ts";
import type { BlobClient } from "./blobClient.ts";
import type { BlobStore, CacheKind } from "./blobStore.ts";
import { Chunker, PeaksBuilder, sanitize } from "./pcm.ts";

const MAX_UPLOADS = 3;

/** Uploads an asset's blobs. Used directly to retry takes kept from an earlier failure. */
export async function uploadAsset(
  store: BlobStore,
  client: BlobClient,
  asset: AudioAssetDto,
  onlyMissing: boolean,
): Promise<void> {
  let chunks = [...new Set(asset.chunk_hashes)];
  let sendPeaks = true;
  if (onlyMissing) {
    const missing = await client.missing(chunks, [asset.peaks_hash]);
    chunks = chunks.filter((hash) => missing.chunks.has(hash));
    sendPeaks = missing.peaks.has(asset.peaks_hash);
  }
  const queue = [...chunks];
  const worker = async () => {
    for (let hash = queue.shift(); hash !== undefined; hash = queue.shift()) {
      await uploadBlob(store, client, "chunks", hash);
    }
  };
  await Promise.all(Array.from({ length: MAX_UPLOADS }, worker));
  if (sendPeaks) await uploadBlob(store, client, "peaks", asset.peaks_hash);
}

async function uploadBlob(store: BlobStore, client: BlobClient, kind: CacheKind, hash: AssetHash): Promise<void> {
  const bytes = await store.readAll(kind, hash);
  if (!bytes) throw new Error(`${kind} ${hash} is missing from the local store`);
  await client.put(kind, hash, bytes);
}

export class AssetWriter {
  readonly chunkHashes: AssetHash[] = [];
  private readonly store: BlobStore;
  private readonly client: BlobClient;
  private readonly chunker: Chunker;
  private readonly peaks: PeaksBuilder;
  private readonly abort = new AbortController();
  private storing: Promise<void> = Promise.resolve();
  private storeError: unknown = null;
  private readonly uploaded = new Set<AssetHash>();
  private readonly uploadQueue: AssetHash[] = [];
  private readonly uploads = new Set<Promise<void>>();
  private uploading = false;
  private readonly pinned: [CacheKind, AssetHash][] = [];
  private readonly created: [CacheKind, AssetHash][] = [];

  constructor(store: BlobStore, client: BlobClient, channels: 1 | 2) {
    this.store = store;
    this.client = client;
    this.chunker = new Chunker(channels);
    this.peaks = new PeaksBuilder(channels);
  }

  get totalSamples(): number {
    return this.chunker.totalSamples;
  }

  /** Copies frames in; returns the peak bins they completed. Non-finite input is silenced. */
  push(planes: Float32Array[], frames: number): Int16Array {
    for (const plane of planes) sanitize(plane.subarray(0, frames));
    for (const bytes of this.chunker.push(planes, frames)) this.addChunk(bytes);
    return this.peaks.push(planes, frames);
  }

  private addChunk(bytes: Uint8Array<ArrayBuffer>): void {
    const hash = blake3Hex(bytes);
    this.chunkHashes.push(hash);
    this.save("chunks", hash, bytes, () => {
      this.uploadQueue.push(hash);
      this.pumpUploads();
    });
  }

  private save(kind: CacheKind, hash: AssetHash, bytes: Uint8Array, then: () => void): void {
    this.store.pin(kind, hash);
    this.pinned.push([kind, hash]);
    this.storing = this.storing.then(async () => {
      try {
        if (!this.store.has(kind, hash)) this.created.push([kind, hash]);
        await this.store.put(kind, hash, bytes);
        then();
      } catch (error) {
        this.storeError ??= error;
      }
    });
  }

  /** Starts background uploads. Until then chunks are only stored (a count-in may be aborted). */
  startUploads(): void {
    this.uploading = true;
    this.pumpUploads();
  }

  private pumpUploads(): void {
    while (this.uploading && this.uploads.size < MAX_UPLOADS && this.uploadQueue.length > 0) {
      const hash = this.uploadQueue.shift()!;
      if (this.uploaded.has(hash)) continue;
      const task = this.uploadChunk(hash).finally(() => {
        this.uploads.delete(task);
        this.pumpUploads();
      });
      this.uploads.add(task);
    }
  }

  /** Failures here are not final: `upload()` sends whatever is still missing. */
  private async uploadChunk(hash: AssetHash): Promise<void> {
    try {
      const bytes = await this.store.readAll("chunks", hash);
      if (!bytes) return;
      await this.client.put("chunks", hash, bytes, this.abort.signal);
      this.uploaded.add(hash);
    } catch (error) {
      if (!this.abort.signal.aborted) console.warn(`[daw-audio] background upload: ${String(error)}`);
    }
  }

  /** Seals the asset and waits until all of it is in the local store. */
  async finish(): Promise<AudioAssetDto> {
    const last = this.chunker.finish();
    if (last) this.addChunk(last);
    const peaks = this.peaks.finish();
    const peaksHash = blake3Hex(peaks);
    this.save("peaks", peaksHash, peaks, () => {});
    await this.storing;
    if (this.storeError) throw this.storeError;
    const content = {
      sample_rate_hz: CANONICAL_SAMPLE_RATE_HZ,
      channels: this.chunker.channels,
      total_samples: this.chunker.totalSamples,
      chunk_hashes: this.chunkHashes,
      codec: "pcm_f32_le" as const,
    };
    return { ...content, hash: computeAssetHash(content), peaks_hash: peaksHash };
  }

  /** Waits for background uploads, sends whatever they missed, then the peaks blob. */
  async upload(asset: AudioAssetDto): Promise<void> {
    while (this.uploads.size > 0) await Promise.all(this.uploads);
    const rest = asset.chunk_hashes.filter((hash) => !this.uploaded.has(hash));
    await uploadAsset(this.store, this.client, { ...asset, chunk_hashes: rest }, false);
  }

  /** Lets the cache evict the blobs again, once the server has them. */
  release(): void {
    for (const [kind, hash] of this.pinned.splice(0)) this.store.unpin(kind, hash);
  }

  /** Cancels uploads and deletes blobs that only this asset wrote. */
  async discard(): Promise<void> {
    this.uploading = false;
    this.abort.abort();
    await this.storing;
    this.release();
    for (const [kind, hash] of this.created) {
      if (!this.store.isReferenced(hash)) await this.store.remove(kind, hash);
    }
  }
}
