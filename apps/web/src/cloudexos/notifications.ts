/**
 * Cloudex notification service.
 *
 * A tiny store: apps push notifications (saves, errors, finished exports),
 * the desktop renders them as toasts and keeps the last 50 in the
 * notification center with a calendar beside them.
 */
import { useSyncExternalStore } from "react";
export interface CloudexNotification {
  id: number;
  appId: string | null;
  title: string;
  body: string;
  at: number;
}

let nextId = 1;
let items: CloudexNotification[] = [];
const listeners = new Set<() => void>();

function emit(): void {
  for (const l of listeners) l();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function snapshot(): CloudexNotification[] {
  return items;
}

export function useNotifications(): CloudexNotification[] {
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}

export function notify(appId: string | null, title: string, body = ""): void {
  items = [{ id: nextId++, appId, title, body, at: Date.now() }, ...items].slice(0, 50);
  emit();
}

/** Notify an error (also used by docSession and the storage layer). */
export function notifyError(appId: string | null, title: string): void {
  notify(appId, title);
}

export function dismissNotification(id: number): void {
  items = items.filter((n) => n.id !== id);
  emit();
}

export function clearNotifications(): void {
  items = [];
  emit();
}
