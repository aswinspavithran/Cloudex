/**
 * Shared Google Drive helpers (server-side).
 *
 * Refresh/access tokens live ONLY in Firestore at
 * users/{uid}/private/gdrive — a subtree the security rules deny to every
 * client; only this backend (admin SDK) can read it. Tokens are never sent
 * to the browser or logged.
 */
import { db } from "./firebase";
import { HttpError } from "./types";

export interface GdriveTokens {
  accessToken: string;
  refreshToken: string | null;
  expiresAtMs: number;
  scope?: string;
}

export function gdriveConfigured(): boolean {
  return !!process.env.GOOGLE_CLIENT_ID && !!process.env.GOOGLE_CLIENT_SECRET;
}

function tokensDoc(uid: string) {
  return db().collection("users").doc(uid).collection("private").doc("gdrive");
}

export async function loadTokens(uid: string): Promise<GdriveTokens> {
  const snap = await tokensDoc(uid).get();
  const data = snap.data() as GdriveTokens | undefined;
  if (!snap.exists || !data?.accessToken) {
    throw new HttpError(409, "Google Drive is not connected to your account yet.");
  }
  return data;
}

async function exchangeForTokens(
  code: string | null,
  refreshToken: string | null,
  redirectUri: string,
): Promise<GdriveTokens> {
  const body = new URLSearchParams({
    client_id: process.env.GOOGLE_CLIENT_ID as string,
    client_secret: process.env.GOOGLE_CLIENT_SECRET as string,
    redirect_uri: redirectUri,
  });
  if (code) {
    body.set("code", code);
    body.set("grant_type", "authorization_code");
  } else {
    body.set("refresh_token", refreshToken as string);
    body.set("grant_type", "refresh_token");
  }
  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body,
  });
  const data = (await res.json()) as {
    access_token?: string;
    refresh_token?: string;
    expires_in?: number;
    scope?: string;
    error?: string;
    error_description?: string;
  };
  if (!res.ok || !data.access_token) {
    throw new HttpError(401, `Google authorization failed: ${data.error_description ?? data.error ?? res.status}`);
  }
  return {
    accessToken: data.access_token,
    refreshToken: data.refresh_token ?? refreshToken,
    expiresAtMs: Date.now() + (data.expires_in ?? 3600) * 1000 - 60_000,
    scope: data.scope,
  };
}

export async function saveTokens(uid: string, tokens: GdriveTokens): Promise<void> {
  await tokensDoc(uid).set(tokens, { merge: true });
}

/** Tokens with transparent refresh-on-expiry. */
export async function freshTokens(uid: string, redirectUri: string): Promise<string> {
  const tokens = await loadTokens(uid);
  if (Date.now() < tokens.expiresAtMs) return tokens.accessToken;
  if (!tokens.refreshToken) throw new HttpError(401, "Google Drive authorization expired — reconnect it in Storage Manager.");
  const refreshed = await exchangeForTokens(null, tokens.refreshToken, redirectUri);
  await saveTokens(uid, refreshed);
  return refreshed.accessToken;
}

export async function exchangeCode(code: string, redirectUri: string): Promise<GdriveTokens> {
  return exchangeForTokens(code, null, redirectUri);
}

export async function revokeTokens(uid: string): Promise<void> {
  const tokens = await loadTokens(uid).catch(() => null);
  if (tokens?.refreshToken) {
    await fetch("https://oauth2.googleapis.com/revoke", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ token: tokens.refreshToken }),
    }).catch(() => undefined);
  }
  await tokensDoc(uid).delete();
}

export interface DriveFile {
  id: string;
  name: string;
  mimeType: string;
  size?: string;
  modifiedTime?: string;
}

/** Drive REST call with the user's access token. */
export async function driveCall<T>(
  uid: string,
  path: string,
  init: RequestInit & { accessToken: string },
): Promise<T> {
  const url = `https://www.googleapis.com/${path}`;
  const res = await fetch(url, {
    ...init,
    headers: {
      ...(init.headers as Record<string, string> | undefined),
      Authorization: `Bearer ${init.accessToken}`,
    },
  });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new HttpError(res.status === 401 ? 401 : 502, `Google Drive API error (${res.status}): ${text.slice(0, 200)}`);
  }
  return (await res.json()) as T;
}

/**
 * Resolve a Cloudex folder path to a Drive folder id. Cloudex roots its
 * tree in a dedicated "Cloudex" folder created at connect time; the
 * path→id map is cached under users/{uid}/gdriveMap (single-field path
 * lookups need no composite index).
 */
export async function resolveFolderId(uid: string, accessToken: string, folderPath: string): Promise<string> {
  if (!folderPath) {
    const root = await ensureRootFolder(uid, accessToken);
    return root;
  }
  const mapRef = db().collection("users").doc(uid).collection("gdriveMap").doc(folderPath);
  const hit = await mapRef.get();
  if (hit.exists && typeof hit.data()?.folderId === "string") return hit.data()?.folderId as string;
  throw new HttpError(404, `Folder "${folderPath}" was not created by Cloudex (create it first).`);
}

export async function ensureRootFolder(uid: string, accessToken: string): Promise<string> {
  const mapRef = db().collection("users").doc(uid).collection("gdriveMap").doc("__root__");
  const hit = await mapRef.get();
  if (hit.exists && typeof hit.data()?.folderId === "string") return hit.data()?.folderId as string;
  const created = await driveCall<{ id: string }>(uid, "upload/drive/v3/files?fields=id", {
    method: "POST",
    accessToken,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: "Cloudex", mimeType: "application/vnd.google-apps.folder" }),
  });
  await mapRef.set({ folderId: created.id, path: "", createdAtMs: Date.now() });
  return created.id;
}

export async function mapFolder(uid: string, path: string, folderId: string): Promise<void> {
  await db()
    .collection("users")
    .doc(uid)
    .collection("gdriveMap")
    .doc(path)
    .set({ folderId, path, createdAtMs: Date.now() });
}
