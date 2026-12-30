/** Stateless Worker router: authenticates at the edge, then calls the Song DO or R2, or serves the web app. */
import {
  isAgentToken,
  isRole,
  mintAgentToken,
  mintAssetToken,
  mintJwt,
  mintTicket,
  verifyAgentToken,
  verifyAssetToken,
  verifyJwt,
  verifyTicket,
  type EdgeIdentity,
  type HumanIdentity,
} from "./auth";
import { blobsExist, getBlob, getPackFile, putBlob } from "./blobs";
import { buildInfo, buildVersion } from "./build-info";
import { parseUuid, truncateUtf8 } from "./bytes";
import { SongMetaField, TrackField } from "./fields";
import { checkGate } from "./gate";
import { HttpError, errorResponse, readJsonObject, readText } from "./http";
import * as L from "./limits";
import { llmsText } from "./llms";
import { describeApi, matchRoute } from "./operations";
import { ProtocolError, TableId, type CellEntry, type Role } from "./protocol";
import { TICKET_HEADER, type Outcome, type SongDurableObject } from "./song-do";
import { asText } from "./validator";

export { SongDurableObject } from "./song-do";

const SONG_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
/** Where agents look first (PRD 0017 §3.1). */
const DOCS_LINK = '</llms.txt>; rel="alternate"; type="text/markdown", </api/v1>; rel="service-desc"; type="application/json"';

function bearer(request: Request): string {
  const token = /^Bearer (\S+)$/i.exec(request.headers.get("authorization") ?? "")?.[1];
  if (!token) throw new HttpError(401, "unauthenticated", "missing bearer token");
  return token;
}

/**
 * A `daw` from before protocol 5. It fails on cells it does not know, with a message that helps
 * nobody, so it is told to update instead. Newer ones say which protocol they speak.
 */
function isOutdatedDaw(request: Request): boolean {
  return request.headers.get("user-agent") === "daw-cli" && !request.headers.has(L.PROTOCOL_HEADER);
}

function isGrooveCell({ key }: CellEntry): boolean {
  return (
    key.table === TableId.Groove ||
    (key.table === TableId.Track && key.field_id === TrackField.GrooveMode) ||
    (key.table === TableId.SongMeta && key.field_id >= SongMetaField.DefaultGrooveId)
  );
}

function rejectToken(): never {
  throw new HttpError(401, "unauthenticated", "invalid or expired token");
}

/** Human JWT or agent token. Both are bound to `songId` before any DO is addressed. */
async function authenticate(request: Request, env: Env, songId: string): Promise<EdgeIdentity> {
  const token = bearer(request);
  const identity = isAgentToken(token)
    ? await verifyAgentToken(env.EDGE_TOKEN_SECRET, token, songId)
    : await verifyJwt(env.JWT_SECRET, token, songId, Date.now());
  return identity ?? rejectToken();
}

async function authenticateHumanEditor(request: Request, env: Env, songId: string): Promise<HumanIdentity> {
  const identity = await authenticate(request, env, songId);
  if (identity.kind !== "human" || identity.role !== "editor") {
    throw new HttpError(403, "forbidden", "only human editors may manage agent tokens");
  }
  return identity;
}

/** R2 routes: human JWT or `asset_token`. Agent tokens would need a DO lookup, so they don't work here. */
async function authenticateBlob(request: Request, env: Env, songId: string, needs: Role): Promise<void> {
  const token = bearer(request);
  const nowMs = Date.now();
  const role =
    (await verifyAssetToken(env.EDGE_TOKEN_SECRET, token, songId, nowMs)) ??
    (await verifyJwt(env.JWT_SECRET, token, songId, nowMs))?.role ??
    rejectToken();
  if (needs === "editor" && role !== "editor") throw new HttpError(403, "forbidden", "editor role required");
}

function parseUintParam(url: URL, name: string, fallback: number): number {
  const raw = url.searchParams.get(name);
  if (raw === null) return fallback;
  const value = /^\d+$/.test(raw) ? Number(raw) : NaN;
  if (!Number.isSafeInteger(value)) throw new HttpError(400, "bad_request", `${name} must be an unsigned integer`);
  return value;
}

function requireUuid(raw: unknown, name: string): string {
  const id = parseUuid(raw);
  if (!id) throw new HttpError(400, "bad_request", `${name} must be a UUID`);
  return id;
}

/** Unwraps an RPC outcome, turning rejections into their HTTP response. */
function respond<T>(outcome: Outcome<T>, toBody: (value: T) => unknown = (value) => value): Response {
  return outcome.ok ? Response.json(toBody(outcome.value)) : errorResponse(outcome.status, outcome.error);
}

async function createWsTicket(request: Request, env: Env, songId: string, song: SongStub): Promise<Response> {
  const identity = await authenticate(request, env, songId);
  let subject: string;
  let role: Role;
  let displayName: string;
  if (identity.kind === "human") {
    ({ user_id: subject, role, display_name: displayName } = identity);
  } else {
    const agent = await song().describeAgent(identity);
    if (!agent.ok) return errorResponse(agent.status, agent.error);
    ({ token_id: subject, role, display_name: displayName } = agent.value);
  }
  const claims = { song_id: songId, actor_kind: identity.kind, subject, role, display_name: displayName };
  return Response.json({ ticket: await mintTicket(env.EDGE_TOKEN_SECRET, claims, Date.now()) });
}

async function upgradeWs(request: Request, env: Env, songId: string, url: URL, song: SongStub): Promise<Response> {
  if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") {
    throw new HttpError(426, "bad_request", "expected a WebSocket upgrade");
  }
  const ticket = url.searchParams.get("ticket") ?? "";
  const claims = (await verifyTicket(env.EDGE_TOKEN_SECRET, ticket, songId, Date.now())) ?? rejectToken();
  // Fresh headers: nothing the client sent can pose as verified claims.
  const headers = { Upgrade: "websocket", [TICKET_HEADER]: encodeURIComponent(JSON.stringify(claims)) };
  return song().fetch("https://song-do/ws", { headers });
}

/** Everyone who knows the site password may edit every song. Without the gate there is no such route. */
async function createSession(request: Request, env: Env, name: string | null): Promise<Response> {
  if (name === null) throw new HttpError(404, "not_found", "no such route");
  const { song_id: songId } = await readJsonObject(request);
  if (typeof songId !== "string" || !SONG_ID_RE.test(songId)) {
    throw new HttpError(400, "bad_request", "song_id must be 1 to 64 characters of A-Z a-z 0-9 _ -");
  }
  const userId = truncateUtf8(name.toLowerCase(), L.MAX_USER_ID_BYTES);
  const identity = { user_id: userId, role: "editor", display_name: name } as const;
  const token = await mintJwt(env.JWT_SECRET, songId, identity, Date.now());
  return Response.json({ token }, { headers: { "Cache-Control": "no-store" } });
}

/** The web app. The isolation headers give it `SharedArrayBuffer`, which the audio engine needs. */
async function serveApp(request: Request, env: Env): Promise<Response> {
  const asset = await env.ASSETS.fetch(request);
  const response = new Response(asset.body, asset);
  response.headers.set("Cross-Origin-Opener-Policy", "same-origin");
  response.headers.set("Cross-Origin-Embedder-Policy", "require-corp");
  response.headers.set("X-Content-Type-Options", "nosniff");
  response.headers.set("X-Robots-Tag", "noindex");
  // Never in a shared cache: that would serve it to people without the password.
  response.headers.set("Cache-Control", "private, no-cache");
  if (new URL(request.url).pathname === "/") response.headers.set("Link", DOCS_LINK);
  return response;
}

type SongStub = () => DurableObjectStub<SongDurableObject>;

async function dispatch(request: Request, env: Env, name: string | null): Promise<Response> {
  const url = new URL(request.url);
  if (url.pathname === "/llms.txt" && request.method === "GET") {
    const headers = { "Content-Type": "text/markdown; charset=utf-8", "Cache-Control": "private, no-cache" };
    return new Response(llmsText(url.origin, buildInfo(env), (env.ACCESS_GATE as string) !== "off"), { headers });
  }
  if (!url.pathname.startsWith("/api/")) return serveApp(request, env);
  const matched = matchRoute(request.method, url.pathname);
  if (!matched) throw new HttpError(404, "not_found", "no such route; GET /api/v1 lists them, and /llms.txt explains them");
  const { route, songId, id } = matched;
  const song: SongStub = () => env.SONG_DO.getByName(songId);

  switch (route) {
    case "GET /api/v1":
      return Response.json({ ...buildVersion(env), ...describeApi() });
    case "POST /api/v1/session":
      return createSession(request, env, name);
    case "GET /api/v1/packs/:file":
      return getPackFile(env, id);
    case "POST ws-ticket":
      return createWsTicket(request, env, songId, song);
    case "GET ws":
      return upgradeWs(request, env, songId, url, song);
    case "GET sync": {
      const identity = await authenticate(request, env, songId);
      const outcome = await song().sync(identity, parseUintParam(url, "since_seq", 0));
      if (!outcome.ok) return errorResponse(outcome.status, outcome.error);
      if (isOutdatedDaw(request) && outcome.value.delta.cells.some(isGrooveCell)) {
        const message = `this song uses grooves, which this version of daw cannot read; get the current one as ${url.origin}/llms.txt says`;
        return errorResponse(400, { code: "unsupported_protocol", message });
      }
      const { role, ...body } = outcome.value;
      const assetToken = await mintAssetToken(env.EDGE_TOKEN_SECRET, songId, role, Date.now());
      return Response.json({ ...body, asset_token: assetToken, ...buildVersion(env) });
    }
    case "GET history": {
      const identity = await authenticate(request, env, songId);
      const limit = parseUintParam(url, "limit", L.DEFAULT_HISTORY_PAGE_ENTRIES);
      if (limit < 1 || limit > L.MAX_HISTORY_PAGE_ENTRIES) {
        throw new HttpError(422, "limit_exceeded", `limit must be in 1..=${L.MAX_HISTORY_PAGE_ENTRIES}`);
      }
      return respond(await song().history(identity, limit, parseUintParam(url, "before_seq", Number.MAX_SAFE_INTEGER)));
    }
    case "POST batches": {
      const identity = await authenticate(request, env, songId);
      const json = await readText(request, L.MAX_BATCH_JSON_BYTES);
      return respond(await song().applyBatchJson(identity, json));
    }
    case "POST batches/:id/revert": {
      const identity = await authenticate(request, env, songId);
      const target = requireUuid(id, "batch_id");
      const body = await readJsonObject(request);
      const newBatchId = requireUuid(body.new_batch_id, "new_batch_id");
      const label = body.label == null ? null : asText(body.label, L.MAX_STRING_BYTES, "label");
      return respond(await song().revert(identity, target, newBatchId, label));
    }
    case "GET agent-tokens":
      return respond(await song().listAgentTokens(await authenticateHumanEditor(request, env, songId)));
    case "POST agent-tokens": {
      const identity = await authenticateHumanEditor(request, env, songId);
      const body = await readJsonObject(request);
      const label = asText(body.label, L.MAX_STRING_BYTES, "label");
      if (!isRole(body.role)) throw new HttpError(422, "invalid_batch", "role must be editor or viewer");
      const { token, token_hash: tokenHash } = await mintAgentToken(env.EDGE_TOKEN_SECRET, songId);
      const outcome = await song().createAgentToken(identity, tokenHash, label, body.role);
      return respond(outcome, (created) => ({ ...created, secret_token: token }));
    }
    case "DELETE agent-tokens/:id": {
      const identity = await authenticateHumanEditor(request, env, songId);
      const outcome = await song().revokeAgentToken(identity, requireUuid(id, "token_id"));
      if (outcome.ok && outcome.value === null) throw new HttpError(404, "not_found", "no such agent token");
      return respond(outcome);
    }
    case "POST assets/exists":
      await authenticateBlob(request, env, songId, "viewer");
      return blobsExist(request, env, songId);
    case "PUT assets/:id":
    case "PUT peaks/:id":
      await authenticateBlob(request, env, songId, "editor");
      return putBlob(request, env, songId, route.includes(" assets/") ? "chunks" : "peaks", id);
    case "GET assets/:id":
    case "GET peaks/:id":
      await authenticateBlob(request, env, songId, "viewer");
      return getBlob(env, songId, route.includes(" assets/") ? "chunks" : "peaks", id);
    default:
      // Does not compile when a listed route has no case.
      return route satisfies never;
  }
}

async function handle(request: Request, env: Env, name: string | null): Promise<Response> {
  const response = await answer(request, env, name);
  if (response.status < 400 || !new URL(request.url).pathname.startsWith("/api/")) return response;
  // A copy, because the headers of an answer from the Durable Object are read-only.
  const error = new Response(response.body, response);
  error.headers.set("Link", DOCS_LINK);
  return error;
}

async function answer(request: Request, env: Env, name: string | null): Promise<Response> {
  try {
    return await dispatch(request, env, name);
  } catch (error) {
    if (error instanceof HttpError) return errorResponse(error.status, { code: error.code, message: error.message });
    if (error instanceof ProtocolError) return errorResponse(error.status, error.toBody());
    return internalError(request, error);
  }
}

function internalError(request: Request, error: unknown): Response {
  const detail = error instanceof Error ? (error.stack ?? error.message) : String(error);
  console.error(JSON.stringify({ event: "unhandled_error", method: request.method, error: detail }));
  return errorResponse(500, { code: "internal", message: "internal error" });
}

export default {
  async fetch(request, env): Promise<Response> {
    try {
      const gate = await checkGate(request, env, Date.now());
      if (!gate.ok) return gate.response;
      const response = await handle(request, env, gate.name);
      if (gate.setCookie === null || response.webSocket) return response;
      const signedIn = new Response(response.body, response);
      signedIn.headers.append("Set-Cookie", gate.setCookie);
      return signedIn;
    } catch (error) {
      return internalError(request, error);
    }
  },
} satisfies ExportedHandler<Env>;
