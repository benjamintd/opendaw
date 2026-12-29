import { mkdirSync } from "node:fs";
import { cloudflareTest } from "@cloudflare/vitest-pool-workers";
import { defineConfig } from "vitest/config";

// Wrangler reads the secrets declared in wrangler.jsonc from here. Test values only.
process.env.JWT_SECRET = "test-jwt-secret";
process.env.EDGE_TOKEN_SECRET = "test-edge-token-secret";
process.env.SITE_PASSWORD = "test-site-password";
// Wrangler wants the assets directory to exist, built or not.
mkdirSync(new URL("../../web/dist", import.meta.url), { recursive: true });

export default defineConfig({
  plugins: [cloudflareTest({ wrangler: { configPath: "./wrangler.jsonc" }, miniflare: { bindings: { ACCESS_GATE: "off" } } })],
  test: { include: ["test/**/*.test.ts"] },
});
