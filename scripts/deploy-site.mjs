#!/usr/bin/env node
// Builds the web app, the Worker and `daw` from one commit and deploys them together, so that
// a `daw` downloaded from the site always knows the site's plugins (PRD 0017 §6.2).
//
//   pnpm deploy:site [--dry-run]
//
// The Linux build needs `rustup target add x86_64-unknown-linux-musl`, and nothing else: it is
// a static binary, and `ring` can compile without a Linux sysroot.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const dryRun = process.argv.includes("--dry-run");
const TARGETS = ["aarch64-apple-darwin", "x86_64-unknown-linux-musl"];
const CROSS_ENV = {
  CC_x86_64_unknown_linux_musl: "clang",
  CFLAGS_x86_64_unknown_linux_musl: "-U__musl__ -ffreestanding -nostdlibinc -DRING_CORE_NOSTDLIBINC=1",
  CARGO_TARGET_X86_64_UNKNOWN_LINUX_MUSL_LINKER: "rust-lld",
};

function run(command, args, options = {}) {
  const { status, stdout, error } = spawnSync(command, args, { cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"], ...options });
  if (error) throw error;
  if (status !== 0) process.exit(status ?? 1);
  return stdout;
}
const show = (command, args, options = {}) => run(command, args, { stdio: "inherit", ...options });

// Apple's `ar` cannot index Linux objects, and with some versions of Xcode the link then fails.
// `rustup component add llvm-tools` brings one that can.
const rustHost = /^host: (.+)$/m.exec(run("rustc", ["-vV"]))[1];
const llvmAr = join(run("rustc", ["--print", "sysroot"]).trim(), "lib/rustlib", rustHost, "bin/llvm-ar");
if (existsSync(llvmAr)) CROSS_ENV.AR_x86_64_unknown_linux_musl = llvmAr;

const isDirty = run("git", ["status", "--porcelain", "--untracked-files=no"]).trim() !== "";
const buildId = run("git", ["rev-parse", "--short=10", "HEAD"]).trim() + (isDirty ? "-dirty" : "");

show("pnpm", ["build:wasm"]);
show("pnpm", ["--filter", "./web", "build"]);
show("cargo", ["build", "-p", "daw-cli", "--release", "--locked", ...TARGETS.flatMap((t) => ["--target", t])], {
  env: { ...process.env, ...CROSS_ENV },
});

const targetDir = resolve(repo, process.env.CARGO_TARGET_DIR ?? "target");
const binary = (target) => join(targetDir, target, "release/daw");
// Vite has just emptied `dist`, so no older build is left in there.
mkdirSync(join(repo, "web/dist/cli", buildId), { recursive: true });
const downloads = TARGETS.map((target) => {
  const path = `/cli/${buildId}/daw-${target}`;
  cpSync(binary(target), join(repo, "web/dist", path));
  const bytes = readFileSync(binary(target));
  return { target, path, sha256: createHash("sha256").update(bytes).digest("hex"), bytes: bytes.length };
});
const host = TARGETS.find((t) => t.startsWith(process.arch === "arm64" ? "aarch64" : "x86_64"));
const catalog = JSON.parse(run(binary(host), ["inspect", "plugins", "--json"])).data;

const buildInfo = JSON.stringify({ build_id: buildId, catalog_hash: catalog.catalog_hash, downloads });
show("pnpm", ["exec", "wrangler", "deploy", "--var", `BUILD_INFO:${buildInfo}`, ...(dryRun ? ["--dry-run"] : [])], {
  cwd: join(repo, "workers/sync-server"),
});
console.log(`\n${dryRun ? "Built" : "Deployed"} ${buildId}`);
