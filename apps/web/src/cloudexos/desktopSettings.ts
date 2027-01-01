/**
 * Desktop personalisation store (theme, wallpaper, taskbar options).
 *
 * Owns the per-account look-and-feel state so both the desktop shell and
 * the Settings app read/write the same source without prop plumbing.
 * Theme/wallpaper persist with the per-account session; shell options
 * persist under a local key.
 */
import { useSyncExternalStore } from "react";
import { WALLPAPERS, applyTheme, loadSession, saveSession } from "./session";
import type { ThemeName } from "./session";

export interface DesktopSettings {
  theme: ThemeName;
  wallpaper: string;
  /** Win11-style taskbar alignment. */
  taskbarAlign: "center" | "left";
  /** Show the full app set as desktop icons. */
  showDesktopIcons: boolean;
}

const KEY = "cloudex.os.shell.v1";

/** The signed-in account id (set by the desktop on mount / auth change). */
let currentUid = "";

function loadFromStorage(): DesktopSettings {
  let parsed: Partial<DesktopSettings> = {};
  try {
    const raw = localStorage.getItem(KEY);
    if (raw) parsed = JSON.parse(raw) as Partial<DesktopSettings>;
  } catch {
    parsed = {};
  }
  let theme: ThemeName = parsed.theme === "dark" ? "dark" : "light";
  let wallpaper =
    typeof parsed.wallpaper === "string" && (WALLPAPERS as readonly string[]).includes(parsed.wallpaper)
      ? parsed.wallpaper
      : "aurora";
  if (currentUid) {
    // The per-account session wins for theme/wallpaper (account sync).
    const session = loadSession(currentUid);
    theme = session.theme;
    if ((WALLPAPERS as readonly string[]).includes(session.wallpaper)) wallpaper = session.wallpaper;
  }
  return {
    theme,
    wallpaper,
    taskbarAlign: parsed.taskbarAlign === "left" ? "left" : "center",
    showDesktopIcons: parsed.showDesktopIcons !== false,
  };
}

let settings: DesktopSettings = loadFromStorage();
const listeners = new Set<() => void>();

export function setSettingsUid(uid: string): void {
  currentUid = uid;
  settings = loadFromStorage();
  applyTheme(settings.theme);
  emit();
}

function emit(): void {
  for (const l of listeners) l();
}

function persist(next: DesktopSettings): void {
  settings = next;
  try {
    localStorage.setItem(KEY, JSON.stringify(next));
    if (currentUid) {
      const session = loadSession(currentUid);
      saveSession(currentUid, { ...session, theme: next.theme, wallpaper: next.wallpaper });
    }
  } catch {
    // Storage disabled: settings last for this visit only.
  }
  applyTheme(next.theme);
  emit();
}

export function useDesktopSettings(): DesktopSettings {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => settings,
    () => settings,
  );
}

export function setTheme(theme: ThemeName): void {
  persist({ ...settings, theme });
}

export function setWallpaper(wallpaper: string): void {
  if ((WALLPAPERS as readonly string[]).includes(wallpaper)) {
    persist({ ...settings, wallpaper });
  }
}

export function setTaskbarAlign(align: "center" | "left"): void {
  persist({ ...settings, taskbarAlign: align });
}

export function setShowDesktopIcons(show: boolean): void {
  persist({ ...settings, showDesktopIcons: show });
}
