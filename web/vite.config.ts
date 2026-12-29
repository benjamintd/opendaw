import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

const ISOLATION_HEADERS = {
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Embedder-Policy": "require-corp",
};

// The sync server sends no CORS headers, so the browser has to see it on this origin.
const API_PROXY = {
  "/api": { target: process.env.DAW_API_TARGET ?? "http://127.0.0.1:8787", ws: true },
  "/llms.txt": { target: process.env.DAW_API_TARGET ?? "http://127.0.0.1:8787" },
};

export default defineConfig({
  plugins: [react()],
  server: {
    headers: ISOLATION_HEADERS,
    proxy: API_PROXY,
    fs: {
      allow: [".."],
    },
  },
  preview: {
    headers: ISOLATION_HEADERS,
    proxy: API_PROXY,
  },
});
