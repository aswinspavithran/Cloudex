/**
 * Firebase Admin (serverless side).
 *
 * Initialized from the FIREBASE_SERVICE_ACCOUNT_JSON environment variable
 * (a service-account key's JSON, set in Vercel project env vars). Without
 * it, every server-side provider integration is honestly unavailable — the
 * handlers return 503 with setup:true instead of pretending to work.
 *
 * The service-account key is the ONLY private credential this backend
 * uses; it is never exposed to the browser, and Firestore security rules
 * stay deny-by-default (admin bypasses rules server-side).
 */
import { cert, getApps, initializeApp, type App } from "firebase-admin/app";
import { getAuth, type Auth } from "firebase-admin/auth";
import { getFirestore, type Firestore } from "firebase-admin/firestore";
import { HttpError, type FnRequest } from "./types";

let app: App | null = null;

export function adminConfigured(): boolean {
  return !!process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
}

function theApp(): App {
  if (!app) {
    const raw = process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
    if (!raw) throw new HttpError(503, "Server-side Cloudex functions are not configured on this deployment (missing FIREBASE_SERVICE_ACCOUNT_JSON).", true);
    try {
      const creds = JSON.parse(raw);
      app = initializeApp({ credential: cert(creds) });
    } catch {
      throw new HttpError(503, "FIREBASE_SERVICE_ACCOUNT_JSON is not valid JSON.", true);
    }
  }
  return app;
}

export function db(): Firestore {
  // getApps check mirrors the lazy init above.
  void getApps();
  return getFirestore(theApp());
}

export function authAdmin(): Auth {
  void getApps();
  return getAuth(theApp());
}

/**
 * Verify the caller's Firebase ID token (Authorization: Bearer …) and
 * return the verified uid. This is the ONLY source of identity — a
 * client-supplied uid is never trusted for authorization.
 */
export async function requireUid(req: FnRequest): Promise<string> {
  const header = req.headers.authorization;
  const token = header?.startsWith("Bearer ") ? header.slice("Bearer ".length) : undefined;
  if (!token) throw new HttpError(401, "Sign in is required for this operation.");
  try {
    const decoded = await authAdmin().verifyIdToken(token, true);
    if (typeof decoded.uid !== "string" || !decoded.uid) throw new Error("no uid in token");
    return decoded.uid;
  } catch {
    throw new HttpError(401, "Your session expired — sign in again.");
  }
}
