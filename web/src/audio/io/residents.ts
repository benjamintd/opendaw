/**
 * Keeps short assets (`<= 192_000` samples) that the graph uses in the WASM resident pool.
 * Until an asset is committed there, or when the pool is full, it streams like any other.
 */
import type { AssetHash } from "../../contracts/types.ts";
import type { GraphClip } from "../shared/graphReader.ts";
import { hashToWords } from "../shared/ids.ts";
import type { ResidentReply, ResidentRequest } from "../worklet/messages.ts";
import type { Library } from "./library.ts";

export const MAX_RESIDENT_SAMPLES = 192_000;
const MAX_RESIDENT_ASSETS = 256;
const MAX_RESIDENT_BYTES = 32 * 1024 ** 2;

export interface ResidentPort {
  postMessage(message: ResidentRequest, transfer: Transferable[]): void;
  onmessage: ((event: MessageEvent<ResidentReply>) => void) | null;
}

export class ResidentManager {
  private readonly port: ResidentPort;
  private readonly library: Library;
  private readonly loaded = new Map<AssetHash, number>();
  private wanted: AssetHash[] = [];
  /** Samples on drum pads. Only this pool can play them, so they go before the clips. */
  private pads: ReadonlySet<AssetHash> = new Set();
  /** Refused by the pool; retried when the wanted set changes. */
  private readonly refused = new Set<AssetHash>();
  private busy = false;
  private reply: ((reply: ResidentReply) => void) | null = null;

  constructor(port: ResidentPort, library: Library) {
    this.port = port;
    this.library = library;
    port.onmessage = (event) => this.reply?.(event.data);
  }

  has(hash: AssetHash): boolean {
    return this.loaded.has(hash);
  }

  setAssets(clips: readonly GraphClip[], padAssets: readonly AssetHash[]): void {
    this.pads = new Set(padAssets);
    const wanted: AssetHash[] = [];
    let bytes = 0;
    for (const hash of new Set([...padAssets, ...clips.map((c) => c.assetHash)])) {
      const asset = this.library.get(hash);
      if (!asset || asset.total_samples > MAX_RESIDENT_SAMPLES || this.library.channels(hash) === null) continue;
      const size = asset.total_samples * asset.channels * 4;
      if (wanted.length === MAX_RESIDENT_ASSETS || bytes + size > MAX_RESIDENT_BYTES) continue;
      wanted.push(hash);
      bytes += size;
    }
    if (wanted.join() !== this.wanted.join()) this.refused.clear();
    this.wanted = wanted;
    void this.pump();
  }

  /** Loads one asset at a time, so the audio thread copies at most one between quanta. */
  async pump(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    try {
      for (;;) {
        const hash = await this.loadNext();
        if (hash === null) return;
      }
    } finally {
      this.busy = false;
    }
  }

  private async loadNext(): Promise<AssetHash | null> {
    for (const hash of this.wanted) {
      if (this.loaded.has(hash) || this.refused.has(hash)) continue;
      const samples = await this.library.readWhole(hash);
      if (!samples || !this.wanted.includes(hash)) continue;
      const isPad = this.pads.has(hash);
      const size = samples.byteLength;
      this.makeRoom(size);
      let ok = await this.load(hash, isPad ? samples.slice() : samples);
      if (!ok && isPad) {
        // The gaps in the pool are too small. Clips can stream until they are loaded again.
        for (const other of [...this.loaded.keys()]) if (!this.pads.has(other)) this.evict(other);
        ok = await this.load(hash, samples);
      }
      if (ok) this.loaded.set(hash, size);
      else this.refused.add(hash);
      return hash;
    }
    return null;
  }

  /** Gives `samples` to the audio thread; `false` when its pool has no room. */
  private async load(hash: AssetHash, samples: Float32Array<ArrayBuffer>): Promise<boolean> {
    const asset = this.library.get(hash)!;
    const reply = await new Promise<ResidentReply>((resolve) => {
      this.reply = resolve;
      this.port.postMessage(
        {
          type: "load",
          hashWords: hashToWords(hash),
          channels: asset.channels,
          frames: asset.total_samples,
          samples: samples.buffer,
        },
        [samples.buffer],
      );
    });
    return reply.ok;
  }

  private evict(hash: AssetHash): void {
    this.port.postMessage({ type: "evict", hashWords: hashToWords(hash) }, []);
    this.loaded.delete(hash);
  }

  /** Evicts assets the graph no longer uses, only when space or table entries are needed. */
  private makeRoom(size: number): void {
    let used = 0;
    for (const bytes of this.loaded.values()) used += bytes;
    for (const [hash, bytes] of this.loaded) {
      if (used + size <= MAX_RESIDENT_BYTES && this.loaded.size < MAX_RESIDENT_ASSETS) return;
      if (this.wanted.includes(hash)) continue;
      this.evict(hash);
      used -= bytes;
    }
  }
}
