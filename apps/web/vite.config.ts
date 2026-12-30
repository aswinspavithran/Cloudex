/// <reference types="vitest" />
import { fileURLToPath, URL } from "node:url";
import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin } from "vite";

const projectRoot = fileURLToPath(new URL(".", import.meta.url));

/**
 * Mirror the production COOP/COEP scoping during local dev and preview:
 *
 * - `/emulator.html` and `/win7/**` are cross-origin isolated, which unlocks
 *   `SharedArrayBuffer` + the emulator's multi-worker architecture.
 * - Every other page (the SPA shell and Firebase authentication) stays
 *   UN-isolated, because COOP: same-origin breaks cross-origin auth popups.
 *
 * Production headers are declared once in `vercel.json` (repo root); this
 * plugin keeps `pnpm dev` faithful to that deployment.
 */
function scopedCrossOriginIsolation(): Plugin {
  const apply = (
    req: { url?: string },
    res: { setHeader: (k: string, v: string) => void },
    next: (err?: unknown) => void,
  ) => {
    const path = (req.url ?? "").split("?")[0];
    if (path === "/emulator.html" || path === "/emulator" || path.startsWith("/win7/")) {
      res.setHeader("Cross-Origin-Opener-Policy", "same-origin");
      res.setHeader("Cross-Origin-Embedder-Policy", "require-corp");
    }
    next();
  };
  const plugin: Plugin = {
    name: "cloudex-scoped-coi",
    configureServer(server) {
      server.middlewares.use((req, res, next) => apply(req, res, next));
    },
    configurePreviewServer(server) {
      server.middlewares.use((req, res, next) => apply(req, res, next));
    },
  };
  return plugin;
}

export default defineConfig({
  plugins: [react(), scopedCrossOriginIsolation()],
  build: {
    outDir: "dist",
    target: "es2022",
    sourcemap: false,
    rollupOptions: {
      input: {
        main: fileURLToPath(new URL("index.html", import.meta.url)),
        emulator: fileURLToPath(new URL("emulator.html", import.meta.url)),
      },
    },
  },
  server: {
    port: 5173,
    strictPort: false,
  },
  preview: {
    port: 4173,
  },
  test: {
    environment: "node",
    include: ["src/**/*.test.ts"],
  },
});
