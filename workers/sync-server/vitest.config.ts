import { cloudflareTest } from "@cloudflare/vitest-pool-workers";
import { defineConfig } from "vitest/config";

// Wrangler reads the secrets declared in wrangler.jsonc from here. Test values only.
process.env.JWT_SECRET = "test-jwt-secret";
process.env.EDGE_TOKEN_SECRET = "test-edge-token-secret";

export default defineConfig({
  plugins: [cloudflareTest({ wrangler: { configPath: "./wrangler.jsonc" } })],
  test: { include: ["test/**/*.test.ts"] },
});
