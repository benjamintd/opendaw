/**
 * Content-addressed blob cache over OPFS (ADR 0003 §2.4): 2 GB LRU that never evicts blobs of
 * the open song or of takes that have not reached R2.
 *
 * When OPFS is missing or full, blobs live in RAM instead: unpinned ones in a small LRU, and
 * pinned ones (an unsaved take) for as long as they are pinned.
 */
import { memoryHandle, type BlobFs, type BlobHandle, type BlobKind } from "./blobFs.ts";

export const MAX_CACHE_BYTES = 2 * 1024 ** 3;
export const MAX_RAM_BYTES = 64 * 1024 ** 2;
/** 16 voices, each with its current and next chunk open, plus headroom. */
const MAX_OPEN_HANDLES = 48;

export type CacheKind = Exclude<BlobKind, "pending">;
type Key = `${CacheKind}/${string}`;

interface Entry {
  bytes: number;
  /** Monotonic use counter, not wall time. */
  used: number;
}

function keyOf(kind: CacheKind, hash: string): Key {
  return `${kind}/${hash}`;
}

function splitKey(key: Key): [CacheKind, string] {
  const at = key.indexOf("/");
  return [key.slice(0, at) as CacheKind, key.slice(at + 1)];
}

export class BlobStore {
  private readonly fs: BlobFs | null;
  private readonly maxBytes: number;
  private readonly maxRamBytes: number;
  private readonly disk = new Map<Key, Entry>();
  private readonly ram = new Map<Key, Uint8Array>();
  /** Insertion order is LRU order. */
  private readonly handles = new Map<Key, BlobHandle>();
  private readonly opening = new Map<Key, Promise<BlobHandle | null>>();
  private readonly pins = new Map<Key, number>();
  private referenced: ReadonlySet<string> = new Set();
  private diskBytes = 0;
  private useCounter = 0;
  private dirty = false;
  /** Serialises writes and evictions, so concurrent puts cannot overshoot the cap. */
  private writeChain: Promise<unknown> = Promise.resolve();

  constructor(fs: BlobFs | null, limits: { maxBytes?: number; maxRamBytes?: number } = {}) {
    this.fs = fs;
    this.maxBytes = limits.maxBytes ?? MAX_CACHE_BYTES;
    this.maxRamBytes = limits.maxRamBytes ?? MAX_RAM_BYTES;
  }

  /** Rebuilds the index from the files themselves; `cache_lru.json` only supplies recency. */
  async load(): Promise<void> {
    if (!this.fs) return;
    let used: Record<string, number> = {};
    try {
      const json = await this.fs.readIndex();
      const parsed: unknown = json ? JSON.parse(json) : null;
      if (parsed && typeof parsed === "object" && "used" in parsed) {
        used = (parsed as { used: Record<string, number> }).used ?? {};
      }
    } catch {
      // A torn or locked index costs only recency.
    }
    for (const kind of ["chunks", "peaks", "packs"] as const) {
      for (const { name, size } of await this.fs.list(kind)) {
        const key = keyOf(kind, name);
        const lastUsed = Number.isSafeInteger(used[key]) ? used[key] : 0;
        this.disk.set(key, { bytes: size, used: lastUsed });
        this.diskBytes += size;
        this.useCounter = Math.max(this.useCounter, lastUsed);
      }
    }
  }

  async saveIndex(): Promise<void> {
    if (!this.fs || !this.dirty) return;
    this.dirty = false;
    const used = Object.fromEntries([...this.disk].map(([key, e]) => [key, e.used]));
    await this.fs.writeIndex(JSON.stringify({ version: 1, used })).catch(() => undefined);
  }

  /** Hashes (chunks and peaks) of the open song. */
  setReferenced(hashes: ReadonlySet<string>): void {
    this.referenced = hashes;
  }

  isReferenced(hash: string): boolean {
    return this.referenced.has(hash);
  }

  pin(kind: CacheKind, hash: string): void {
    const key = keyOf(kind, hash);
    this.pins.set(key, (this.pins.get(key) ?? 0) + 1);
  }

  unpin(kind: CacheKind, hash: string): void {
    const key = keyOf(kind, hash);
    const left = (this.pins.get(key) ?? 0) - 1;
    if (left > 0) this.pins.set(key, left);
    else this.pins.delete(key);
    this.trimRam();
  }

  has(kind: CacheKind, hash: string): boolean {
    const key = keyOf(kind, hash);
    return this.disk.has(key) || this.ram.has(key);
  }

  /** Whether the blob would survive a reload. */
  isDurable(kind: CacheKind, hash: string): boolean {
    return this.disk.has(keyOf(kind, hash));
  }

  put(kind: CacheKind, hash: string, bytes: Uint8Array): Promise<void> {
    const run = this.writeChain.then(() => this.putNow(keyOf(kind, hash), bytes));
    this.writeChain = run.catch(() => undefined);
    return run;
  }

  private async putNow(key: Key, bytes: Uint8Array): Promise<void> {
    if (this.disk.has(key)) {
      this.touch(key);
      return;
    }
    if (this.fs && (await this.makeRoom(bytes.byteLength))) {
      const [kind, hash] = splitKey(key);
      try {
        await this.fs.write(kind, hash, bytes);
        this.disk.set(key, { bytes: bytes.byteLength, used: 0 });
        this.diskBytes += bytes.byteLength;
        this.ram.delete(key);
        this.touch(key);
        return;
      } catch {
        // Quota or lock: keep the bytes in RAM.
      }
    }
    this.ram.delete(key);
    this.ram.set(key, bytes);
    this.trimRam();
  }

  private touch(key: Key): void {
    const entry = this.disk.get(key);
    if (!entry) return;
    entry.used = ++this.useCounter;
    this.dirty = true;
  }

  private evictable(key: Key): boolean {
    return !this.pins.has(key) && !this.referenced.has(splitKey(key)[1]);
  }

  private async makeRoom(bytes: number): Promise<boolean> {
    if (this.diskBytes + bytes <= this.maxBytes) return true;
    const victims = [...this.disk].filter(([key]) => this.evictable(key)).sort((a, b) => a[1].used - b[1].used);
    for (const [key] of victims) {
      await this.removeKey(key);
      if (this.diskBytes + bytes <= this.maxBytes) return true;
    }
    return false;
  }

  private trimRam(): void {
    let total = 0;
    for (const bytes of this.ram.values()) total += bytes.byteLength;
    for (const [key, bytes] of this.ram) {
      if (total <= this.maxRamBytes) return;
      if (this.pins.has(key)) continue;
      this.closeHandle(key);
      this.ram.delete(key);
      total -= bytes.byteLength;
    }
  }

  /** Deletes a blob, unless another tab has it open. */
  remove(kind: CacheKind, hash: string): Promise<void> {
    const run = this.writeChain.then(() => this.removeKey(keyOf(kind, hash)));
    this.writeChain = run.catch(() => undefined);
    return run;
  }

  private async removeKey(key: Key): Promise<void> {
    this.closeHandle(key);
    this.ram.delete(key);
    const entry = this.disk.get(key);
    if (!entry || !this.fs) return;
    const [kind, hash] = splitKey(key);
    try {
      await this.fs.remove(kind, hash);
    } catch {
      return;
    }
    this.disk.delete(key);
    this.diskBytes -= entry.bytes;
    this.dirty = true;
  }

  private closeHandle(key: Key): void {
    this.handles.get(key)?.close();
    this.handles.delete(key);
  }

  /** The open handle, or `null` if {@link open} has not finished for this blob. */
  peek(kind: CacheKind, hash: string): BlobHandle | null {
    const key = keyOf(kind, hash);
    const handle = this.handles.get(key);
    if (!handle) return null;
    this.handles.delete(key);
    this.handles.set(key, handle);
    return handle;
  }

  /**
   * Opens a blob for synchronous reads. A blob whose size is not `expectedBytes` was cut short
   * by a crash: it is deleted and reported missing so it can be fetched again.
   */
  open(kind: CacheKind, hash: string, expectedBytes?: number): Promise<BlobHandle | null> {
    const key = keyOf(kind, hash);
    const ready = this.peek(kind, hash);
    if (ready) return Promise.resolve(ready);
    let pending = this.opening.get(key);
    if (!pending) {
      pending = this.openNow(key, expectedBytes).finally(() => this.opening.delete(key));
      this.opening.set(key, pending);
    }
    return pending;
  }

  private async openNow(key: Key, expectedBytes?: number): Promise<BlobHandle | null> {
    const [kind, hash] = splitKey(key);
    const inRam = this.ram.get(key);
    const handle = inRam ? memoryHandle(inRam) : ((await this.fs?.open(kind, hash)) ?? null);
    if (!handle || (expectedBytes !== undefined && handle.size !== expectedBytes)) {
      handle?.close();
      await this.remove(kind, hash);
      this.disk.delete(key);
      return null;
    }
    this.touch(key);
    this.handles.set(key, handle);
    for (const oldest of this.handles.keys()) {
      if (this.handles.size <= MAX_OPEN_HANDLES) break;
      this.closeHandle(oldest);
    }
    return handle;
  }

  async readAll(kind: CacheKind, hash: string): Promise<Uint8Array<ArrayBuffer> | null> {
    if (!this.has(kind, hash)) return null;
    const handle = await this.open(kind, hash);
    if (!handle) return null;
    const bytes = new Uint8Array(handle.size);
    return handle.read(bytes, 0) === bytes.byteLength ? bytes : null;
  }

  // ─── Pending take manifests ───────────────────────────────────────────────

  async writePending(name: string, json: string): Promise<boolean> {
    if (!this.fs) return false;
    try {
      await this.fs.write("pending", name, new TextEncoder().encode(json));
      return true;
    } catch {
      return false;
    }
  }

  async removePending(name: string): Promise<void> {
    await this.fs?.remove("pending", name).catch(() => undefined);
  }

  async readPending(): Promise<string[]> {
    if (!this.fs) return [];
    const out: string[] = [];
    for (const { name } of await this.fs.list("pending")) {
      const handle = await this.fs.open("pending", name);
      if (!handle) continue;
      const bytes = new Uint8Array(handle.size);
      handle.read(bytes, 0);
      handle.close();
      out.push(new TextDecoder().decode(bytes));
    }
    return out;
  }
}
