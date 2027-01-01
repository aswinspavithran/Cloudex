/**
 * Cloudex OS desktop session — what persists when the user leaves.
 *
 * Per account, in localStorage: theme, wallpaper, the open windows (which
 * app, position, size) and enough state for the Notepad to restore the file
 * it had open. Saved debounced on every change and flushed on unload, so a
 * refresh or an OS switch and return restores the desktop as it was.
 *
 * This is a layout session, not a VM checkpoint: the Cloudex OS apps are
 * ordinary web apps whose data (files, notes) lives in the shared store, so
 * restoring the session restores exactly what the user sees, nothing is
 * "running" in the background.
 */
import { APP_IDS } from "./fileFormats";
import type { DesktopAppId } from "./fileFormats";

export type ThemeName = "light" | "dark";

export type { DesktopAppId };

export interface DesktopWindowLayout {
  app: DesktopAppId;
  x: number;
  y: number;
  width: number;
  height: number;
  /** Max Z order at save time; used to restore focus order (lowest first). */
  z: number;
  /** Shared-store file the window was opened with (file association). */
  openPath?: string | null;
  /** Virtual desktop the window lives on. */
  desktopId?: number;
}

export interface CloudexOsSession {
  theme: ThemeName;
  wallpaper: string;
  windows: DesktopWindowLayout[];
  /** Notepad state: the shared-file path it had open, when any. */
  notepadPath: string | null;
  /** Set by saveSession; not required from callers. */
  savedAtMs?: number;
}

const DEFAULT_SESSION: CloudexOsSession = {
  theme: "light",
  wallpaper: "aurora",
  windows: [],
  notepadPath: null,
  savedAtMs: 0,
};

export const WALLPAPERS = ["aurora", "dawn", "meadow", "midnight"] as const;

function key(uid: string): string {
  return `cloudex.os.session.${uid}.v1`;
}

export function loadSession(uid: string): CloudexOsSession {
  try {
    const raw = localStorage.getItem(key(uid));
    if (!raw) return { ...DEFAULT_SESSION };
    const parsed = JSON.parse(raw) as Partial<CloudexOsSession>;
    const theme: ThemeName = parsed.theme === "dark" ? "dark" : "light";
    const wallpaper =
      typeof parsed.wallpaper === "string" && (WALLPAPERS as readonly string[]).includes(parsed.wallpaper)
        ? parsed.wallpaper
        : DEFAULT_SESSION.wallpaper;
    const windows = Array.isArray(parsed.windows)
      ? parsed.windows.filter(
          (w): w is DesktopWindowLayout =>
            !!w &&
            (APP_IDS as readonly string[]).includes(w.app) &&
            typeof w.x === "number" &&
            typeof w.y === "number" &&
            typeof w.width === "number" &&
            typeof w.height === "number",
        )
      : [];
    return {
      theme,
      wallpaper,
      windows,
      notepadPath: typeof parsed.notepadPath === "string" ? parsed.notepadPath : null,
      savedAtMs: typeof parsed.savedAtMs === "number" ? parsed.savedAtMs : 0,
    };
  } catch {
    return { ...DEFAULT_SESSION };
  }
}

export function saveSession(uid: string, session: CloudexOsSession): void {
  try {
    localStorage.setItem(key(uid), JSON.stringify({ ...session, savedAtMs: Date.now() }));
  } catch {
    // Storage full/disabled: the desktop works for this visit; layout is not restored.
  }
}

/** Apply the theme to the document root (CSS variables switch on [data-theme]). */
export function applyTheme(theme: ThemeName): void {
  document.documentElement.dataset.theme = theme;
}
