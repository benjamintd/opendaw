import { listDurableObjectIds } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { blake3 } from "@noble/hashes/blake3.js";
import { describe, expect, it } from "vitest";
import { bytesToHex, utf8 } from "../src/bytes";
import worker from "../src/index";
import * as L from "../src/limits";
import { HASH, ORIGIN, api, createAgent, human, jwt, newId, newSongId, okJson, sync, upgrade } from "./helpers";

const hashOf = (bytes: Uint8Array) => bytesToHex(blake3(bytes));
const soon = () => Math.floor(Date.now() / 1_000) + 60;

describe("human JWTs", () => {
  it("rejects cross-song use on every route without creating a DO", async () => {
    const [mine, theirs] = [newSongId(), newSongId()];
    const token = await human(mine);
    const routes: [string, string][] = [
      ["GET", "sync"],
      ["GET", "history"],
      ["POST", "batches"],
      ["POST", `batches/${newId()}/revert`],
      ["POST", "ws-ticket"],
      ["GET", "agent-tokens"],
      ["POST", "agent-tokens"],
      ["DELETE", `agent-tokens/${newId()}`],
      ["POST", "assets/exists"],
      ["GET", `assets/${HASH("aa")}`],
      ["PUT", `assets/${HASH("aa")}`],
      ["GET", `peaks/${HASH("aa")}`],
      ["PUT", `peaks/${HASH("aa")}`],
    ];
    for (const [method, path] of routes) {
      const body = method === "GET" ? undefined : "{}";
      expect((await api(theirs, token, method, path, body)).status, `${method} ${path}`).toBe(401);
      expect((await api(theirs, null, method, path, body)).status, `${method} ${path}`).toBe(401);
    }
    const ids = await listDurableObjectIds(env.SONG_DO);
    expect(ids.some((id) => id.equals(env.SONG_DO.idFromName(theirs)))).toBe(false);
  });

  it("serves sample packs read-only, without a song", async () => {
    const bytes = utf8("a recording");
    await env.AUDIO_BUCKET.put(`packs/${hashOf(bytes)}`, bytes);
    const request = (path: string, method = "GET") =>
      worker.fetch(new Request(`${ORIGIN}/api/v1/packs/${path}`, { method, body: method === "PUT" ? "x" : null }), env);
    const found = await request(hashOf(bytes));
    expect(found.status).toBe(200);
    expect(new Uint8Array(await found.arrayBuffer())).toEqual(bytes);
    expect(found.headers.get("cache-control")).toBe("private, max-age=31536000, immutable");
    expect((await request(HASH("ab"))).status).toBe(404);
    expect((await request("nope")).status).toBe(400);
    expect((await request(hashOf(bytes), "PUT")).status).toBe(404);
    expect((await request(hashOf(bytes), "DELETE")).status).toBe(404);
  });

  it("rejects expired, unsigned, mis-signed and malformed tokens", async () => {
    const songId = newSongId();
    const claims = { song_id: songId, user_id: "u", role: "editor", display_name: "U", exp: soon() };
    const status = async (token: string) => (await api(songId, token, "GET", "sync")).status;
    expect(await status(await jwt(claims))).toBe(200);
    expect(await status(await jwt({ ...claims, exp: soon() - 120 }))).toBe(401);
    expect(await status(await jwt({ ...claims, exp: undefined }))).toBe(401);
    expect(await status(await jwt({ ...claims, role: "owner" }))).toBe(401);
    expect(await status(await jwt({ ...claims, user_id: "" }))).toBe(401);
    expect(await status(await jwt(claims, { secret: "wrong" }))).toBe(401);
    expect(await status(await jwt(claims, { alg: "none" }))).toBe(401);
    expect(await status("daw_agent_made.up")).toBe(401);
  });

  it("404s unknown routes and malformed song ids", async () => {
    const songId = newSongId();
    const token = await human(songId);
    expect((await api(songId, token, "GET", "nope")).status).toBe(404);
    expect((await api("a%2Fb", token, "GET", "sync")).status).toBe(404);
    expect((await api("x".repeat(65), token, "GET", "sync")).status).toBe(404);
    expect((await api(songId, token, "GET", "ws?ticket=x")).status).toBe(426);
    expect((await upgrade(songId, "x")).status).toBe(401);
  });
});

describe("/agent-tokens", () => {
  it("is limited to human editors", async () => {
    const songId = newSongId();
    const agent = await createAgent(songId);
    for (const token of [await human(songId, "viewer"), agent.secret_token]) {
      expect((await api(songId, token, "GET", "agent-tokens")).status).toBe(403);
      expect((await api(songId, token, "POST", "agent-tokens", { label: "x", role: "editor" })).status).toBe(403);
      expect((await api(songId, token, "DELETE", `agent-tokens/${agent.token_id}`)).status).toBe(403);
    }
  });

  it("returns the secret once, stores only its hash and caps the count", async () => {
    const songId = newSongId();
    const token = await human(songId);
    const agent = await createAgent(songId, "viewer", "mixer");
    expect(agent.secret_token).toMatch(/^daw_agent_/);
    const listed = await (await api(songId, token, "GET", "agent-tokens")).text();
    expect(listed).not.toContain(agent.secret_token);
    expect(JSON.parse(listed)).toEqual({
      tokens: [
        { token_id: agent.token_id, label: "mixer", role: "viewer", created_at_ms: expect.any(Number), revoked_at_ms: null },
      ],
    });
    // A token works for its own song only.
    expect((await api(newSongId(), agent.secret_token, "GET", "sync")).status).toBe(401);

    expect((await api(songId, token, "POST", "agent-tokens", { label: "x", role: "admin" })).status).toBe(422);
    expect((await api(songId, token, "POST", "agent-tokens", { label: "x".repeat(129), role: "editor" })).status).toBe(422);
    for (let i = 1; i < L.MAX_AGENT_TOKENS_PER_SONG; i++) await createAgent(songId);
    expect((await api(songId, token, "POST", "agent-tokens", { label: "x", role: "editor" })).status).toBe(422);
  });
});

describe.each([
  { route: "assets", prefix: "chunks", maxBytes: L.MAX_CHUNK_BYTES },
  { route: "peaks", prefix: "peaks", maxBytes: L.MAX_PEAKS_BYTES },
])("R2 /$route", ({ route, prefix, maxBytes }) => {
  it("round-trips verified blobs with an asset_token and no DO", async () => {
    const songId = newSongId();
    const agent = await createAgent(songId);
    const { asset_token: assetToken } = await sync(songId, agent.secret_token);
    const bytes = utf8(`audio for ${route}`);
    const path = `${route}/${hashOf(bytes)}`;
    expect((await api(songId, assetToken, "GET", path)).status).toBe(404);
    expect((await api(songId, assetToken, "PUT", path, bytes)).status).toBe(201);
    expect(await env.AUDIO_BUCKET.head(`songs/${songId}/${prefix}/${hashOf(bytes)}`)).not.toBeNull();

    const response = await api(songId, assetToken, "GET", path);
    expect(response.status).toBe(200);
    expect(response.headers.get("Cross-Origin-Resource-Policy")).toBe("cross-origin");
    expect(response.headers.get("Cache-Control")).toBe("private, max-age=31536000, immutable");
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(bytes);

    // Agent secrets need a DO lookup, so R2 routes reject them.
    expect((await api(songId, agent.secret_token, "GET", path)).status).toBe(401);
    expect((await api(newSongId(), assetToken, "GET", path)).status).toBe(401);
  });

  it("does not wake the DO", async () => {
    const songId = newSongId();
    const token = await human(songId);
    const bytes = utf8("no wakeups");
    await api(songId, token, "PUT", `${route}/${hashOf(bytes)}`, bytes);
    await (await api(songId, token, "GET", `${route}/${hashOf(bytes)}`)).arrayBuffer();
    await api(songId, token, "POST", "assets/exists", { chunk_hashes: [], peaks_hashes: [] });
    const songDoExists = async () =>
      (await listDurableObjectIds(env.SONG_DO)).some((id) => id.equals(env.SONG_DO.idFromName(songId)));
    expect(await songDoExists()).toBe(false);
    await sync(songId, token);
    expect(await songDoExists()).toBe(true);
  });

  it("stores nothing on a hash mismatch, a malformed hash or a viewer", async () => {
    const songId = newSongId();
    const bytes = utf8("honest");
    const hash = hashOf(utf8("other"));
    expect((await api(songId, await human(songId), "PUT", `${route}/${hash}`, bytes)).status).toBe(400);
    expect((await api(songId, await human(songId), "PUT", `${route}/nothex`, bytes)).status).toBe(400);
    const viewer = await human(songId, "viewer");
    expect((await api(songId, viewer, "PUT", `${route}/${hashOf(bytes)}`, bytes)).status).toBe(403);
    const { asset_token: viewerAssetToken } = await sync(songId, viewer);
    expect((await api(songId, viewerAssetToken, "PUT", `${route}/${hashOf(bytes)}`, bytes)).status).toBe(403);
    expect((await env.AUDIO_BUCKET.list({ prefix: `songs/${songId}/` })).objects).toEqual([]);
  });

  it("accepts exactly the cap and stops reading an unsized stream past it", async () => {
    const songId = newSongId();
    const token = await human(songId);
    const full = new Uint8Array(maxBytes).fill(7);
    expect((await api(songId, token, "PUT", `${route}/${hashOf(full)}`, full)).status).toBe(201);

    const chunk = new Uint8Array(65_536);
    let pulled = 0;
    const endless = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled += chunk.length;
        if (pulled > maxBytes * 4) controller.close();
        else controller.enqueue(chunk.slice());
      },
    });
    // Called directly: aborting the loopback pipe of `exports.default` makes workerd log noise.
    const request = new Request<unknown, IncomingRequestCfProperties>(`${ORIGIN}/api/v1/songs/${songId}/${route}/${HASH("aa")}`, {
      method: "PUT",
      headers: { Authorization: `Bearer ${token}` },
      body: endless,
    });
    expect((await worker.fetch(request, env)).status).toBe(413);
    expect(pulled).toBeLessThan(maxBytes * 2);
  });
});

describe("POST /assets/exists", () => {
  it("reports missing blobs per kind and caps the request", async () => {
    const songId = newSongId();
    const token = await human(songId);
    const bytes = utf8("present");
    const present = hashOf(bytes);
    await api(songId, token, "PUT", `assets/${present}`, bytes);
    const exists = (chunk_hashes: string[], peaks_hashes: string[]) =>
      api(songId, token, "POST", "assets/exists", { chunk_hashes, peaks_hashes });
    expect(await okJson(await exists([present, HASH("aa")], [present]))).toEqual({
      missing_chunks: [HASH("aa")],
      missing_peaks: [present],
    });
    const many = Array.from({ length: 129 }, (_, i) => i.toString(16).padStart(64, "0"));
    expect((await exists(many.slice(0, 128), [])).status).toBe(200);
    expect((await exists(many, [])).status).toBe(422);
    expect((await exists(["zz"], [])).status).toBe(400);
  });
});
