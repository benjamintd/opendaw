/**
 * Dedicated Export Web Worker (PRD 0011 Phase 1).
 *
 * - Lazy-loads `daw_export` WASM (~220 KB, no ResidentPool, no rustfft).
 * - Reads OPFS `/chunks/` strictly read-only (`getFile().arrayBuffer()`); NEVER writes `/chunks/`
 *   or `cache_lru.json` (avoids SyncAccessHandle lock contention with IoCore).
 * - Spools rendered WAV bytes to OPFS `/export-tmp/<jobId>/output.wav` with `O(1)` RAM,
 *   sweeping stale `/export-tmp/*` directories on boot, and cancels cleanly within 1 batch.
 */

import initExportWasm, { WasmOfflineExporter } from "../../wasm/daw_export/daw_export.js";
import type { ExportChunkNeed, ExportWorkerRequest, ExportWorkerResponse } from "./exportJob";

const QUANTA_PER_BATCH = 128; // ~340 ms of audio per step for responsive cancel & progress
const EXPORT_TMP_DIR = "export-tmp";
const OPFS_CHUNKS_DIR = "chunks";

let wasmReady: Promise<unknown> | null = null;
let cancelled = false;

function ensureWasm(): Promise<unknown> {
  if (!wasmReady) wasmReady = initExportWasm();
  return wasmReady;
}

/** Sweeps stale `/export-tmp/*` directories left by previous crashed tabs on worker boot. */
async function sweepStaleScratch(): Promise<void> {
  try {
    const root = await navigator.storage?.getDirectory?.();
    if (!root) return;
    const tmp = await root.getDirectoryHandle(EXPORT_TMP_DIR);
    // @ts-expect-error Async iterable `entries()` is standard on OPFS FileSystemDirectoryHandle in browsers.
    for await (const [name] of tmp.entries()) {
      await tmp.removeEntry(name, { recursive: true }).catch(() => undefined);
    }
  } catch {
    // Directory doesn't exist yet or OPFS unavailable
  }
}

/** Strictly read-only lookup from OPFS `/chunks/<chunkHash>`. Never acquires a write lock! */
async function readChunkFromOpfsReadOnly(chunkHash: string): Promise<Uint8Array | null> {
  try {
    const root = await navigator.storage?.getDirectory?.();
    if (!root) return null;
    const chunksDir = await root.getDirectoryHandle(OPFS_CHUNKS_DIR);
    const fh = await chunksDir.getFileHandle(chunkHash);
    const file = await fh.getFile();
    return new Uint8Array(await file.arrayBuffer());
  } catch {
    return null;
  }
}

async function fetchChunkBytes(need: ExportChunkNeed, apiBaseUrl: string, songId: string, token: string): Promise<Uint8Array> {
  const cached = await readChunkFromOpfsReadOnly(need.chunkHash);
  if (cached) return cached;
  const base = apiBaseUrl.replace(/\/+$/, "");
  const headers: Record<string, string> = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  const resp = await fetch(`${base}/songs/${encodeURIComponent(songId)}/assets/${encodeURIComponent(need.chunkHash)}`, {
    headers,
  });
  if (!resp.ok) {
    throw new Error("Missing audio chunk — retry");
  }
  return new Uint8Array(await resp.arrayBuffer());
}

interface SpoolSink {
  write(bytes: Uint8Array): Promise<void>;
  close(): Promise<{ opfsFileName: string | null; blob: Blob | null; byteLength: number }>;
  abort(): Promise<void>;
}

async function createSpoolSink(jobId: string): Promise<SpoolSink> {
  try {
    const root = await navigator.storage?.getDirectory?.();
    if (root) {
      const tmp = await root.getDirectoryHandle(EXPORT_TMP_DIR, { create: true });
      const jobDir = await tmp.getDirectoryHandle(jobId, { create: true });
      const fileName = "output.wav";
      const fh = await jobDir.getFileHandle(fileName, { create: true });
      // Prefer synchronous access handle in dedicated worker (supported on Chrome, Safari, Firefox!).
      const syncHandle =
        typeof (fh as unknown as { createSyncAccessHandle?: () => Promise<{ write(buf: Uint8Array, opts?: { at: number }): number; flush(): void; close(): void }> }).createSyncAccessHandle === "function"
          ? await (fh as unknown as { createSyncAccessHandle(): Promise<{ write(buf: Uint8Array, opts?: { at: number }): number; flush(): void; close(): void }> }).createSyncAccessHandle()
          : null;
      if (syncHandle) {
        let offset = 0;
        return {
          async write(bytes: Uint8Array) {
            if (bytes.byteLength === 0) return;
            syncHandle.write(bytes, { at: offset });
            offset += bytes.byteLength;
          },
          async close() {
            syncHandle.flush();
            syncHandle.close();
            return { opfsFileName: fileName, blob: null, byteLength: offset };
          },
          async abort() {
            try {
              syncHandle.close();
            } catch {
              // ignore
            }
            await tmp.removeEntry(jobId, { recursive: true }).catch(() => undefined);
          },
        };
      }
    }
  } catch {
    // Fall back to Blob parts when OPFS is unavailable
  }

  const parts: BlobPart[] = [];
  let byteLength = 0;
  return {
    async write(bytes: Uint8Array) {
      if (bytes.byteLength === 0) return;
      parts.push(new Uint8Array(bytes));
      byteLength += bytes.byteLength;
    },
    async close() {
      return { opfsFileName: null, blob: new Blob(parts, { type: "audio/wav" }), byteLength };
    },
    async abort() {
      parts.length = 0;
    },
  };
}

function post(msg: ExportWorkerResponse): void {
  self.postMessage(msg);
}

void sweepStaleScratch();

self.onmessage = (ev: MessageEvent<ExportWorkerRequest | { type: "cancel" }>) => {
  const msg = ev.data;
  if (msg.type === "cancel") {
    cancelled = true;
    return;
  }
  if (msg.type === "start") {
    cancelled = false;
    void runExport(msg);
  }
};

async function runExport(req: ExportWorkerRequest): Promise<void> {
  let sink: SpoolSink | null = null;
  let exporter: WasmOfflineExporter | null = null;
  try {
    await ensureWasm();
    if (cancelled) {
      post({ type: "cancelled" });
      return;
    }

    exporter = new WasmOfflineExporter(
      req.graphBytes,
      req.startSample,
      req.endSample,
      req.format,
      req.selectedTrackId ?? undefined,
    );

    // 1. Register assets and hydrate + verify every required chunk (fail closed on any mismatch).
    const registered = new Set<string>();
    const totalChunks = req.chunkNeeds.length;
    for (let i = 0; i < totalChunks; i += 1) {
      if (cancelled) {
        post({ type: "cancelled" });
        return;
      }
      const need = req.chunkNeeds[i];
      if (!registered.has(need.assetHash)) {
        exporter.register_asset(need.assetHash, need.channels, need.totalSamples);
        registered.add(need.assetHash);
      }
      const bytes = await fetchChunkBytes(need, req.apiBaseUrl, req.songId, req.token);
      exporter.load_chunk(need.assetHash, need.chunkIndex, need.chunkHash, bytes);
      post({ type: "progress", percent: Math.round(((i + 1) / Math.max(1, totalChunks)) * 10) });
    }

    // 2. Spool RIFF/WAVE header + streamed quantum batches to OPFS `/export-tmp/<jobId>/output.wav`.
    sink = await createSpoolSink(req.jobId);
    await sink.write(exporter.wav_header());

    const totalFrames = Math.max(1, req.endSample - req.startSample);
    while (true) {
      if (cancelled) {
        await sink.abort();
        post({ type: "cancelled" });
        return;
      }
      const step = exporter.step(QUANTA_PER_BATCH);
      const chunkBytes = step.wav_bytes;
      const done = step.done;
      const framesEmitted = step.frames_emitted;
      step.free();

      if (chunkBytes.byteLength > 0) {
        await sink.write(chunkBytes);
      }
      const pct = 10 + Math.min(90, Math.round((framesEmitted / totalFrames) * 90));
      post({ type: "progress", percent: pct });
      if (done) break;
    }

    const rawMetrics = exporter.finish_metrics();
    const metrics = {
      integratedLufs: rawMetrics.integrated_lufs ?? null,
      truePeakDbtp: rawMetrics.true_peak_dbtp ?? null,
      nanGuardFaults: rawMetrics.nan_guard_faults,
      pcmSha256Hex: rawMetrics.pcm_sha256_hex,
    };
    rawMetrics.free();

    const closed = await sink.close();
    sink = null;
    post({
      type: "done",
      jobId: req.jobId,
      opfsFileName: closed.opfsFileName,
      blob: closed.blob,
      byteLength: closed.byteLength,
      metrics,
    });
  } catch (err) {
    if (sink) await sink.abort();
    const msg = err instanceof Error && err.message ? err.message : "Export failed — retry";
    post({ type: "error", message: msg });
  } finally {
    exporter?.free();
  }
}
