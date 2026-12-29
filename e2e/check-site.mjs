#!/usr/bin/env node
// Checks a deployed site: nothing without the password, and everything with it.
//
//   DAW_SITE_PASSWORD=… node e2e/check-site.mjs https://<site>
//
// Leaves one song called `check-<time>` behind.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { chromium } from "@playwright/test";

const origin = new URL(process.argv[2]).origin;
const password = process.env.DAW_SITE_PASSWORD;
assert(password, "set DAW_SITE_PASSWORD");
const song = `check-${Date.now()}`;
const daw = process.env.DAW_BIN ?? path.resolve(import.meta.dirname, "../target/debug/daw");
const ok = (text) => console.log(`ok  ${text}`);

const basic = (secret) => `Basic ${Buffer.from(`Checker:${secret}`).toString("base64")}`;
const page = await fetch(origin, { headers: { Authorization: basic(password) } });
assert.equal(page.status, 200);
const files = [...(await page.text()).matchAll(/(?:src|href)="(\/[^"]+)"/g)].map((m) => m[1]);
assert(files.length > 0);
const paths = ["/", "/index.html", "/nope", "/wasm/daw_worklet.wasm", ...files, `/api/v1/songs/${song}/sync`, "/api/v1/session"];
for (const p of paths) {
  for (const headers of [{}, { Authorization: basic("wrong") }, { Authorization: "Bearer x" }, { Cookie: "__Host-daw-gate=x.y" }]) {
    assert.equal((await fetch(origin + p, { headers })).status, 401, p);
  }
}
ok(`${paths.length} paths need the password`);
const closed = await new Promise((done) => {
  const socket = new WebSocket(`${origin.replace(/^http/, "ws")}/api/v1/songs/${song}/ws?ticket=x`);
  socket.onopen = () => done(false);
  socket.onerror = () => done(true);
});
assert(closed);
ok("so does the WebSocket");

const withPassword = { headers: { "X-Site-Password": password } };
const docs = await (await fetch(`${origin}/llms.txt`, withPassword)).text();
const downloads = [...docs.matchAll(/^\| `[^`]+` \| (\S+) \| `([0-9a-f]{64})` \|$/gm)];
assert.equal(downloads.length, 2);
for (const [, url, sha256] of downloads) {
  assert.equal((await fetch(url)).status, 401);
  const bytes = Buffer.from(await (await fetch(url, withPassword)).arrayBuffer());
  assert.equal(createHash("sha256").update(bytes).digest("hex"), sha256, url);
}
const api = await (await fetch(`${origin}/api/v1`, withPassword)).json();
assert.notEqual(api.build_id, "dev");
ok(`agents find the docs and two downloads of daw (build ${api.build_id})`);

const browser = await chromium.launch({
  channel: process.env.CI ? undefined : "chrome",
  args: ["--autoplay-policy=no-user-gesture-required", "--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream"],
});
const errors = [];
const join = async (username) => {
  const context = await browser.newContext({ httpCredentials: { username, password, origin }, permissions: ["microphone"] });
  const tab = await context.newPage();
  tab.on("pageerror", (e) => errors.push(e.message));
  await tab.goto(`${origin}/#song=${song}`);
  await tab.getByText(/^Synced/).waitFor({ timeout: 20_000 });
  assert.equal(await tab.evaluate(() => crossOriginIsolated), true);
  return tab;
};
try {
  const [alice, bob] = [await join("Alice"), await join("Bob")];
  ok("two people signed in, and the page is isolated");
  await alice.locator('[data-tip="Add Audio Track"]').click();
  await bob.locator("[data-testid^=track-header-]").nth(1).waitFor();
  ok("an edit reaches the other person");

  await alice.getByRole("button", { name: "+ Inst" }).click();
  await alice.getByText("Add synth").click();
  const synth = alice.locator("[data-testid^=track-header-]").filter({ hasText: "Synth 1" });
  await synth.waitFor();
  await alice.getByRole("button", { name: "Computer keys" }).click();
  await alice.keyboard.down("a");
  await alice.waitForTimeout(500);
  const isLit = await synth.locator("canvas").evaluateAll((canvases) =>
    canvases.some((canvas) => {
      const { data } = canvas.getContext("2d").getImageData(0, 0, canvas.width, canvas.height);
      return data.some((_, i) => i % 4 === 1 && data[i] > 120 && data[i] > data[i - 1] * 1.5);
    }),
  );
  await alice.keyboard.up("a");
  assert(isLit);
  await alice.getByRole("button", { name: "Computer keys" }).click();
  ok("the computer keys play a synth");

  const { token } = await alice.evaluate(
    async ([song]) => {
      const post = (url, body, token) =>
        fetch(url, { method: "POST", headers: token ? { Authorization: `Bearer ${token}` } : {}, body: JSON.stringify(body) }).then((r) => r.json());
      const session = await post("/api/v1/session", { song_id: song });
      const agent = await post(`/api/v1/songs/${song}/agent-tokens`, { label: "check", role: "editor" }, session.token);
      return { token: agent.secret_token };
    },
    [song],
  );
  const cwd = mkdtempSync(path.join(tmpdir(), "daw-check-"));
  const run = (env, ...args) =>
    spawnSync(daw, [...args, "--json"], { cwd, encoding: "utf8", env: { ...process.env, DAW_AGENT_TOKEN: token, DAW_CACHE_DIR: `${cwd}-cache`, ...env } });
  assert.notEqual(run({ DAW_SITE_PASSWORD: "" }, "pull", song, "--server", origin).status, 0);
  const cli = (...args) => {
    const { status, stdout, stderr } = run({}, ...args);
    assert.equal(status, 0, `daw ${args.join(" ")}: ${stdout}${stderr}`);
  };
  cli("pull", song, "--server", origin);
  const notes = Array.from({ length: 16 }, (_, i) =>
    `  { start_tick = ${i * 240}, length_ticks = 120, pitch = ${i % 8 === 4 ? 38 : i % 2 ? 42 : 36}, velocity = 100 },`).join("\n");
  writeFileSync(path.join(cwd, "tracks/beat.toml"),
    `name = "Beat"\nkind = "midi"\n[[plugins]]\nplugin_uri = "daw://builtin/drums"\n[[clips]]\nname = "Beat"\nstart_ticks = 0\nlength_ticks = 3840\nnotes = [\n${notes}\n]\n`);
  cli("push", "-m", "Add a beat");
  const beat = bob.locator("[data-testid^=track-header-]").filter({ hasText: "Beat" });
  await beat.waitFor();
  ok("the CLI needs the password too, and its beat shows up");

  // One second of a tone, to send audio through R2.
  const wav = Buffer.alloc(44 + 96_000);
  wav.write("RIFF", 0);
  wav.writeUInt32LE(36 + 96_000, 4);
  wav.write("WAVEfmt ", 8);
  [[16, 4, 16], [20, 2, 1], [22, 2, 1], [24, 4, 48_000], [28, 4, 96_000], [32, 2, 2], [34, 2, 16]].forEach(([at, size, n]) => wav.writeUIntLE(n, at, size));
  wav.write("data", 36);
  wav.writeUInt32LE(96_000, 40);
  for (let i = 0; i < 48_000; i += 1) wav.writeInt16LE(Math.round(8_000 * Math.sin((2 * Math.PI * 440 * i) / 48_000)), 44 + i * 2);
  writeFileSync(path.join(cwd, "tone.wav"), wav);
  writeFileSync(path.join(cwd, "tracks/tone.toml"), 'name = "Tone"\n');
  cli("push", "-m", "Add a track");
  const audio = bob.waitForResponse((r) => /\/assets\/[0-9a-f]{64}$/.test(r.url()) && r.ok(), { timeout: 20_000 });
  cli("import", "tone.wav", "--track", "Tone", "--at-bar", "1");
  cli("push", "-m", "Add a tone");
  await bob.getByRole("button", { name: "Play" }).click();
  await audio;
  ok("audio goes up to R2 and down to the browser");
  await bob.waitForTimeout(1_000);
  if (process.env.SHOT) await bob.screenshot({ path: process.env.SHOT });
  assert.deepEqual(errors, []);
  ok("it plays without errors");
} finally {
  await browser.close();
}
