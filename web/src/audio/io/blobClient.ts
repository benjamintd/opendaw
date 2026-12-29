/** HTTP client for the R2 routes: a song's chunks and peaks (ADR 0002 §2.5.C), and sample packs. */
import type { AssetHash } from "../../contracts/types.ts";
import { blake3Hex } from "./assetHash.ts";
import type { CacheKind } from "./blobStore.ts";

export const MAX_ATTEMPTS = 5;
export const MAX_EXISTS_HASHES = 128;
const FIRST_BACKOFF_MS = 250;
const REQUEST_TIMEOUT_MS = 30_000;

export class BlobHttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = "BlobHttpError";
    this.status = status;
  }
}

export interface BlobClientOptions {
  /** Absolute, without a trailing slash. */
  apiBaseUrl: string;
  songId: string;
  /** Asked before every attempt, so a refreshed token is picked up. */
  getToken: () => Promise<string>;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
}

/** 401 is retried because the next attempt asks for a fresh token. */
function isRetryable(error: unknown): boolean {
  if (!(error instanceof BlobHttpError)) return true;
  return error.status >= 500 || [401, 408, 425, 429].includes(error.status);
}

function route(kind: CacheKind): string {
  return kind === "chunks" ? "assets" : kind;
}

export class BlobClient {
  private readonly api: string;
  private readonly base: string;
  private readonly getToken: () => Promise<string>;
  private readonly fetchImpl: typeof fetch;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(opts: BlobClientOptions) {
    this.api = `${opts.apiBaseUrl}/api/v1`;
    this.base = `${this.api}/songs/${encodeURIComponent(opts.songId)}`;
    this.getToken = opts.getToken;
    this.fetchImpl = opts.fetch ?? ((input, init) => globalThis.fetch(input, init));
    this.sleep = opts.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  /** Returns the blob, or `null` if the server doesn't have it. Verifies BLAKE3. */
  get(kind: CacheKind, hash: AssetHash): Promise<Uint8Array<ArrayBuffer> | null> {
    return this.retry(async () => {
      let response: Response;
      try {
        response = await this.request("GET", `${route(kind)}/${hash}`);
      } catch (error) {
        if (error instanceof BlobHttpError && error.status === 404) return null;
        throw error;
      }
      const bytes = new Uint8Array(await response.arrayBuffer());
      if (blake3Hex(bytes) !== hash) throw new Error(`${kind} ${hash} failed BLAKE3 verification`);
      return bytes;
    });
  }

  put(kind: CacheKind, hash: AssetHash, bytes: Uint8Array, signal?: AbortSignal): Promise<void> {
    return this.retry(async () => {
      const response = await this.request("PUT", `${route(kind)}/${hash}`, bytes, "application/octet-stream", signal);
      await response.body?.cancel();
    }, signal);
  }

  async missing(chunks: AssetHash[], peaks: AssetHash[]): Promise<{ chunks: Set<AssetHash>; peaks: Set<AssetHash> }> {
    const all = [
      ...[...new Set(chunks)].map((hash) => ({ hash, chunk: true })),
      ...[...new Set(peaks)].map((hash) => ({ hash, chunk: false })),
    ];
    const out = { chunks: new Set<AssetHash>(), peaks: new Set<AssetHash>() };
    for (let i = 0; i < all.length; i += MAX_EXISTS_HASHES) {
      const page = all.slice(i, i + MAX_EXISTS_HASHES);
      const body = JSON.stringify({
        chunk_hashes: page.filter((x) => x.chunk).map((x) => x.hash),
        peaks_hashes: page.filter((x) => !x.chunk).map((x) => x.hash),
      });
      const found = await this.retry(async () => {
        const response = await this.request("POST", "assets/exists", body, "application/json");
        return (await response.json()) as { missing_chunks: AssetHash[]; missing_peaks: AssetHash[] };
      });
      for (const hash of found.missing_chunks) out.chunks.add(hash);
      for (const hash of found.missing_peaks) out.peaks.add(hash);
    }
    return out;
  }

  private async retry<T>(attempt: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    for (let n = 1; ; n++) {
      try {
        return await attempt();
      } catch (error) {
        if (signal?.aborted || n >= MAX_ATTEMPTS || !isRetryable(error)) throw error;
        await this.sleep(FIRST_BACKOFF_MS * 2 ** (n - 1));
      }
    }
  }

  private async request(
    method: string,
    path: string,
    body?: Uint8Array | string,
    contentType?: string,
    signal?: AbortSignal,
  ): Promise<Response> {
    signal?.throwIfAborted();
    const headers: Record<string, string> = { Authorization: `Bearer ${await this.getToken()}` };
    if (contentType) headers["Content-Type"] = contentType;
    const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
    const response = await this.fetchImpl(`${path.startsWith("packs/") ? this.api : this.base}/${path}`, {
      method,
      headers,
      body: body as BodyInit | undefined,
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new BlobHttpError(response.status, `${method} ${path.split("/")[0]} failed with HTTP ${response.status}`);
    }
    return response;
  }
}
