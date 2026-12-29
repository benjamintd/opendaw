import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { fromBase64Url, toBase64Url, utf8 } from "../src/bytes";
import worker from "../src/index";
import { ORIGIN, human, newSongId, okJson } from "./helpers";

const PASSWORD = "test-site-password";
const gated = { ...env, ACCESS_GATE: "on" } as unknown as Env;
const basic = (name: string, password: string) =>
  `Basic ${toBase64Url(utf8(`${name}:${password}`)).replaceAll("-", "+").replaceAll("_", "/")}`;

function visit(path: string, headers: Record<string, string> = {}, init: RequestInit = {}, bindings: Env = gated) {
  const request = new Request(`${ORIGIN}${path}`, { ...init, headers });
  return worker.fetch(request as Parameters<typeof worker.fetch>[0], bindings);
}

async function signIn(name = "Zoé"): Promise<string> {
  const response = await visit("/", { Authorization: basic(name, PASSWORD) });
  const setCookie = response.headers.get("set-cookie")!;
  expect(setCookie).toMatch(/^__Host-daw-gate=[^;]+; Path=\/; Max-Age=2592000; Secure; HttpOnly; SameSite=Lax$/);
  return setCookie.split(";")[0]!;
}

describe("the site password", () => {
  it("covers the page, files, API and WebSocket, even for valid tokens", async () => {
    const songId = newSongId();
    const token = await human(songId);
    for (const path of ["/", "/index.html", "/assets/x.js", "/wasm/daw_worklet.wasm", `/api/v1/songs/${songId}/sync`]) {
      const response = await visit(path, { Authorization: `Bearer ${token}` });
      expect(response.status, path).toBe(401);
      expect(response.headers.get("www-authenticate")).toContain("Basic");
      expect(response.headers.get("set-cookie")).toBeNull();
    }
    expect((await visit(`/api/v1/songs/${songId}/ws?ticket=x`, { Upgrade: "websocket" })).status).toBe(401);
    expect((await visit("/api/v1/session", {}, { method: "POST", body: "{}" })).status).toBe(401);
  });

  it("refuses wrong passwords and forged, expired or outdated cookies", async () => {
    for (const authorization of [basic("a", "wrong"), basic("a", ""), basic("a", `${PASSWORD} `), "Basic !!", "Basic YQ=="]) {
      expect((await visit("/", { Authorization: authorization })).status, authorization).toBe(401);
    }
    expect((await visit("/", { "X-Site-Password": "wrong" })).status).toBe(401);

    const cookie = await signIn();
    const [name, value] = cookie.split("=") as [string, string];
    const [payload, signature] = value.split(".") as [string, string];
    const claims = JSON.parse(new TextDecoder().decode(fromBase64Url(payload)!)) as object;
    const forged = toBase64Url(utf8(JSON.stringify({ ...claims, name: "Admin" })));
    for (const bad of [`${name}=${forged}.${signature}`, `${name}=${payload}`, `${name}=`, `other=${value}`]) {
      expect((await visit("/", { Cookie: bad })).status, bad).toBe(401);
    }
    const newPassword = { ...gated, SITE_PASSWORD: "changed" } as Env;
    expect((await visit("/", { Cookie: cookie }, {}, newPassword)).status).toBe(401);
  });

  it("stays shut without a password, and for any setting but off", async () => {
    const empty = { ...gated, SITE_PASSWORD: "" } as Env;
    expect((await visit("/", { Authorization: basic("a", "") }, {}, empty)).status).toBe(503);
    const typo = { ...gated, ACCESS_GATE: "OFF" } as unknown as Env;
    expect((await visit("/", {}, {}, typo)).status).toBe(401);
  });

  it("lets the app use the API with the cookie, and tools with a header", async () => {
    const cookie = await signIn();
    const songId = newSongId();
    const body = JSON.stringify({ song_id: songId });
    const { token } = await okJson<{ token: string }>(await visit("/api/v1/session", { Cookie: cookie }, { method: "POST", body }));
    const sync = `/api/v1/songs/${songId}/sync`;
    expect((await visit(sync, { Cookie: cookie, Authorization: `Bearer ${token}` })).status).toBe(200);
    expect((await visit(sync, { "X-Site-Password": PASSWORD, Authorization: `Bearer ${token}` })).status).toBe(200);
    // The site password alone opens no song.
    expect((await visit(sync, { "X-Site-Password": PASSWORD })).status).toBe(401);
    const bad = await visit("/api/v1/session", { Cookie: cookie }, { method: "POST", body: '{"song_id":"../x"}' });
    expect(bad.status).toBe(400);
  });

  it("hands out no tokens when the gate is off", async () => {
    const open = { ...gated, ACCESS_GATE: "off" } as unknown as Env;
    const body = JSON.stringify({ song_id: "s1" });
    const headers = { Authorization: basic("a", PASSWORD) };
    expect((await visit("/api/v1/session", headers, { method: "POST", body }, open)).status).toBe(404);
  });
});
