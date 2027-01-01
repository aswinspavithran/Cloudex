/**
 * Start-menu pin preferences (shared by the desktop Start menu and the
 * App Store). Persisted per browser profile; the desktop merges the
 * default pins with the user's edits.
 */
import { DEFAULT_PINNED } from "../appRegistry";
import type { DesktopAppId } from "../fileFormats";

const KEY = "cloudex.startpins.v1";

/** The user's pinned app ids, or the defaults on first run. */
export function startPinPrefs(): DesktopAppId[] {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return [...DEFAULT_PINNED];
    const parsed = JSON.parse(raw) as DesktopAppId[];
    if (Array.isArray(parsed) && parsed.length) return parsed;
  } catch {
    // fall through to defaults
  }
  return [...DEFAULT_PINNED];
}

/** Pin (add at the front) or unpin an app; returns the new list. */
export function toggleStartPin(id: DesktopAppId): DesktopAppId[] {
  const current = startPinPrefs();
  const next = current.includes(id)
    ? current.filter((x) => x !== id)
    : [id, ...current];
  if (!next.length) next.push(...DEFAULT_PINNED.filter((d) => d !== id).slice(0, 1));
  try {
    localStorage.setItem(KEY, JSON.stringify(next));
  } catch {
    // preference lasts for this visit only
  }
  return next;
}

/** Reorder pins by moving an app to a new index (drag & drop support). */
export function reorderStartPin(id: DesktopAppId, toIndex: number): DesktopAppId[] {
  const current = startPinPrefs().filter((x) => x !== id);
  const next = [...current];
  next.splice(Math.max(0, Math.min(next.length, toIndex)), 0, id);
  try {
    localStorage.setItem(KEY, JSON.stringify(next));
  } catch {
    // ignore
  }
  return next;
}
