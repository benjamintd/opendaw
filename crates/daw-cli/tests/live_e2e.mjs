#!/usr/bin/env node
// Manual end-to-end check of the `daw` binary against the real sync-server Worker.
//
//   cargo build -p daw-cli && node crates/daw-cli/tests/live_e2e.mjs <path/to/daw>
//
// Local mode only. The Worker runs from a temporary copy (node_modules symlinked), with
// throwaway secrets and storage, so nothing is written below workers/. Not run by `cargo test`.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHmac, randomBytes } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const daw = resolve(process.argv[2] ?? join(repo, "target/debug/daw"));
assert(existsSync(daw), `no binary at ${daw}`);

const tmp = mkdtempSync(join(tmpdir(), "daw-live-e2e-"));
const secrets = { JWT_SECRET: randomBytes(32).toString("hex"), EDGE_TOKEN_SECRET: randomBytes(32).toString("hex") };
const SONG = "live-e2e";
let worker;
let workerLog = "";

const b64 = (value) => Buffer.from(value).toString("base64url");
function jwt(role) {
  const exp = Math.floor(Date.now() / 1_000) + 600;
  const claims = { song_id: SONG, user_id: "live-e2e-user", role, display_name: "Live E2E", exp };
  const body = `${b64(JSON.stringify({ alg: "HS256", typ: "JWT" }))}.${b64(JSON.stringify(claims))}`;
  return `${body}.${createHmac("sha256", secrets.JWT_SECRET).update(body).digest("base64url")}`;
}

function freePort() {
  return new Promise((done, fail) => {
    const probe = createServer().once("error", fail);
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address();
      probe.close(() => done(port));
    });
  });
}

async function startWorker() {
  const source = join(repo, "workers/sync-server");
  // At the same depth as in the repository: the Worker imports the plugin catalog from `crates`.
  const copy = join(tmp, "workers/sync-server");
  mkdirSync(copy, { recursive: true });
  symlinkSync(join(repo, "crates"), join(tmp, "crates"));
  for (const name of ["src", "package.json", "tsconfig.json", "wrangler.jsonc"]) {
    if (existsSync(join(source, name))) cpSync(join(source, name), join(copy, name), { recursive: true });
  }
  symlinkSync(join(source, "node_modules"), join(copy, "node_modules"));
  const vars = Object.entries(secrets).map(([key, value]) => `${key}=${value}\n`);
  writeFileSync(join(copy, ".dev.vars"), vars.join(""), { mode: 0o600 });

  const port = await freePort();
  const args = ["dev", "--local", "--ip", "127.0.0.1", "--port", `${port}`, "--inspector-port", `${await freePort()}`];
  args.push("--persist-to", join(tmp, "state"), "--show-interactive-dev-session=false");
  worker = spawn(join(source, "node_modules/.bin/wrangler"), args, {
    cwd: copy,
    detached: true, // Own process group, so stopping it also stops workerd.
    env: { ...process.env, CI: "1", WRANGLER_SEND_METRICS: "false", WRANGLER_LOG_PATH: join(tmp, "logs") },
  });
  for (const stream of [worker.stdout, worker.stderr]) stream.on("data", (data) => (workerLog += data));
  const url = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 240; i++) {
    if (worker.exitCode !== null) break;
    // Any HTTP answer will do; an unknown route is a 404.
    const up = await fetch(url).then(() => true, () => false);
    if (up) return url;
    await new Promise((done) => setTimeout(done, 250));
  }
  throw new Error("wrangler dev did not start");
}

async function agentToken(url, role) {
  const response = await fetch(`${url}/api/v1/songs/${SONG}/agent-tokens`, {
    method: "POST",
    headers: { Authorization: `Bearer ${jwt("editor")}`, "Content-Type": "application/json" },
    body: JSON.stringify({ label: `Live E2E ${role}`, role }),
  });
  assert.equal(response.status, 200, await response.clone().text());
  return (await response.json()).secret_token;
}

function workspace(name, token) {
  const cwd = join(tmp, name);
  mkdirSync(cwd);
  const env = { ...process.env, DAW_AGENT_TOKEN: token, DAW_CACHE_DIR: join(tmp, `${name}-cache`) };
  const run = (expected, ...args) => {
    const { status, stdout, stderr } = spawnSync(daw, [...args, "--json"], { cwd, env, encoding: "utf8" });
    assert.equal(status, expected, `daw ${args.join(" ")}: ${stdout}${stderr}`);
    const envelope = JSON.parse(stdout);
    assert.equal(envelope.ok, expected === 0);
    console.log(`ok  [${name}] daw ${args.join(" ").replaceAll(tmp, "$TMP")}  -> exit ${status}`);
    return envelope.data ?? envelope.error;
  };
  return { cwd, run };
}

function trackFile(ws, slug) {
  const name = readdirSync(join(ws.cwd, "tracks")).find((file) => file.startsWith(slug));
  assert(name, `no ${slug} track file`);
  return join(ws.cwd, "tracks", name);
}

function edit(file, from, to) {
  const text = readFileSync(file, "utf8");
  assert(text.includes(from), `${file} lacks ${from}`);
  writeFileSync(file, text.replace(from, to));
}

/** 16-bit stereo WAV with four decaying hits, one per beat at 120 BPM, each a bit late. */
function writeWav(path, rate) {
  const frames = rate * 2;
  const pcm = Buffer.alloc(frames * 4);
  [0, 0.019, 0.027, 0.01].forEach((late, beat) => {
    for (let i = 0; i < rate / 4; i++) {
      const t = i / rate;
      const at = Math.round((beat * 0.5 + late) * rate) + i;
      const sample = Math.round(26_000 * Math.exp(-t * 40) * Math.sin(2 * Math.PI * 1_800 * t));
      if (at < frames) for (const channel of [0, 2]) pcm.writeInt16LE(sample, at * 4 + channel);
    }
  });
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write("WAVEfmt ", 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(2, 22);
  header.writeUInt32LE(rate, 24);
  header.writeUInt32LE(rate * 4, 28);
  header.writeUInt16LE(4, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36);
  header.writeUInt32LE(pcm.length, 40);
  writeFileSync(path, Buffer.concat([header, pcm]));
}

function assertNoSecrets(dir, needles) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) assertNoSecrets(path, needles);
    else for (const needle of needles) assert(!readFileSync(path).includes(needle), `${path} holds a token`);
  }
}

async function main() {
  const url = await startWorker();
  console.log(`ok  wrangler dev is listening on ${url}`);
  const token = await agentToken(url, "editor");
  const viewer = await agentToken(url, "viewer");
  const a = workspace("a", token);

  // pull -> import -> edit -> compare -> push -> history -> revert
  const pulled = a.run(0, "pull", SONG, "--server", url);
  assert.equal(pulled.last_seen_seq, 1);
  assert.equal(a.run(0, "diff").write_count, 0);
  writeFileSync(join(a.cwd, "tracks/drums.toml"), 'name = "Drums"\n[[plugins]]\nplugin_uri = "daw://builtin/reverb"\n');
  const wav = join(tmp, "hits.wav");
  writeWav(wav, 44_100);
  const imported = a.run(0, "import", wav, "--track", "Drums", "--at-bar", "1");
  assert.equal(imported.total_samples, 96_000);
  assert.equal(imported.chunks_uploaded, 1);
  assert.equal(a.run(0, "import", wav, "--track", "Drums", "--at-bar", "2").chunks_uploaded, 0);
  const pushed = a.run(0, "push", "-m", "Add drums");
  assert.equal(pushed.applied_count, 10 + 5 + 2 * 12 + 1);
  assert.equal(pushed.server_seq, 2);
  assert.equal(a.run(0, "diff").write_count, 0);

  edit(trackFile(a, "drums"), "gain_db = 0.0", "gain_db = -6.0");
  const { delta } = a.run(0, "compare", "--bars", "1..2", "--per-track");
  assert(Math.abs(delta.rms_dbfs + 6) < 0.01 && Math.abs(delta.integrated_lufs + 6) < 0.01, JSON.stringify(delta));
  const synced = a.run(0, "render", "--synced").render_sha256;
  const local = a.run(0, "render", "--out", join(tmp, "mix.wav")).render_sha256;
  assert.notEqual(synced, local);
  const quieter = a.run(0, "push", "-m", "Quieter drums");
  assert.equal(quieter.applied_count, 1);

  // Another workspace without a cache renders the same bits from R2.
  const b = workspace("b", token);
  b.run(0, "pull", SONG, "--server", url);
  b.run(4, "render", "--offline");
  assert.equal(b.run(0, "render").render_sha256, local);

  const { entries } = a.run(0, "history");
  assert.deepEqual(entries.map((entry) => entry.label), ["Quieter drums", "Add drums"]);
  assert.equal(entries[0].batch_id, quieter.batch_id);
  assert.equal(a.run(0, "revert", quieter.batch_id).applied_count, 1);
  assert.equal(a.run(0, "render").render_sha256, synced);
  assert.equal(a.run(0, "history", "--limit", "1").entries[0].label, "Revert: Quieter drums");

  // Workspace b is now behind: concurrent edits to different cells merge.
  edit(trackFile(b, "drums"), "pan = 0.0", "pan = 0.5");
  assert.equal(b.run(0, "push", "-m", "Pan").last_seen_seq, 5);
  assert.match(readFileSync(trackFile(b, "drums"), "utf8"), /gain_db = 0\.0[\s\S]*pan = 0\.5/);
  a.run(0, "pull");

  const onsets = a.run(0, "detect-onsets", "--clip", imported.clip_id, "--grid", "1/4");
  assert.equal(onsets.onset_count, 4);
  const sliced = a.run(0, "quantize", "--clip", imported.clip_id, "--mode", "slice", "--grid", "1/4", "--push");
  assert.equal(sliced.slice_count, 4);
  assert.equal(sliced.push.applied_count, 1 + 4 * 12);
  assert.equal(a.run(0, "diff").write_count, 0);

  // Local clock an hour ahead: the server answers 409 and one re-stamped retry succeeds.
  const store = join(a.cwd, ".daw/store.json");
  writeFileSync(store, JSON.stringify({ ...JSON.parse(readFileSync(store, "utf8")), clock_offset_ms: 3_600_000 }));
  edit(join(a.cwd, "song.toml"), 'title = "Untitled Song"', 'title = "Live E2E"');
  assert.equal(a.run(0, "push", "-m", "Rename").applied_count, 1);

  // Failures and their exit codes.
  assert.equal(a.run(2, "revert", imported.clip_id).code, "batch_not_found");
  const c = workspace("c", viewer);
  c.run(0, "pull", SONG, "--server", url, "--with-audio");
  edit(join(c.cwd, "song.toml"), "bpm_milli = 120000", "bpm_milli = 90000");
  assert.equal(c.run(3, "push", "-m", "Not allowed").code, "forbidden");
  c.run(2, "pull");
  const d = workspace("d", "daw_agent_forged.token");
  assert.equal(d.run(3, "pull", SONG, "--server", url).code, "unauthenticated");

  for (const name of ["a", "b", "c", "d"]) assertNoSecrets(join(tmp, name), [token, viewer, "daw_asset_"]);
  console.log("ok  no token was written to any workspace");
}

let failed = false;
try {
  await main();
} catch (error) {
  failed = true;
  console.error(error);
  console.error(`--- wrangler output ---\n${workerLog.slice(-4_000)}`);
} finally {
  if (worker?.pid && worker.exitCode === null) {
    const exited = new Promise((done) => worker.once("exit", done));
    process.kill(-worker.pid, "SIGTERM");
    await Promise.race([exited, new Promise((done) => setTimeout(done, 5_000))]);
    try {
      process.kill(-worker.pid, "SIGKILL");
    } catch {
      // The whole group is already gone.
    }
  }
  rmSync(tmp, { recursive: true, force: true });
}
console.log(failed ? "LIVE E2E FAILED" : "LIVE E2E PASSED");
process.exit(failed ? 1 : 0);
