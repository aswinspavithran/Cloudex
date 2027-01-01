/**
 * Verify the api/ serverless functions with the REAL Vercel function
 * builder (@vercel/node) — the exact compilation Vercel runs at deploy time.
 *
 * Why this exists: `tsc -p api/tsconfig.json` can pass while the builder's
 * language service still reports type errors (a different host — see the
 * DOM-lib fix in api/tsconfig.json). Vercel prints those diagnostics into
 * the build log without failing the deployment. This script makes them
 * FAIL the local build instead, before they can ship.
 *
 * Run: pnpm verify:api   (requires the dependencies installed at the root)
 */
import { build } from "@vercel/node";
import { join, relative, resolve } from "node:path";
import { readdirSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";

const repoRoot = resolve(fileURLToPath(new URL(".", import.meta.url)), "..");
process.chdir(repoRoot);

const entrypoints = [];
(function walk(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name.startsWith("_")) continue; // shared libs, not functions
      walk(p);
    } else if (entry.name.endsWith(".ts")) {
      entrypoints.push(relative(repoRoot, p));
    }
  }
})(join(repoRoot, "api"));

const files = {};
function addTsDir(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, entry.name);
    if (entry.isDirectory()) addTsDir(p);
    else if (entry.name.endsWith(".ts") || entry.name === "package.json") {
      files[relative(repoRoot, p)] = {
        type: "FileFsRef",
        fsPath: resolve(p),
        mode: statSync(p).mode,
      };
    }
  }
}
addTsDir(join(repoRoot, "api"));
files[relative(repoRoot, join(repoRoot, "package.json"))] = {
  type: "FileFsRef",
  fsPath: join(repoRoot, "package.json"),
  mode: statSync(join(repoRoot, "package.json")).mode,
};

let failed = 0;
for (const entry of entrypoints) {
  let errCount = 0;
  const originalError = console.error;
  console.error = (...args) => {
    if (/error TS\d+/.test(args.join(" "))) errCount += 1;
    originalError(...args);
  };
  try {
    await build({
      entrypoint: entry,
      workPath: repoRoot,
      files,
      // isDev skips the builder's own dependency install — the root install
      // is already present and identical to what Vercel prepared.
      config: { runtime: "nodejs24.x", memory: 1024, maxDuration: 10 },
      meta: { isDev: true },
    });
  } catch (err) {
    failed += 1;
    console.error = originalError;
    console.log(`[THREW] ${entry} — ${String(err).slice(0, 200)}`);
    continue;
  }
  console.error = originalError;
  if (errCount > 0) failed += 1;
  console.log(`[${errCount === 0 ? "PASS" : "FAIL"}] ${entry} — ${errCount} type error(s)`);
}

console.log(
  `\n${failed === 0 ? "All" : "NOT all"} API functions compile cleanly through @vercel/node (${entrypoints.length} functions).`,
);
process.exit(failed === 0 ? 0 : 1);
