import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import worker from "../src/index";
import { OPERATIONS, matchRoute, type Schema } from "../src/operations";
import { TableId } from "../src/protocol";
import {
  ORIGIN,
  api,
  connect,
  createAgent,
  human,
  newId,
  newSongId,
  okJson,
  pushBatch,
  sync,
  trackWrites,
  Actor,
} from "./helpers";

const BUILD = {
  build_id: "abc123",
  catalog_hash: "c".repeat(64),
  downloads: [{ target: "x86_64-unknown-linux-musl", path: "/cli/abc123/daw-x86_64-unknown-linux-musl", sha256: "d".repeat(64), bytes: 5 }],
};
const get = (path: string, vars: Record<string, string> = {}, headers: Record<string, string> = {}) =>
  worker.fetch(new Request(`${ORIGIN}${path}`, { headers }) as Parameters<typeof worker.fetch>[0], { ...env, ...vars } as unknown as Env);

/** Where `value` breaks the documented schema. */
function mismatches(schema: Schema, value: unknown, at = "$"): string[] {
  const types = schema.type === undefined ? null : [schema.type].flat();
  const type = value === null ? "null" : Array.isArray(value) ? "array" : Number.isInteger(value) ? "integer" : typeof value;
  if (types && !types.includes(type)) return [`${at} is ${type}, not ${types.join(" or ")}`];
  if (schema.enum && !schema.enum.includes(value)) return [`${at} is not one of ${schema.enum.join(", ")}`];
  if (type === "array") return (value as unknown[]).flatMap((item, i) => mismatches(schema.items ?? {}, item, `${at}[${i}]`));
  if (type !== "object" || !schema.properties) return [];
  const object = value as Record<string, unknown>;
  const missing = (schema.required ?? []).filter((key) => !(key in object)).map((key) => `${at}.${key} is missing`);
  const inner = Object.entries(object).flatMap(([key, item]) => {
    const property = schema.properties![key];
    return property ? mismatches(property, item, `${at}.${key}`) : [`${at}.${key} is undocumented`];
  });
  return [...missing, ...inner];
}
const output = (route: string): Schema => OPERATIONS.find((o) => o.route === route)!.output;

describe("the front door for agents", () => {
  it("explains itself in /llms.txt", async () => {
    const response = await get("/llms.txt", { ACCESS_GATE: "on", BUILD_INFO: JSON.stringify(BUILD) }, { "X-Site-Password": "test-site-password" });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/markdown");
    const text = await response.text();
    expect(text).toContain(`${ORIGIN}${BUILD.downloads[0]!.path}`);
    expect(text).toContain(BUILD.downloads[0]!.sha256);
    expect(text).toContain("DAW_SITE_PASSWORD");
    expect(text).not.toContain("test-site-password");
    expect(text).not.toMatch(/undefined|\$\{|\[object/);

    const open = await (await get("/llms.txt")).text();
    expect(open).toContain("no downloads");
    expect(open).not.toMatch(/password/i);
  });

  it("lists every route with the build", async () => {
    const listed = await okJson<{ build_id: string; operations: { method: string; path: string }[] }>(
      await get("/api/v1", { BUILD_INFO: JSON.stringify(BUILD) }),
    );
    expect(listed.build_id).toBe("abc123");
    expect(mismatches(output("GET /api/v1"), listed)).toEqual([]);
    for (const [i, { method, path }] of listed.operations.entries()) {
      const real = path.replace(":song_id", "s1").replace(/:(id|file)/, "x");
      expect(matchRoute(method, real)?.route, path).toBe(OPERATIONS[i]!.route);
    }
  });

  it("points to the docs from the page, unknown routes and errors", async () => {
    const songId = newSongId();
    for (const path of ["/", "/api/v2", `/api/v1/songs/${songId}/nope`, `/api/v1/songs/${songId}/sync`]) {
      expect((await get(path)).headers.get("link"), path).toContain("</llms.txt>");
    }
    const { message } = (await (await get("/api/v1/nope")).json()) as { message: string };
    expect(message).toContain("GET /api/v1");
    expect((await exports.default.fetch(`${ORIGIN}/api/v1`, { method: "DELETE" })).status).toBe(404);
  });

  it("tells a program without the password how to send it, and nothing more", async () => {
    for (const path of ["/", "/llms.txt", "/api/v1", "/cli/abc123/daw"]) {
      const response = await get(path, { ACCESS_GATE: "on" });
      expect(response.status).toBe(401);
      expect(response.headers.get("link")).toBeNull();
      const text = await response.text();
      expect(text).toContain("X-Site-Password");
      expect(text).not.toMatch(/garageblood|song|llms/i);
    }
  });

  it("describes answers and requests as they are", async () => {
    const songId = newSongId();
    const { secret_token: token } = await createAgent(songId);
    const first = await sync(songId, token);
    const actor = new Actor(first.assigned_actor_id);
    const trackId = newId();
    const added = await pushBatch(songId, token, actor.batch(trackWrites(trackId)));

    // The documented example, filled in.
    const batches = OPERATIONS.find((o) => o.route === "POST batches")!;
    const example = structuredClone(batches.input.examples![0]) as unknown as ReturnType<Actor["batch"]>;
    Object.assign(example, { batch_id: newId(), hlc: actor.tick() });
    example.writes[0]![0].entity_id = trackId;
    expect(mismatches(batches.input, example)).toEqual([]);
    const ack = await okJson(await api(songId, token, "POST", "batches", example));

    const owner = await human(songId);
    const answers: [string, unknown][] = [
      ["POST batches", added],
      ["POST batches", ack],
      ["GET sync", await sync(songId, token)],
      ["GET history", await okJson(await api(songId, token, "GET", "history"))],
      ["GET agent-tokens", await okJson(await api(songId, owner, "GET", "agent-tokens"))],
      ["POST ws-ticket", await okJson(await api(songId, token, "POST", "ws-ticket"))],
      ["POST batches/:id/revert", await okJson(await api(songId, token, "POST", `batches/${example.batch_id}/revert`, { new_batch_id: newId() }))],
      ["POST assets/exists", await okJson(await api(songId, first.asset_token, "POST", "assets/exists", { chunk_hashes: [], peaks_hashes: [] }))],
    ];
    for (const [route, answer] of answers) expect(mismatches(output(route), answer), route).toEqual([]);
  });

  it("names every field of every table", async () => {
    const { tables } = await okJson<{ tables: { table: number; name: string; fields: { name: string; type: string }[] }[] }>(await get("/api/v1"));
    expect(tables).toHaveLength(Object.keys(TableId).length);
    expect(tables.find((t) => t.name === "track")!.fields[4]).toEqual({ field_id: 4, name: "gain_db", type: "finite_f32" });
    for (const t of tables) expect(t.fields.length > 0, t.name).toBe(!["plugin_param", "pad_sample"].includes(t.name));
  });

  it("says which build it is in the WebSocket welcome", async () => {
    const songId = newSongId();
    const { welcome } = await (await connect(songId, await human(songId))).hello();
    expect(welcome).toMatchObject({ build_id: "dev", catalog_hash: null });
  });
});
