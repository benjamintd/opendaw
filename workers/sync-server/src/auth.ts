/**
 * Stateless edge credentials (ADR 0002 §2.5.A, §2.8):
 *
 * - human JWT (HS256), bound to one song
 * - `daw_asset_…`  15 min HMAC token for R2 routes
 * - `daw_ticket_…` 30 s HMAC WebSocket ticket (the Song DO enforces single use)
 * - `daw_agent_<secret>`, whose secret ends in an HMAC over `song_id`. The Song DO still
 *   authenticates it against `agent_tokens`; the HMAC only stops made-up tokens from
 *   creating or waking arbitrary DOs. Rotating EDGE_TOKEN_SECRET invalidates all of them.
 */
import { blake3 } from "@noble/hashes/blake3.js";
import { bytesToHex, fromBase64Url, parseUuid, toBase64Url, truncateUtf8, utf8, utf8Length } from "./bytes";
import * as L from "./limits";
import type { ActorKind, Role } from "./protocol";

export interface HumanIdentity {
  kind: "human";
  user_id: string;
  role: Role;
  display_name: string;
}

/** An agent token that passed the edge check but not yet the DO lookup. */
export interface AgentCredential {
  kind: "agent";
  token_hash: string;
}

export type EdgeIdentity = HumanIdentity | AgentCredential;

export interface TicketClaims {
  song_id: string;
  jti: string;
  exp_ms: number;
  actor_kind: ActorKind;
  /** `user_id` for humans, `token_id` for agents. */
  subject: string;
  role: Role;
  display_name: string;
}

const AGENT_PREFIX = "daw_agent_";
const ASSET_PREFIX = "daw_asset_";
const TICKET_PREFIX = "daw_ticket_";

type Purpose = "jwt" | "asset" | "ticket" | "agent" | "gate";

async function hmacKey(secret: string): Promise<CryptoKey> {
  // An unset secret must never verify anything.
  if (!secret) throw new Error("missing signing secret");
  return crypto.subtle.importKey("raw", utf8(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
}

/** Domain separation keeps one token type from being replayed as another. */
function signedText(purpose: Purpose, text: string): Uint8Array<ArrayBuffer> {
  return utf8(purpose === "jwt" ? text : `daw-${purpose}-v1\0${text}`);
}

async function sign(secret: string, purpose: Purpose, text: string): Promise<string> {
  const mac = await crypto.subtle.sign("HMAC", await hmacKey(secret), signedText(purpose, text));
  return toBase64Url(new Uint8Array(mac));
}

async function verify(secret: string, purpose: Purpose, text: string, signature: string): Promise<boolean> {
  const mac = fromBase64Url(signature);
  if (!mac) return false;
  return crypto.subtle.verify("HMAC", await hmacKey(secret), mac, signedText(purpose, text));
}

function decodeJson(segment: string): Record<string, unknown> | null {
  const bytes = fromBase64Url(segment);
  if (!bytes) return null;
  try {
    const value: unknown = JSON.parse(new TextDecoder().decode(bytes));
    return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

async function mint(secret: string, purpose: Purpose, prefix: string, claims: object): Promise<string> {
  const payload = toBase64Url(utf8(JSON.stringify(claims)));
  return `${prefix}${payload}.${await sign(secret, purpose, payload)}`;
}

async function open(
  secret: string,
  purpose: Purpose,
  prefix: string,
  token: string,
): Promise<Record<string, unknown> | null> {
  if (!token.startsWith(prefix)) return null;
  const [payload, signature, ...rest] = token.slice(prefix.length).split(".");
  if (!payload || !signature || rest.length > 0) return null;
  return (await verify(secret, purpose, payload, signature)) ? decodeJson(payload) : null;
}

export function isRole(value: unknown): value is Role {
  return value === "editor" || value === "viewer";
}

export async function verifyJwt(
  secret: string,
  token: string,
  songId: string,
  nowMs: number,
): Promise<HumanIdentity | null> {
  const [header, payload, signature, ...rest] = token.split(".");
  if (!header || !payload || !signature || rest.length > 0) return null;
  if (decodeJson(header)?.alg !== "HS256") return null;
  if (!(await verify(secret, "jwt", `${header}.${payload}`, signature))) return null;
  const claims = decodeJson(payload);
  if (!claims || claims.song_id !== songId || !isRole(claims.role)) return null;
  if (typeof claims.exp !== "number" || !(claims.exp * 1_000 > nowMs)) return null;
  const { user_id: userId, display_name: displayName } = claims;
  if (typeof userId !== "string" || userId === "" || utf8Length(userId) > L.MAX_USER_ID_BYTES) return null;
  if (typeof displayName !== "string") return null;
  return {
    kind: "human",
    user_id: userId,
    role: claims.role,
    display_name: truncateUtf8(displayName, L.MAX_DISPLAY_NAME_BYTES),
  };
}

/** Same format as the tokens of an outside issuer, for people who signed in at the gate. */
export async function mintJwt(
  secret: string,
  songId: string,
  identity: Omit<HumanIdentity, "kind">,
  nowMs: number,
): Promise<string> {
  const encode = (value: object) => toBase64Url(utf8(JSON.stringify(value)));
  const exp = Math.floor((nowMs + L.SESSION_JWT_TTL_MS) / 1_000);
  const text = `${encode({ alg: "HS256", typ: "JWT" })}.${encode({ song_id: songId, ...identity, exp })}`;
  return `${text}.${await sign(secret, "jwt", text)}`;
}

export function mintGateCookie(secret: string, name: string, nowMs: number): Promise<string> {
  return mint(secret, "gate", "", { name, exp_ms: nowMs + L.GATE_COOKIE_TTL_MS });
}

/** The name the person signed in with. */
export async function verifyGateCookie(secret: string, cookie: string, nowMs: number): Promise<string | null> {
  const claims = await open(secret, "gate", "", cookie);
  if (typeof claims?.name !== "string" || typeof claims.exp_ms !== "number") return null;
  return claims.exp_ms > nowMs ? claims.name : null;
}

export function mintAssetToken(secret: string, songId: string, role: Role, nowMs: number): Promise<string> {
  const exp = Math.floor((nowMs + L.ASSET_TOKEN_TTL_MS) / 1_000);
  return mint(secret, "asset", ASSET_PREFIX, { song_id: songId, role, exp });
}

export async function verifyAssetToken(
  secret: string,
  token: string,
  songId: string,
  nowMs: number,
): Promise<Role | null> {
  const claims = await open(secret, "asset", ASSET_PREFIX, token);
  if (!claims || claims.song_id !== songId || !isRole(claims.role)) return null;
  return typeof claims.exp === "number" && claims.exp * 1_000 > nowMs ? claims.role : null;
}

export function mintTicket(secret: string, claims: Omit<TicketClaims, "jti" | "exp_ms">, nowMs: number): Promise<string> {
  const full: TicketClaims = { ...claims, jti: crypto.randomUUID(), exp_ms: nowMs + L.WS_TICKET_TTL_MS };
  return mint(secret, "ticket", TICKET_PREFIX, full);
}

export async function verifyTicket(
  secret: string,
  ticket: string,
  songId: string,
  nowMs: number,
): Promise<TicketClaims | null> {
  // The HMAC proves we minted the payload, so its shape is trusted.
  const claims = (await open(secret, "ticket", TICKET_PREFIX, ticket)) as TicketClaims | null;
  return claims && claims.song_id === songId && claims.exp_ms > nowMs ? claims : null;
}

export async function mintAgentToken(secret: string, songId: string): Promise<{ token: string; token_hash: string }> {
  const random = toBase64Url(crypto.getRandomValues(new Uint8Array(32)));
  const token = `${AGENT_PREFIX}${random}.${await sign(secret, "agent", `${songId}\0${random}`)}`;
  return { token, token_hash: hashAgentToken(token) };
}

export function isAgentToken(token: string): boolean {
  return token.startsWith(AGENT_PREFIX);
}

function hashAgentToken(token: string): string {
  return bytesToHex(blake3(utf8(token)));
}

export async function verifyAgentToken(
  secret: string,
  token: string,
  songId: string,
): Promise<AgentCredential | null> {
  const [random, signature, ...rest] = token.slice(AGENT_PREFIX.length).split(".");
  if (!random || !signature || rest.length > 0) return null;
  if (!(await verify(secret, "agent", `${songId}\0${random}`, signature))) return null;
  return { kind: "agent", token_hash: hashAgentToken(token) };
}

/** Stable per-user actor for human HTTP callers (WebSockets get a fresh one per upgrade). */
export function humanHttpActorId(songId: string, userId: string): string {
  const hex = bytesToHex(blake3(utf8(`daw-http-actor-v1\0${songId}\0${userId}`)).subarray(0, 16));
  const uuid = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20)}`;
  return parseUuid(uuid)!;
}
