/**
 * Runtime tests for the api/ serverless functions — the handlers actually
 * execute, with their real code paths (firebase-admin init, auth checks,
 * the routing/error contract).
 *
 * Without provider credentials configured (the sandbox and any fresh
 * deployment), every provider route must respond with the HONEST
 * unconfigured/401 JSON — never a crash, never a fake success. Live
 * Telegram/Google end-to-end tests additionally need the owner's env vars
 * (see docs/STORAGE_PLATFORM.md) and are exercised separately.
 *
 * Run: pnpm test:api
 */
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { mkdtempSync, rmSync, cpSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = resolve(fileURLToPath(new URL(".", import.meta.url)), "..");

// Compile the API to runnable JS inside a temp dir *inside the repo* so
// `require("firebase-admin/...")` resolves against the root node_modules.
const outDir = join(repoRoot, ".api-runtime-test");
rmSync(outDir, { recursive: true, force: true });
const tsc = join(repoRoot, "node_modules", ".bin", "tsc");
execFileSync(tsc, [
  "--project", "api/tsconfig.json",
  "--module", "CommonJS",
  "--moduleResolution", "node10",
  "--target", "ES2022",
  "--outDir", outDir,
  "--noEmit", "false",
  "--declaration", "false",
  "--sourceMap", "false",
  "--skipLibCheck",
], { cwd: repoRoot, stdio: "pipe" });
// The compiled CommonJS needs a local type marker (the repo root is "module").
writeFileSync(join(outDir, "package.json"), '{"type": "commonjs"}\n');

const failures = [];
function check(name, ok, detail = "") {
  console.log(`[${ok ? "PASS" : "FAIL"}] ${name}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures.push(name);
}

/** Minimal Vercel-style req/res harness over the compiled handler. */
async function call(handler, { method = "GET", headers = {}, query = {}, body } = {}) {
  let ended = null;
  const chunks = [];
  const headersWritten = {};
  const res = {
    statusCode: 200,
    setHeader(k, v) { headersWritten[k] = v; },
    write(c) { chunks.push(Buffer.from(c)); },
    end(c) {
      if (c !== undefined) chunks.push(Buffer.from(c));
      ended = true;
    },
  };
  res.status = (code) => { res.statusCode = code; return res; };
  const req = {
    method,
    headers,
    query,
    body,
    on() {}, destroy() {},
  };
  // The handlers are route()d so they never throw outward.
  await handler(req, res);
  const text = Buffer.concat(chunks).toString("utf8");
  let json = null;
  try { json = JSON.parse(text); } catch { /* streaming response */ }
  return { statusCode: res.statusCode, json, text, headers: headersWritten };
}

// require() (not ESM import) so CJS `exports.default` resolves directly.
const require_ = createRequire(import.meta.url);
const import_ = (p) => require_(p);

async function main() {
  // --- health: honest capability booleans -----------------------------
  const health = await import_(join(outDir, "health.js"));
  const healthRes = await call(health.default, { method: "GET" });
  check("health returns 200", healthRes.statusCode === 200);
  check(
    "health reports unconfigured integrations honestly",
    healthRes.json?.firebaseAdmin === false && healthRes.json?.telegram === false && healthRes.json?.gdrive === false,
    JSON.stringify(healthRes.json),
  );

  // --- every protected route requires a Bearer token ------------------
  const gdriveAuth = await import_(join(outDir, "gdrive", "auth.js"));
  const r1 = await call(gdriveAuth.default, { method: "GET" });
  check("gdrive/auth rejects unauthenticated callers (401)", r1.statusCode === 401 && /sign in/i.test(r1.json?.error ?? ""), r1.json?.error);

  const gdriveFiles = await import_(join(outDir, "gdrive", "files.js"));
  const r2 = await call(gdriveFiles.default, { method: "GET" });
  check("gdrive/files rejects unauthenticated callers (401)", r2.statusCode === 401, r2.json?.error);

  const tgLink = await import_(join(outDir, "telegram", "link.js"));
  const r3 = await call(tgLink.default, { method: "POST" });
  check("telegram/link rejects unauthenticated callers (401)", r3.statusCode === 401, r3.json?.error);

  const tgFiles = await import_(join(outDir, "telegram", "files.js"));
  const r4 = await call(tgFiles.default, { method: "GET" });
  check("telegram/files rejects unauthenticated callers (401)", r4.statusCode === 401, r4.json?.error);

  // A garbage token is rejected (verifyIdToken cannot run without admin
  // config → honest 503, never a fake 200).
  const r5 = await call(gdriveAuth.default, {
    method: "GET",
    headers: { authorization: "Bearer not-a-firebase-token" },
  });
  check("garbage bearer token is refused (session expired)", r5.statusCode === 401 && /sign in again/i.test(r5.json?.error ?? ""), r5.json?.error);

  // --- webhook: secret verification -----------------------------------
  process.env.TELEGRAM_WEBHOOK_SECRET = "test-secret-123";
  const webhook = await import_(join(outDir, "telegram", "webhook.js"));
  const w1 = await call(webhook.default, {
    method: "POST",
    headers: { "x-telegram-bot-api-secret-token": "wrong" },
    body: { message: { chat: { id: 1 }, from: { id: 1 }, text: "/start" } },
  });
  check("webhook rejects a wrong secret (401)", w1.statusCode === 401 && /invalid webhook secret/i.test(w1.json?.error ?? ""), w1.json?.error);

  const w2 = await call(webhook.default, { method: "POST", query: { secret: "test-secret-123" }, body: {} });
  check("webhook accepts a non-message update (200, no crash)", w2.statusCode === 200 && w2.json?.ok === true, JSON.stringify(w2.json));

  const w3 = await call(webhook.default, {
    method: "POST",
    query: { secret: "test-secret-123" },
    body: { message: { chat: { id: 42 }, from: { id: 42 }, text: "/start NOTACODE1" } },
  });
  check(
    "webhook with an invalid code fails honestly without a bot token (503 setup)",
    w3.statusCode === 503 && w3.json?.setup === true && /TELEGRAM_BOT_TOKEN/.test(w3.json?.error ?? ""),
    w3.json?.error?.slice(0, 90),
  );

  const w4 = await call(webhook.default, { method: "GET" });
  check("webhook rejects non-POST (405)", w4.statusCode === 405, w4.json?.error);

  // --- Telegram link flow: unconfigured deployment --------------------
  delete process.env.TELEGRAM_BOT_TOKEN;
  // Auth is checked BEFORE provider configuration: without the admin
  // credential the token cannot be verified, so link returns 401 (the
  // unconfigured-provider 503 is reached only with admin configured and a
  // valid session — the webhook test covers the honest 503 shape).
  const l1 = await call(tgLink.default, {
    method: "POST",
    headers: { authorization: "Bearer anything" },
  });
  check(
    "telegram link verifies auth before anything else (401)",
    l1.statusCode === 401,
    l1.json?.error?.slice(0, 90),
  );
}

try {
  await main();
} finally {
  rmSync(outDir, { recursive: true, force: true });
}

console.log(
  `\n${failures.length === 0 ? "All" : `${failures.length} of`} runtime checks ${failures.length === 0 ? "passed" : "FAILED"}.`,
);
process.exit(failures.length === 0 ? 0 : 1);
