/**
 * GET /api/gdrive/auth — start Google Drive (OAuth 2.0) authorization.
 *
 * Scope: https://www.googleapis.com/auth/drive.file by default (the minimum
 * scope that can upload/download/organize — Cloudex sees only files it
 * created, never the user's whole Drive). The owner may set
 * GDRIVE_SCOPE=drive.readonly etc. — see docs/STORAGE_PLATFORM.md.
 *
 * The state ties the round-trip to the signed-in Cloudex account; tokens
 * are exchanged and stored server-side only (never in the browser).
 */
import { randomBytes } from "node:crypto";
import { db, requireUid } from "../_lib/firebase";
import { HttpError, json, route, type FnRequest, type FnResponse } from "../_lib/types";

export function gdriveConfigured(): boolean {
  return !!process.env.GOOGLE_CLIENT_ID && !!process.env.GOOGLE_CLIENT_SECRET;
}

export function gdriveScope(): string {
  return process.env.GDRIVE_SCOPE || "https://www.googleapis.com/auth/drive.file";
}

export function requestOrigin(req: FnRequest): string {
  const proto = String(req.headers["x-forwarded-proto"] ?? "https");
  const host = String(req.headers["x-forwarded-host"] ?? req.headers.host ?? "");
  return `${proto}://${host}`;
}

export default route(async (req: FnRequest, res: FnResponse): Promise<void> => {
  if (req.method !== "GET") throw new HttpError(405, "Method not allowed.");
  const uid = await requireUid(req);
  if (!gdriveConfigured()) {
    throw new HttpError(503, "Google Drive is not configured on this deployment (missing GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET).", true);
  }

  const origin = requestOrigin(req);
  const state = randomBytes(24).toString("hex");
  await db()
    .collection("gdriveStates")
    .doc(state)
    .set({ uid, createdAtMs: Date.now(), expiresAtMs: Date.now() + 10 * 60_000 });

  const params = new URLSearchParams({
    client_id: process.env.GOOGLE_CLIENT_ID as string,
    redirect_uri: `${origin}/api/gdrive/callback`,
    response_type: "code",
    scope: gdriveScope(),
    access_type: "offline",
    prompt: "consent",
    state,
  });
  json(res, 200, { authUrl: `https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}` });
});
