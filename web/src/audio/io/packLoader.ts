/**
 * Loads the sample packs that the graph plays into shared memory: first the recordings its
 * notes need, then the rest, so that keys played by hand sound right too.
 */
import type { PackProgress } from "../../contracts/types.ts";
import type { GraphNote } from "../shared/graphReader.ts";
import { packLayout, zoneForNote, type PackLayout, type SamplePack } from "../shared/packs.ts";
import type { PackMessage } from "../worklet/messages.ts";
import type { BlobClient } from "./blobClient.ts";
import type { BlobStore } from "./blobStore.ts";
import { decodeFlac16 } from "./flac.ts";

const MAX_DOWNLOADS = 6;
const RETRY_MS = 30_000;
const MIDDLE_C = 60;

export class PackLoader {
  onProgress: (progress: PackProgress) => void = () => {};
  /** Decoded zones, in order; for tests. */
  readonly loaded = new Set<number>();

  private readonly pack: SamplePack;
  private readonly packIndex: number;
  private readonly port: { postMessage(message: PackMessage): void };
  private readonly store: BlobStore;
  private readonly client: BlobClient;
  private memory: { flags: Int32Array; samples: Int16Array; layout: PackLayout } | null = null;
  private queue: number[] = [];
  private readonly active = new Set<number>();
  private retryTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    packs: readonly SamplePack[],
    packIndex: number,
    port: { postMessage(message: PackMessage): void },
    store: BlobStore,
    client: BlobClient,
  ) {
    this.pack = packs[packIndex];
    this.packIndex = packIndex;
    this.port = port;
    this.store = store;
    this.client = client;
  }

  /** `null` when no track plays the pack. A pack that was loaded once stays. */
  setNotes(notes: readonly GraphNote[] | null): void {
    if (notes === null || (this.memory && this.loaded.size === this.pack.zones.length)) return;
    if (!this.memory) this.allocate();
    const order = new Set(notes.map((n) => zoneForNote(this.pack, n.pitch, n.velocity)));
    for (const zone of this.wholeKeyboard()) order.add(zone);
    this.queue = [...order].filter((zone) => !this.loaded.has(zone) && !this.active.has(zone));
    this.pump();
  }

  private allocate(): void {
    const { zones } = this.pack;
    const layout = packLayout(zones);
    const buffer = new SharedArrayBuffer(layout.bytes);
    this.memory = { flags: new Int32Array(buffer, 0, zones.length), samples: new Int16Array(buffer), layout };
    for (const zone of zones) this.store.pin("packs", zone.flac_hash);
    this.port.postMessage({ type: "pack", pack: this.packIndex, buffer, offsets: layout.offsets });
    this.report();
  }

  /** A medium layer of every key first, from the middle out: then nothing is silent. */
  private wholeKeyboard(): number[] {
    const layers = this.pack.layer_velocities.length;
    const middle = Math.floor(layers / 2);
    return this.pack.zones
      .map((zone, index) => ({ index, layer: Math.abs((index % layers) - middle), key: Math.abs(zone.root - MIDDLE_C) }))
      .sort((a, b) => a.layer - b.layer || a.key - b.key)
      .map((z) => z.index);
  }

  private pump(): void {
    while (this.active.size < MAX_DOWNLOADS) {
      const zone = this.queue.shift();
      if (zone === undefined) return;
      this.active.add(zone);
      void this.load(zone);
    }
  }

  private async load(index: number): Promise<void> {
    const zone = this.pack.zones[index];
    const { flags, samples, layout } = this.memory!;
    try {
      let bytes = await this.store.readAll("packs", zone.flac_hash);
      if (bytes?.byteLength !== zone.flac_bytes) {
        // Missing, or cut short by a crash.
        if (bytes) await this.store.remove("packs", zone.flac_hash);
        bytes = await this.client.get("packs", zone.flac_hash);
        if (!bytes) throw new Error(`sample ${zone.flac_hash} is not on the server`);
        await this.store.put("packs", zone.flac_hash, bytes);
      }
      const at = layout.offsets[index];
      const frames = decodeFlac16(bytes, samples.subarray(at, at + zone.frames * 2));
      if (frames !== zone.frames) throw new Error(`sample ${zone.flac_hash} has ${frames} frames`);
      Atomics.store(flags, index, 1);
      this.loaded.add(index);
      this.report();
    } catch (error) {
      console.warn(`[daw-audio] ${error instanceof Error ? error.message : String(error)}`);
      this.queue.push(index);
      this.retryTimer ??= setTimeout(() => {
        this.retryTimer = null;
        this.pump();
      }, RETRY_MS);
      this.active.delete(index);
      // Do not hammer a server that just failed: go on only when the timer fires.
      return;
    }
    this.active.delete(index);
    if (this.retryTimer === null) this.pump();
  }

  private report(): void {
    this.onProgress({ pack: this.packIndex, loaded: this.loaded.size, total: this.pack.zones.length });
  }
}
