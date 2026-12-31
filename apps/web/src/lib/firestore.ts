/**
 * Client-side Firestore (metadata only).
 *
 * What lives here (small, per-account, quota-friendly):
 *   - users/{uid}                     profile (email, name, photo)
 *   - users/{uid}/connections/*        provider connection status (written
 *                                      server-side; clients read only)
 *
 * What never lives in Firestore: files, ISOs, virtual disks, blobs — those
 * stay in browser storage (OPFS) or the provider (Telegram/Drive), with
 * only tiny references and metadata in the vault collections.
 *
 * Every call degrades gracefully: when the project has no Firestore
 * database yet (owner has not created/deployed rules), callers receive a
 * clear, honest status instead of an unhandled error. Auth is unaffected.
 */
import { doc, getDoc, getFirestore, setDoc, updateDoc, type Firestore } from "firebase/firestore";
import { getFirebaseApp } from "./firebase";

let cachedDb: Firestore | null = null;

export function getDb(): Firestore {
  if (!cachedDb) {
    cachedDb = getFirestore(getFirebaseApp());
  }
  return cachedDb;
}

export type FirestoreStatus = "ok" | "unavailable";

export class FirestoreUnavailableError extends Error {
  constructor(detail: string) {
    super(
      `Cloud Firestore is not reachable for this project yet (${detail}). ` +
        "Accounts and local storage work — provider metadata sync needs the owner to create the database (see docs/STORAGE_PLATFORM.md).",
    );
    this.name = "FirestoreUnavailableError";
  }
}

/** Wrap a Firestore call so unavailable-database errors become explicit. */
async function guarded<T>(op: () => Promise<T>): Promise<T> {
  try {
    return await op();
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (
      /permission-denied|unavailable|not-found|firestore.*not.*enabled|database.*does not exist|deadline-exceeded/i.test(
        message,
      )
    ) {
      throw new FirestoreUnavailableError(message.slice(0, 120));
    }
    throw err;
  }
}

export interface UserProfile {
  email: string | null;
  displayName: string | null;
  photoURL: string | null;
  createdAtMs: number;
  lastLoginAtMs: number;
  /** Mirrored default-OS preference (cross-device); localStorage is primary. */
  defaultOs?: string;
}

/** Create-or-update the account's profile doc (own doc only — rules enforce). */
export async function upsertUserProfile(uid: string, profile: Partial<UserProfile>): Promise<FirestoreStatus> {
  try {
    const ref = doc(getDb(), "users", uid);
    await guarded(() => updateDoc(ref, profile));
    return "ok";
  } catch (err) {
    // Doc may not exist yet — create it once.
    try {
      await guarded(() =>
        setDoc(
          doc(getDb(), "users", uid),
          {
            email: profile.email ?? null,
            displayName: profile.displayName ?? null,
            photoURL: profile.photoURL ?? null,
            createdAtMs: Date.now(),
            lastLoginAtMs: Date.now(),
          },
          { merge: true },
        ),
      );
      return "ok";
    } catch {
      if (err instanceof Error && /not-found/i.test(err.message)) return "unavailable";
      throw err;
    }
  }
}

export async function readUserProfile(uid: string): Promise<UserProfile | null> {
  try {
    const snap = await guarded(() => getDoc(doc(getDb(), "users", uid)));
    if (!snap.exists()) return null;
    const data = snap.data();
    return {
      email: (data.email as string | null) ?? null,
      displayName: (data.displayName as string | null) ?? null,
      photoURL: (data.photoURL as string | null) ?? null,
      createdAtMs: (data.createdAtMs as number) ?? 0,
      lastLoginAtMs: (data.lastLoginAtMs as number) ?? 0,
      defaultOs: typeof data.defaultOs === "string" ? data.defaultOs : undefined,
    };
  } catch (err) {
    if (err instanceof FirestoreUnavailableError) return null;
    throw err;
  }
}

export interface ProviderConnection {
  connected: boolean;
  detail?: string;
}

/** Read a provider connection doc (server-maintained, client-readable). */
export async function readProviderConnection(
  uid: string,
  provider: "telegram" | "gdrive",
): Promise<ProviderConnection | null> {
  try {
    const snap = await guarded(() =>
      getDoc(doc(getDb(), "users", uid, "connections", provider)),
    );
    if (!snap.exists()) return null;
    return { connected: snap.data()?.connected === true };
  } catch (err) {
    if (err instanceof FirestoreUnavailableError) return null;
    throw err;
  }
}

/**
 * Mirror the default-OS preference to the account profile (best-effort;
 * localStorage remains the primary store — Firestore adds cross-device).
 */
export async function mirrorDefaultOs(uid: string, pref: string): Promise<void> {
  try {
    await guarded(() =>
      setDoc(doc(getDb(), "users", uid), { defaultOs: pref, lastLoginAtMs: Date.now() }, { merge: true }),
    );
  } catch {
    // Firestore unavailable (database not created / offline) — local pref still applies.
  }
}
