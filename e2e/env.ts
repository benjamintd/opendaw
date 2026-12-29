import { createHmac } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const DAW_BIN = path.resolve(REPO, process.env.DAW_BIN ?? "target/debug/daw");
// Set both ports to run beside another checkout.
export const WORKER_PORT = Number(process.env.E2E_WORKER_PORT ?? 8797);
export const WEB_PORT = Number(process.env.E2E_WEB_PORT ?? 4187);
export const WEB_URL = `http://127.0.0.1:${WEB_PORT}`;

/** Only ever given to a throwaway local worker. */
export const SECRETS = { JWT_SECRET: "e2e-only-jwt-secret-0123456789abcdef", EDGE_TOKEN_SECRET: "e2e-only-edge-secret-0123456789abcdef", ACCESS_GATE: "off" };

const b64 = (value: string) => Buffer.from(value).toString("base64url");

export function mintJwt(songId: string, name: string, role: "editor" | "viewer" = "editor"): string {
  const claims = {
    song_id: songId,
    user_id: name.toLowerCase(),
    role,
    display_name: name,
    exp: Math.floor(Date.now() / 1_000) + 3_600,
  };
  const body = `${b64(JSON.stringify({ alg: "HS256", typ: "JWT" }))}.${b64(JSON.stringify(claims))}`;
  return `${body}.${createHmac("sha256", SECRETS.JWT_SECRET).update(body).digest("base64url")}`;
}
