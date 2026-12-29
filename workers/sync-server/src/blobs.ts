/** Stateless R2 chunk and peaks routes (ADR 0002 §2.5.C). These never touch the Song DO. */
import { blake3 } from "@noble/hashes/blake3.js";
import { bytesToHex, parseHash } from "./bytes";
import { HttpError, readCapped, readJsonObject } from "./http";
import * as L from "./limits";

export type BlobKind = "chunks" | "peaks";

const MAX_BLOB_BYTES: Record<BlobKind, number> = { chunks: L.MAX_CHUNK_BYTES, peaks: L.MAX_PEAKS_BYTES };

function blobKey(songId: string, kind: BlobKind, hash: string): string {
  return `songs/${songId}/${kind}/${hash}`;
}

function requireHash(raw: unknown): string {
  const hash = parseHash(raw);
  if (!hash) throw new HttpError(400, "bad_request", "hash must be 64 hex characters");
  return hash;
}

export async function putBlob(
  request: Request,
  env: Env,
  songId: string,
  kind: BlobKind,
  rawHash: string,
): Promise<Response> {
  const hash = requireHash(rawHash);
  const bytes = await readCapped(request, MAX_BLOB_BYTES[kind]);
  if (bytesToHex(blake3(bytes)) !== hash) {
    throw new HttpError(400, "bad_request", "body does not match the BLAKE3 hash in the URL");
  }
  await env.AUDIO_BUCKET.put(blobKey(songId, kind, hash), bytes);
  return Response.json({ hash }, { status: 201 });
}

export async function getBlob(env: Env, songId: string, kind: BlobKind, rawHash: string): Promise<Response> {
  return serveObject(env, blobKey(songId, kind, requireHash(rawHash)));
}

/**
 * A recording of a sample pack (ADR 0016 §2.2.B). Shared by all songs, and only written by
 * `tools/packs/upload.mjs`. The hashes are public: they are part of the app.
 */
export async function getPackFile(env: Env, rawHash: string): Promise<Response> {
  return serveObject(env, `packs/${requireHash(rawHash)}`);
}

async function serveObject(env: Env, key: string): Promise<Response> {
  const object = await env.AUDIO_BUCKET.get(key);
  if (!object) throw new HttpError(404, "not_found", "blob not found");
  return new Response(object.body, {
    headers: {
      "Content-Type": "application/octet-stream",
      "Content-Length": String(object.size),
      "Cross-Origin-Resource-Policy": "cross-origin",
      "Cache-Control": "private, max-age=31536000, immutable",
      "X-Content-Type-Options": "nosniff",
      ETag: object.httpEtag,
    },
  });
}

export async function blobsExist(request: Request, env: Env, songId: string): Promise<Response> {
  const body = await readJsonObject(request);
  const { chunk_hashes: chunks, peaks_hashes: peaks } = body;
  if (!Array.isArray(chunks) || !Array.isArray(peaks)) {
    throw new HttpError(400, "bad_request", "chunk_hashes and peaks_hashes must be arrays");
  }
  if (chunks.length + peaks.length > L.MAX_EXISTS_HASHES) {
    throw new HttpError(422, "limit_exceeded", `at most ${L.MAX_EXISTS_HASHES} hashes per request`);
  }
  const missing = async (kind: BlobKind, raw: unknown[]): Promise<string[]> => {
    const hashes = [...new Set(raw.map(requireHash))];
    const found = await Promise.all(hashes.map((hash) => env.AUDIO_BUCKET.head(blobKey(songId, kind, hash))));
    return hashes.filter((_, i) => found[i] === null);
  };
  const [missingChunks, missingPeaks] = await Promise.all([missing("chunks", chunks), missing("peaks", peaks)]);
  return Response.json({ missing_chunks: missingChunks, missing_peaks: missingPeaks });
}
