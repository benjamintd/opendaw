/** HTTP helpers shared by the router and the blob routes. */
import * as L from "./limits";
import type { SyncErrorBody, SyncErrorCode } from "./protocol";

/** Codes for failures that exist only at the HTTP layer, outside `SyncErrorCode`. */
type HttpErrorCode = SyncErrorCode | "unauthenticated" | "not_found" | "bad_request" | "internal";

export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: HttpErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "HttpError";
  }
}

export function errorResponse(status: number, body: SyncErrorBody | { code: HttpErrorCode; message: string }): Response {
  return Response.json({ server_now_ms: null, min_hlc: null, ...body }, { status });
}

/**
 * Reads a body incrementally and stops at `maxBytes`, whatever `Content-Length` claims.
 */
export async function readCapped(request: Request, maxBytes: number): Promise<Uint8Array<ArrayBuffer>> {
  const tooLarge = () => new HttpError(413, "frame_too_large", `body exceeds ${maxBytes} bytes`);
  if (Number(request.headers.get("content-length") ?? 0) > maxBytes) throw tooLarge();
  if (!request.body) return new Uint8Array(0);
  const reader = request.body.getReader() as ReadableStreamDefaultReader<Uint8Array>;
  const chunks: Uint8Array[] = [];
  let length = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    length += value.byteLength;
    if (length > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw tooLarge();
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(length);
  let at = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, at);
    at += chunk.byteLength;
  }
  return bytes;
}

export async function readText(request: Request, maxBytes: number): Promise<string> {
  const bytes = await readCapped(request, maxBytes);
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new HttpError(400, "bad_request", "body must be valid UTF-8");
  }
}

export async function readJsonObject(request: Request): Promise<Record<string, unknown>> {
  const text = await readText(request, L.MAX_SMALL_JSON_BYTES);
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new HttpError(400, "bad_request", "malformed JSON");
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new HttpError(400, "bad_request", "body must be a JSON object");
  }
  return value as Record<string, unknown>;
}
