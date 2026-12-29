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

/** A pack in shared memory. */
interface OpenPack {
  index: number;
  pack: SamplePack;
  flags: Int32Array;
  samples: Int16Array;
  layout: PackLayout;
  /** Decoded zones, in order. */
  loaded: Set<number>;
  active: Set<number>;
}

interface Job {
  open: OpenPack;
  zone: number;
}

export class PackLoader {
  onProgress: (progress: PackProgress) => void = () => {};

  private readonly packs: readonly SamplePack[];
  private readonly port: { postMessage(message: PackMessage): void };
  private readonly store: BlobStore;
  private readonly client: BlobClient;
  private readonly open = new Map<number, OpenPack>();
  /** Packs that a track plays. */
  private played: OpenPack[] = [];
  private queue: Job[] = [];
  private downloads = 0;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    packs: readonly SamplePack[],
    port: { postMessage(message: PackMessage): void },
    store: BlobStore,
    client: BlobClient,
  ) {
    this.packs = packs;
    this.port = port;
    this.store = store;
    this.client = client;
  }

  /** Decoded zones of a pack, in order; for tests. */
  loadedZones(pack: number): number[] {
    return [...(this.open.get(pack)?.loaded ?? [])];
  }

  /**
   * The packs that tracks play, with their notes. A pack that no track plays any more stays in
   * memory until another one needs the room, so that undo brings it back at once.
   */
  setNotes(notes: ReadonlyMap<number, readonly GraphNote[]>): void {
    const missing = [...notes.keys()].filter((index) => !this.open.has(index));
    if (missing.length > 0) {
      for (const open of [...this.open.values()]) if (!notes.has(open.index)) this.close(open);
      for (const index of missing) this.allocate(index);
    }
    const before = this.played;
    this.played = [...notes.keys()].map((index) => this.open.get(index)!);
    if (this.played.some((open, i) => open !== before[i]) || this.played.length !== before.length) this.report();

    const loading = this.played.filter((open) => open.loaded.size < open.pack.zones.length);
    const needed = loading.map((open) => [
      ...new Set(notes.get(open.index)!.map((n) => zoneForNote(open.pack, n.pitch, n.velocity))),
    ]);
    // Packs take turns, so that none is silent until the others are complete.
    this.queue = [needed, loading.map((open, i) => wholeKeyboard(open.pack, new Set(needed[i])))].flatMap((zones) =>
      takeTurns(zones.map((list, i) => list.filter((z) => !isKnown(loading[i], z)).map((zone) => ({ open: loading[i], zone })))),
    );
    this.pump();
  }

  private allocate(index: number): void {
    const pack = this.packs[index];
    const layout = packLayout(pack.zones);
    const buffer = new SharedArrayBuffer(layout.bytes);
    const flags = new Int32Array(buffer, 0, pack.zones.length);
    this.open.set(index, { index, pack, flags, samples: new Int16Array(buffer), layout, loaded: new Set(), active: new Set() });
    for (const zone of pack.zones) this.store.pin("packs", zone.flac_hash);
    this.port.postMessage({ type: "pack", pack: index, data: { buffer, offsets: layout.offsets } });
  }

  private close(open: OpenPack): void {
    this.open.delete(open.index);
    for (const zone of open.pack.zones) this.store.unpin("packs", zone.flac_hash);
    this.port.postMessage({ type: "pack", pack: open.index, data: null });
  }

  private pump(): void {
    while (this.downloads < MAX_DOWNLOADS) {
      const job = this.queue.shift();
      if (job === undefined) return;
      this.downloads += 1;
      job.open.active.add(job.zone);
      void this.load(job);
    }
  }

  private async load(job: Job): Promise<void> {
    const { open, zone: index } = job;
    const zone = open.pack.zones[index];
    const isClosed = () => this.open.get(open.index) !== open;
    let failed = false;
    try {
      let bytes = await this.store.readAll("packs", zone.flac_hash);
      if (bytes?.byteLength !== zone.flac_bytes) {
        // Missing, or cut short by a crash.
        if (bytes) await this.store.remove("packs", zone.flac_hash);
        bytes = await this.client.get("packs", zone.flac_hash);
        if (!bytes) throw new Error(`sample ${zone.flac_hash} is not on the server`);
        await this.store.put("packs", zone.flac_hash, bytes);
      }
      if (!isClosed()) {
        const at = open.layout.offsets[index];
        const frames = decodeFlac16(bytes, open.samples.subarray(at, at + zone.frames * 2));
        if (frames !== zone.frames) throw new Error(`sample ${zone.flac_hash} has ${frames} frames`);
        Atomics.store(open.flags, index, 1);
        open.loaded.add(index);
        if (this.played.includes(open)) this.report();
      }
    } catch (error) {
      failed = true;
      console.warn(`[daw-audio] ${error instanceof Error ? error.message : String(error)}`);
      if (this.played.includes(open) && !isClosed()) this.queue.push(job);
      this.retryTimer ??= setTimeout(() => {
        this.retryTimer = null;
        this.pump();
      }, RETRY_MS);
    }
    open.active.delete(index);
    this.downloads -= 1;
    // Do not hammer a server that just failed: go on only when the timer fires.
    if (!failed && this.retryTimer === null) this.pump();
  }

  private report(): void {
    const packs: Record<number, { loaded: number; total: number }> = {};
    let [loaded, total] = [0, 0];
    for (const open of this.played) {
      packs[open.index] = { loaded: open.loaded.size, total: open.pack.zones.length };
      loaded += open.loaded.size;
      total += open.pack.zones.length;
    }
    this.onProgress({ loaded, total, packs });
  }
}

const isKnown = (open: OpenPack, zone: number) => open.loaded.has(zone) || open.active.has(zone);

/** The first of every list, then the second of every list, and so on. */
function takeTurns<T>(lists: T[][]): T[] {
  const longest = Math.max(0, ...lists.map((list) => list.length));
  return Array.from({ length: longest }, (_, i) => lists.flatMap((list) => list.slice(i, i + 1))).flat();
}

/** A medium layer of every key first, from the middle out: then nothing is silent. */
function wholeKeyboard(pack: SamplePack, except: ReadonlySet<number>): number[] {
  const layers = pack.layer_velocities.length;
  const middle = Math.floor(layers / 2);
  return pack.zones
    .map((zone, index) => ({ index, layer: Math.abs((index % layers) - middle), key: Math.abs(zone.root - MIDDLE_C) }))
    .filter((z) => !except.has(z.index))
    .sort((a, b) => a.layer - b.layer || a.key - b.key)
    .map((z) => z.index);
}
