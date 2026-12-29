#!/usr/bin/env node
// Runs the sync server and the web app on this machine and prints sign-in links.
//
//   pnpm dev:local [song-id]
//
// Songs are kept in workers/sync-server/.wrangler/state between runs.
import { spawn } from "node:child_process";
import { createHmac } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const song = process.argv[2] ?? "local-song";
if (!/^[A-Za-z0-9_-]{1,64}$/.test(song)) throw new Error("song id: 1-64 letters, digits, - or _");
if (!existsSync(join(repo, "web/public/wasm/daw_worklet.wasm"))) throw new Error("run `pnpm build:wasm` first");

const WORKER_PORT = 8787;
const WEB_PORT = 5173;
// Fixed on purpose, so links survive a restart. The server only listens on 127.0.0.1.
const JWT_SECRET = "local-dev-only-jwt-secret-0123456789";
const EDGE_TOKEN_SECRET = "local-dev-only-edge-secret-0123456789";

const b64 = (value) => Buffer.from(value).toString("base64url");
function link(name, role) {
  const exp = Math.floor(Date.now() / 1_000) + 12 * 3_600;
  const claims = { song_id: song, user_id: name.toLowerCase(), role, display_name: name, exp };
  const body = `${b64(JSON.stringify({ alg: "HS256", typ: "JWT" }))}.${b64(JSON.stringify(claims))}`;
  const signature = createHmac("sha256", JWT_SECRET).update(body).digest("base64url");
  return `http://localhost:${WEB_PORT}/#song=${song}&token=${body}.${signature}`;
}

const children = [];
let stopping = false;
function stop(code) {
  if (stopping) return;
  stopping = true;
  process.exitCode = code;
  for (const child of children) if (child.exitCode === null) child.kill("SIGTERM");
}
function start(dir, bin, args, env = {}) {
  const cwd = join(repo, dir);
  const child = spawn(join(cwd, "node_modules/.bin", bin), args, {
    cwd,
    env: { ...process.env, ...env },
    stdio: ["ignore", "inherit", "inherit"],
  });
  child.on("exit", (code) => stop(code ?? 0));
  children.push(child);
}
for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => stop(0));

// The Worker also serves the built app, and wrangler wants that directory to exist.
mkdirSync(join(repo, "web/dist"), { recursive: true });
start("workers/sync-server", "wrangler", [
  "dev", "--local", "--ip", "127.0.0.1", "--port", `${WORKER_PORT}`, "--show-interactive-dev-session=false",
  "--var", `JWT_SECRET:${JWT_SECRET}`, "--var", `EDGE_TOKEN_SECRET:${EDGE_TOKEN_SECRET}`, "--var", "ACCESS_GATE:off",
], { WRANGLER_SEND_METRICS: "false" });
start("web", "vite", ["--port", `${WEB_PORT}`, "--strictPort"], {
  DAW_API_TARGET: `http://127.0.0.1:${WORKER_PORT}`,
});

const up = (url) => fetch(url).then(() => true, () => false);
for (let i = 0; i < 240 && !stopping; i += 1) {
  if ((await up(`http://127.0.0.1:${WORKER_PORT}`)) && (await up(`http://localhost:${WEB_PORT}`))) {
    console.log(`\nSong "${song}" (links last 12 hours; use a separate browser profile per person)\n`);
    console.log(`Alice, editor:\n${link("Alice", "editor")}\n`);
    console.log(`Bob, editor:\n${link("Bob", "editor")}\n`);
    console.log(`Vera, viewer:\n${link("Vera", "viewer")}\n`);
    break;
  }
  await new Promise((done) => setTimeout(done, 250));
}
