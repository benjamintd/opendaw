#!/usr/bin/env node
// Uploads a built sample pack to R2 under `packs/<BLAKE3>`.
//
//   node tools/packs/upload.mjs <pack key> <flac dir> --local [persist dir]
//   node tools/packs/upload.mjs <pack key> <flac dir> --remote
//
// Every file is checked against the registry first. Objects are immutable, so running it again
// changes nothing.
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const worker = path.join(repo, "workers/sync-server");
const require = createRequire(path.join(repo, "web/package.json"));
const { blake3 } = await import(pathToFileURL(require.resolve("@noble/hashes/blake3.js")));

const [key, dir, target, persist] = process.argv.slice(2);
if (target !== "--local" && target !== "--remote") throw new Error("say --local or --remote");
const packs = ["sample_packs_v1.json", "drum_kits_v1.json"].flatMap((file) =>
  JSON.parse(readFileSync(path.join(repo, "crates/daw-model/tests/vectors", file), "utf8")),
);
const pack = packs.find((p) => p.key === key);
if (!pack) throw new Error(`no pack ${key}`);

const files = new Map();
for (const name of readdirSync(dir)) {
  const file = path.resolve(dir, name);
  files.set(Buffer.from(blake3(readFileSync(file))).toString("hex"), file);
}
// Layers can share a recording.
const list = [...new Set(pack.zones.map((zone) => zone.flac_hash))].map((hash) => {
  const file = files.get(hash);
  if (!file) throw new Error(`no file for ${hash}`);
  return { key: `packs/${hash}`, file };
});

const temp = mkdtempSync(path.join(tmpdir(), "daw-pack-"));
try {
  const listFile = path.join(temp, "list.json");
  writeFileSync(listFile, JSON.stringify(list));
  const args = ["r2", "bulk", "put", "daw-audio", "--filename", listFile, "--content-type", "audio/flac", target];
  if (persist) args.push("--persist-to", path.resolve(persist));
  const { status } = spawnSync(path.join(worker, "node_modules/.bin/wrangler"), args, {
    cwd: worker,
    stdio: "inherit",
    env: { ...process.env, WRANGLER_SEND_METRICS: "false" },
  });
  process.exitCode = status ?? 1;
} finally {
  rmSync(temp, { recursive: true });
}
