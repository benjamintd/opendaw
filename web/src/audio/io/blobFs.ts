/** Minimal file API the blob store needs, and its OPFS implementation. */

export type BlobKind = "chunks" | "peaks" | "packs" | "pending";

/** An open file with synchronous positional reads. */
export interface BlobHandle {
  readonly size: number;
  read(into: Uint8Array, at: number): number;
  close(): void;
}

export interface BlobFs {
  open(kind: BlobKind, name: string): Promise<BlobHandle | null>;
  write(kind: BlobKind, name: string, bytes: Uint8Array): Promise<void>;
  remove(kind: BlobKind, name: string): Promise<void>;
  list(kind: BlobKind): Promise<{ name: string; size: number }[]>;
  readIndex(): Promise<string | null>;
  writeIndex(json: string): Promise<void>;
}

const INDEX_FILE = "cache_lru.json";

function isNotFound(error: unknown): boolean {
  return error instanceof DOMException && error.name === "NotFoundError";
}

export function memoryHandle(bytes: Uint8Array): BlobHandle {
  return {
    size: bytes.byteLength,
    read(into, at) {
      const part = bytes.subarray(at, at + into.byteLength);
      into.set(part);
      return part.byteLength;
    },
    close() {},
  };
}

// Worker-only OPFS API, missing from `lib.dom`.
interface SyncAccessHandle {
  getSize(): number;
  read(into: Uint8Array, options: { at: number }): number;
  write(from: Uint8Array, options: { at: number }): number;
  truncate(size: number): void;
  flush(): void;
  close(): void;
}

function openSync(file: FileSystemFileHandle, options?: { mode: "read-only" }): Promise<SyncAccessHandle> {
  return (
    file as unknown as { createSyncAccessHandle(o?: { mode: "read-only" }): Promise<SyncAccessHandle> }
  ).createSyncAccessHandle(options);
}

export class OpfsBlobFs implements BlobFs {
  private readonly root: FileSystemDirectoryHandle;
  private readonly dirs: Record<BlobKind, FileSystemDirectoryHandle>;

  private constructor(root: FileSystemDirectoryHandle, dirs: Record<BlobKind, FileSystemDirectoryHandle>) {
    this.root = root;
    this.dirs = dirs;
  }

  static async create(): Promise<OpfsBlobFs> {
    const root = await navigator.storage.getDirectory();
    const dir = (name: BlobKind) => root.getDirectoryHandle(name, { create: true });
    return new OpfsBlobFs(root, {
      chunks: await dir("chunks"),
      peaks: await dir("peaks"),
      packs: await dir("packs"),
      pending: await dir("pending"),
    });
  }

  async open(kind: BlobKind, name: string): Promise<BlobHandle | null> {
    let file: FileSystemFileHandle;
    try {
      file = await this.dirs[kind].getFileHandle(name);
    } catch (error) {
      if (isNotFound(error)) return null;
      throw error;
    }
    try {
      // `read-only` lets several tabs hold the same chunk; browsers without modes ignore it.
      const handle = await openSync(file, { mode: "read-only" });
      return {
        size: handle.getSize(),
        read: (into, at) => handle.read(into, { at }),
        close: () => handle.close(),
      };
    } catch {
      // Another tab holds an exclusive handle: read a snapshot instead.
      return memoryHandle(new Uint8Array(await (await file.getFile()).arrayBuffer()));
    }
  }

  async write(kind: BlobKind, name: string, bytes: Uint8Array): Promise<void> {
    await this.writeFile(this.dirs[kind], name, bytes);
  }

  private async writeFile(dir: FileSystemDirectoryHandle, name: string, bytes: Uint8Array): Promise<void> {
    const file = await dir.getFileHandle(name, { create: true });
    const handle = await openSync(file);
    let complete = false;
    try {
      handle.truncate(0);
      complete = handle.write(bytes, { at: 0 }) === bytes.byteLength;
      handle.flush();
    } finally {
      handle.close();
      if (!complete) await dir.removeEntry(name).catch(() => undefined);
    }
    if (!complete) throw new DOMException("short write", "QuotaExceededError");
  }

  async remove(kind: BlobKind, name: string): Promise<void> {
    try {
      await this.dirs[kind].removeEntry(name);
    } catch (error) {
      if (!isNotFound(error)) throw error;
    }
  }

  async list(kind: BlobKind): Promise<{ name: string; size: number }[]> {
    const out: { name: string; size: number }[] = [];
    const entries = this.dirs[kind] as unknown as { values(): AsyncIterable<FileSystemHandle> };
    for await (const entry of entries.values()) {
      if (entry.kind !== "file") continue;
      const file = await (entry as FileSystemFileHandle).getFile();
      out.push({ name: entry.name, size: file.size });
    }
    return out;
  }

  async readIndex(): Promise<string | null> {
    try {
      return await (await (await this.root.getFileHandle(INDEX_FILE)).getFile()).text();
    } catch (error) {
      if (isNotFound(error)) return null;
      throw error;
    }
  }

  async writeIndex(json: string): Promise<void> {
    await this.writeFile(this.root, INDEX_FILE, new TextEncoder().encode(json));
  }
}
