import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { defineConfig } from "@playwright/test";
import { REPO, SECRETS, WEB_PORT, WEB_URL, WORKER_PORT } from "./env.ts";

// The Worker also serves the built app, and wrangler wants that directory to exist.
mkdirSync(path.join(REPO, "web/dist"), { recursive: true });
const workerUrl = `http://127.0.0.1:${WORKER_PORT}`;
const isFirstLoad = !process.env.E2E_STATE_DIR; // Every test process loads this file again.
const state = process.env.E2E_STATE_DIR ?? (process.env.E2E_STATE_DIR = mkdtempSync(path.join(tmpdir(), "daw-e2e-")));
// The piano and the drum kit, or a folder with one subfolder per pack.
const packDirs = process.env.DAW_PACKS_DIR
  ? readdirSync(process.env.DAW_PACKS_DIR).map((key) => [key, path.join(process.env.DAW_PACKS_DIR!, key)])
  : [["grand_piano", process.env.DAW_PACK_DIR], ["acoustic_kit", process.env.DAW_KIT_DIR]].flatMap(([key, dir]) => (key && dir ? [[key, dir]] : []));
if (isFirstLoad) {
  // Before the server starts, which does not expect others to write to its storage.
  for (const [key, dir] of packDirs) {
    const args = ["tools/packs/upload.mjs", key, dir, "--local", state];
    execFileSync(process.execPath, args, { cwd: REPO, stdio: ["ignore", "ignore", "inherit"] });
  }
}
const vars = Object.entries(SECRETS).map(([key, value]) => `--var ${key}:${value}`).join(" ");

export default defineConfig({
  testDir: "tests",
  timeout: 60_000,
  expect: { timeout: 10_000 },
  forbidOnly: !!process.env.CI,
  reporter: "list",
  use: {
    baseURL: WEB_URL,
    channel: process.env.CI ? undefined : "chrome",
    permissions: ["microphone"],
    viewport: { width: 1440, height: 900 },
    trace: "retain-on-failure",
    launchOptions: {
      args: [
        "--autoplay-policy=no-user-gesture-required",
        "--use-fake-ui-for-media-stream",
        "--use-fake-device-for-media-stream",
      ],
    },
  },
  webServer: [
    {
      command: `pnpm exec wrangler dev --local --ip 127.0.0.1 --port ${WORKER_PORT} --inspector-port 0 --persist-to "${state}" --show-interactive-dev-session=false ${vars}`,
      cwd: path.join(REPO, "workers/sync-server"),
      // Recording a trace of every request makes the server too slow for the tests.
      env: { WRANGLER_SEND_METRICS: "false", X_LOCAL_OBSERVABILITY: "false" },
      // Any HTTP answer below 404 counts as up, and this one is a 401.
      url: `${workerUrl}/api/v1/songs/up/sync`,
      reuseExistingServer: false,
      gracefulShutdown: { signal: "SIGTERM", timeout: 5_000 },
    },
    {
      command: `pnpm build && pnpm exec vite preview --host 127.0.0.1 --port ${WEB_PORT} --strictPort`,
      cwd: path.join(REPO, "web"),
      env: { DAW_API_TARGET: workerUrl },
      url: WEB_URL,
      reuseExistingServer: false,
    },
  ],
});
