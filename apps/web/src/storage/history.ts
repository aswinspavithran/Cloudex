/**
 * Per-account transfer history (localStorage).
 *
 * Kept local on purpose: cross-device sync of "which files moved where"
 * would burn Firestore free-tier quota for data the device can own, and
 * nothing in the spec needs it server-side. Provider CONNECTION metadata
 * (the part that must follow the account) is what syncs via Firestore.
 */
import type { ProviderId, TransferRecord } from "./types";

const HISTORY_KEY = (uid: string) => `cloudex.storage.transfers.${uid}.v1`;
const MAX_RECORDS = 200;

function read(uid: string): TransferRecord[] {
  try {
    const raw = localStorage.getItem(HISTORY_KEY(uid));
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (r): r is TransferRecord =>
        !!r && typeof r === "object" &&
        typeof (r as TransferRecord).id === "string" &&
        typeof (r as TransferRecord).source?.provider === "string" &&
        typeof (r as TransferRecord).destination?.provider === "string",
    );
  } catch {
    return [];
  }
}

function write(uid: string, records: TransferRecord[]): void {
  try {
    localStorage.setItem(HISTORY_KEY(uid), JSON.stringify(records.slice(0, MAX_RECORDS)));
  } catch {
    // Storage full: history is best-effort, never a data path.
  }
}

export function appendTransfer(record: TransferRecord): void {
  const uid = currentUid();
  write(uid, [record, ...read(uid)]);
}

export function updateTransfer(record: TransferRecord): void {
  const uid = currentUid();
  const records = read(uid);
  const idx = records.findIndex((r) => r.id === record.id);
  if (idx === -1) return;
  records[idx] = record;
  write(uid, records);
}

export function listTransfers(uid?: string): TransferRecord[] {
  return read(uid ?? currentUid());
}

/** Last successful backup of `sourceProvider` → `destProvider` (for the dashboard). */
export function lastBackupAtMs(uid: string, source: ProviderId, dest: ProviderId): number | null {
  const hit = read(uid).find(
    (r) =>
      r.kind === "backup" && r.status === "done" &&
      r.source.provider === source && r.destination.provider === dest,
  );
  return hit?.endedAtMs ?? null;
}

export function clearTransfers(uid: string): void {
  try {
    localStorage.removeItem(HISTORY_KEY(uid));
  } catch {
    // ignore
  }
}

/**
 * The uid whose history we track. The storage layer is used from the
 * desktop (authenticated); the emulator page uses per-uid names already.
 */
function currentUid(): string {
  try {
    const raw = localStorage.getItem("cloudex.uid.current");
    return raw ?? "local";
  } catch {
    return "local";
  }
}

/** Set by the desktop on sign-in so history lands in the right account. */
export function setCurrentUid(uid: string): void {
  try {
    localStorage.setItem("cloudex.uid.current", uid);
  } catch {
    // ignore
  }
}
