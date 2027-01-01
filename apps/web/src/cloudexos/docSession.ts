/**
 * Shared document-session hook for every file-editing Cloudex app.
 *
 * Owns the boring, identical half of Writer/Sheets/Slides/Notes/Code Editor:
 * open (dialog or association path), Save, Save As, autosave (debounced),
 * dirty tracking and error reporting through notifications. The app itself
 * only supplies the serializer and the editor UI.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { readSharedFile, writeSharedFile } from "../shared/storage/sharedStore";
import { openFileDialog } from "./fileDialogs";
import { notify, notifyError } from "./notifications";

export interface DocSessionOptions {
  uid: string;
  /** Extensions the app can write (Save As picker). Empty = free name. */
  exts: string[];
  /** Serialise the current document. Called on save and autosave. */
  getData: () => Uint8Array | string | Promise<Uint8Array | string>;
  /** App name used in notifications and Save As titles. */
  appName: string;
  /** The format Save As should preselect (the app's current format). */
  defaultExt?: () => string;
  /** Debounce for autosave (ms). Default 2500. */
  autosaveMs?: number;
}

export interface DocSession {
  /** Shared-store path of the open document, when any. */
  path: string | null;
  /** File name only (for title bars). */
  fileName: string;
  dirty: boolean;
  saving: boolean;
  lastSavedAt: number | null;
  /** Read a specific shared-store path (used by file association). */
  openPath: (path: string) => Promise<Uint8Array | null>;
  /** Open the system picker, then read the chosen file. */
  pickOpen: () => Promise<Uint8Array | null>;
  /** Write to the current path (or asks for one when none is set). */
  save: () => Promise<boolean>;
  /** Save As: system picker, then write. */
  saveAs: () => Promise<boolean>;
  /** Mark the document modified — triggers debounced autosave. */
  modify: () => void;
  /** Forget the current document (after explicit close). */
  reset: () => void;
}

const AUTOSAVE_MS_DEFAULT = 2500;

export function useDocSession(opts: DocSessionOptions): DocSession {
  const { uid, exts, appName } = opts;
  const [path, setPath] = useState<string | null>(null);
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [lastSavedAt, setLastSavedAt] = useState<number | null>(null);
  const getDataRef = useRef(opts.getData);
  getDataRef.current = opts.getData;
  const defaultExtRef = useRef(opts.defaultExt);
  defaultExtRef.current = opts.defaultExt;
  const autosaveMs = opts.autosaveMs ?? AUTOSAVE_MS_DEFAULT;
  const dirtyRef = useRef(false);
  const pathRef = useRef<string | null>(null);
  dirtyRef.current = dirty;
  pathRef.current = path;

  const write = useCallback(
    async (target: string, quiet: boolean): Promise<boolean> => {
      setSaving(true);
      try {
        const data = await getDataRef.current();
        const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data;
        await writeSharedFile(uid, target, bytes);
        setPath(target);
        setDirty(false);
        setLastSavedAt(Date.now());
        if (!quiet) notify(appName, `Saved ${target.split("/").pop() ?? target}`);
        return true;
      } catch (err) {
        notifyError(
          appName,
          `Could not save ${target}: ${err instanceof Error ? err.message : String(err)}`,
        );
        return false;
      } finally {
        setSaving(false);
      }
    },
    [uid, appName],
  );

  const saveAsRef = useRef<() => Promise<boolean>>(async () => false);

  saveAsRef.current = useCallback(async (): Promise<boolean> => {
    const target = await openFileDialog({
      uid,
      mode: "save",
      title: `${appName} — Save as`,
      exts,
      defaultName: pathRef.current?.split("/").pop()?.replace(/\.[^.]+$/, "") ?? "Untitled",
      defaultExt: defaultExtRef.current?.() ?? exts[0],
    });
    if (!target) return false;
    return write(target, false);
  }, [uid, exts, appName, write]);

  // save() with no path delegates to Save As.
  const saveReal = useCallback(async (): Promise<boolean> => {
    if (pathRef.current) return write(pathRef.current, false);
    return saveAsRef.current();
  }, [write]);
  const saveAs = useCallback(async (): Promise<boolean> => saveAsRef.current(), []);

  const openPath = useCallback(
    async (target: string): Promise<Uint8Array | null> => {
      try {
        const bytes = await readSharedFile(uid, target);
        setPath(target);
        setDirty(false);
        setLastSavedAt(null);
        return bytes;
      } catch (err) {
        notifyError(appName, `Could not open ${target}: ${err instanceof Error ? err.message : String(err)}`);
        return null;
      }
    },
    [uid, appName],
  );

  const pickOpen = useCallback(async (): Promise<Uint8Array | null> => {
    const target = await openFileDialog({ uid, mode: "open", title: `${appName} — Open`, exts });
    if (!target) return null;
    return openPath(target);
  }, [uid, exts, appName, openPath]);

  const modify = useCallback(() => setDirty(true), []);
  const reset = useCallback(() => {
    setPath(null);
    setDirty(false);
    setLastSavedAt(null);
  }, []);

  // Debounced autosave while a document path exists.
  useEffect(() => {
    if (!dirty || !path) return;
    const t = window.setTimeout(() => {
      if (dirtyRef.current && pathRef.current) void write(pathRef.current, true);
    }, autosaveMs);
    return () => window.clearTimeout(t);
  }, [dirty, path, autosaveMs, write]);

  return {
    path,
    fileName: path ? (path.split("/").pop() ?? "Untitled") : "Untitled",
    dirty,
    saving,
    lastSavedAt,
    openPath,
    pickOpen,
    save: saveReal,
    saveAs,
    modify,
    reset,
  };
}

/** Read a file from the shared store as text (convenience for code/text apps). */
export async function readDocText(uid: string, path: string): Promise<string | null> {
  try {
    const bytes = await readSharedFile(uid, path);
    return new TextDecoder().decode(bytes);
  } catch {
    return null;
  }
}
