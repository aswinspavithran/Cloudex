/**
 * Account identity helpers shared by every Cloudex surface.
 *
 * All per-user browser state (install records, shared folders, desktop
 * sessions, OS preferences) is keyed by a stable account id. Firebase users
 * get their real `user.uid`; in local mode (no Firebase project configured)
 * a fixed `"local"` id keeps the whole experience usable on one device with
 * honest, clearly-labelled isolation: the "local" account is this browser
 * profile, nothing more.
 */
export const LOCAL_UID = "local";

/** The account id used for per-user storage. */
export function uidOf(user: { uid?: string } | null | undefined): string {
  const uid = user?.uid;
  return typeof uid === "string" && uid.trim() ? uid.trim() : LOCAL_UID;
}

/** True when the account is the local (unauthenticated) browser-profile account. */
export function isLocalAccount(uid: string): boolean {
  return uid === LOCAL_UID;
}

/** A short, human-friendly label for the account (email or "local"). */
export function accountLabel(user: { email?: string | null; displayName?: string | null } | null | undefined): string {
  return user?.email ?? user?.displayName ?? LOCAL_UID;
}
