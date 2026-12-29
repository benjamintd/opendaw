/**
 * The password in front of the whole site until the release: page, assets, API and WebSocket.
 *
 * It fails closed. Only `ACCESS_GATE: "off"` opens it, and without a password nobody gets in.
 *
 * Browsers sign in with HTTP Basic auth (any user name, which becomes the display name). They
 * then get a signed cookie, because the app's own `Authorization: Bearer` header replaces the
 * Basic one, and a WebSocket cannot send either. Other clients send `X-Site-Password`.
 */
import { mintGateCookie, verifyGateCookie } from "./auth";
import { fromBase64Url, truncateUtf8, utf8 } from "./bytes";
import * as L from "./limits";

const COOKIE = "__Host-daw-gate";
const PASSWORD_HEADER = "x-site-password";

/** The only thing that strangers can read. It says how to sign in, and nothing about the site. */
const PASSWORD_REQUIRED = `Password required.

Programs send the password in an "X-Site-Password" header. "Authorization: Bearer" stays free
for the token. Whoever gave you this address knows the password.
`;

export type GateResult =
  /** `name` is null when no person signed in: the gate is off, or a tool sent the password. */
  { ok: true; name: string | null; setCookie: string | null } | { ok: false; response: Response };

async function samePassword(given: string, expected: string): Promise<boolean> {
  // Hashes have equal lengths, which `timingSafeEqual` needs, and hide the length of the password.
  const [a, b] = await Promise.all([given, expected].map((text) => crypto.subtle.digest("SHA-256", utf8(text))));
  return crypto.subtle.timingSafeEqual(a!, b!);
}

function readBasic(header: string | null): { name: string; password: string } | null {
  const encoded = /^Basic ([A-Za-z0-9+/]+)=*$/i.exec(header ?? "")?.[1];
  const bytes = encoded && fromBase64Url(encoded.replaceAll("+", "-").replaceAll("/", "_"));
  if (!bytes) return null;
  const text = new TextDecoder().decode(bytes);
  const colon = text.indexOf(":");
  if (colon < 0) return null;
  const name = truncateUtf8(text.slice(0, colon).trim(), L.MAX_DISPLAY_NAME_BYTES);
  return { name: name || "Guest", password: text.slice(colon + 1) };
}

function readCookie(header: string | null): string | null {
  for (const part of (header ?? "").split(";")) {
    const [name, value] = part.trim().split("=", 2);
    if (name === COOKIE && value) return value;
  }
  return null;
}

const refuse = (status: number, message: string, headers: HeadersInit = {}): GateResult => ({
  ok: false,
  response: new Response(message, { status, headers: { "Cache-Control": "no-store", ...headers } }),
});

export async function checkGate(request: Request, env: Env, nowMs: number): Promise<GateResult> {
  if ((env.ACCESS_GATE as string) === "off") return { ok: true, name: null, setCookie: null };
  const expected = env.SITE_PASSWORD;
  if (!expected) {
    console.error(JSON.stringify({ event: "gate_without_password" }));
    return refuse(503, "Not available");
  }
  // The password is part of the key, so a new password signs everyone out.
  const secret = `${env.EDGE_TOKEN_SECRET}\0${expected}`;

  const cookie = readCookie(request.headers.get("cookie"));
  const name = cookie && (await verifyGateCookie(secret, cookie, nowMs));
  if (name) return { ok: true, name, setCookie: null };

  const header = request.headers.get(PASSWORD_HEADER);
  if (header !== null && (await samePassword(header, expected))) return { ok: true, name: null, setCookie: null };

  const basic = readBasic(request.headers.get("authorization"));
  if (basic && (await samePassword(basic.password, expected))) {
    const value = await mintGateCookie(secret, basic.name, nowMs);
    const setCookie = `${COOKIE}=${value}; Path=/; Max-Age=${L.GATE_COOKIE_TTL_MS / 1_000}; Secure; HttpOnly; SameSite=Lax`;
    return { ok: true, name: basic.name, setCookie };
  }
  return refuse(401, PASSWORD_REQUIRED, { "WWW-Authenticate": 'Basic realm="Private preview", charset="UTF-8"' });
}
