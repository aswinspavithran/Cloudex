/**
 * Per-account OS preferences: the default OS at sign-in and the last OS
 * the account actually used (for the Boot Center's "continue where you left
 * off" indicators).
 */
export type DefaultOsPref = "boot-center" | "cloudex-os" | "windows7";
export type OsId = "cloudex-os" | "windows7";

const DEFAULT_OS_KEY = (uid: string) => `cloudex.os.defaultOs.${uid}.v1`;
const LAST_USED_KEY = (uid: string) => `cloudex.os.lastUsed.${uid}.v1`;

export function loadDefaultOs(uid: string): DefaultOsPref {
  try {
    const raw = localStorage.getItem(DEFAULT_OS_KEY(uid));
    return raw === "cloudex-os" || raw === "windows7" || raw === "boot-center" ? raw : "boot-center";
  } catch {
    return "boot-center";
  }
}

export function saveDefaultOs(uid: string, pref: DefaultOsPref): void {
  try {
    localStorage.setItem(DEFAULT_OS_KEY(uid), pref);
  } catch {
    // ignore — preference stays for this session
  }
}

export function loadLastUsedOs(uid: string): { os: OsId; atMs: number } | null {
  try {
    const raw = localStorage.getItem(LAST_USED_KEY(uid));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { os?: unknown; atMs?: unknown };
    if (parsed.os !== "cloudex-os" && parsed.os !== "windows7") return null;
    return { os: parsed.os, atMs: typeof parsed.atMs === "number" ? parsed.atMs : 0 };
  } catch {
    return null;
  }
}

export function saveLastUsedOs(uid: string, os: OsId): void {
  try {
    localStorage.setItem(LAST_USED_KEY(uid), JSON.stringify({ os, atMs: Date.now() }));
  } catch {
    // ignore
  }
}
