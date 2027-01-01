/**
 * System-wide Open/Save file dialogs over Cloudex Shared storage.
 *
 * Any application can `await openFileDialog({ mode: "save", ... })` and get
 * back a shared-store path — no per-app file pickers. The desktop renders the
 * single host component once; requests are queued through a tiny store.
 */
import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import type { ReactElement } from "react";
import { createSharedFolder, listSharedDir } from "../shared/storage/sharedStore";
import type { SharedEntry } from "../shared/storage/sharedStore";
import { extensionOf, formatForExtension } from "./fileFormats";

interface DialogOptions {
  uid: string;
  mode: "open" | "save";
  title?: string;
  /** Extensions to list (open) or offer (save). Empty = no filter. */
  exts?: string[];
  /** Save mode: pre-filled file name without extension. */
  defaultName?: string;
  /** Save mode: which extension is selected by default. */
  defaultExt?: string;
}

interface DialogRequest extends DialogOptions {
  resolve: (path: string | null) => void;
}

let current: DialogRequest | null = null;
let seq = 0;
const listeners = new Set<() => void>();

function emit(): void {
  for (const l of listeners) l();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function snapshot(): DialogRequest | null {
  return current;
}

/** Open the system dialog; resolves with a shared-store path or null. */
export function openFileDialog(opts: DialogOptions): Promise<string | null> {
  if (current) current.resolve(null); // replace any open dialog
  return new Promise((resolve) => {
    seq += 1;
    current = { ...opts, resolve };
    emit();
  });
}

export function useFileDialog(): DialogRequest | null {
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}

function close(path: string | null): void {
  const req = current;
  current = null;
  emit();
  req?.resolve(path);
}

/** The dialog panel itself. Rendered once by the desktop shell. */
export function FileDialogHost(): ReactElement | null {
  const req = useFileDialog();
  if (!req) return null;
  return <FileDialogPanel key={req.uid + req.mode + String(seq)} req={req} />;
}

function joinPath(dir: string, name: string): string {
  return dir ? `${dir}/${name}` : name;
}

function FileDialogPanel({ req }: { req: DialogRequest & { resolve: (p: string | null) => void } }): ReactElement {
  const exts = req.exts ?? [];
  const [dir, setDir] = useState("Documents");
  const [entries, setEntries] = useState<SharedEntry[]>([]);
  const [selected, setSelected] = useState<string | null>(null);
  const [name, setName] = useState(req.mode === "save" ? req.defaultName ?? "Untitled" : "");
  const [ext, setExt] = useState(req.mode === "save" ? req.defaultExt ?? exts[0] ?? "txt" : "");
  const [overwrite, setOverwrite] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [newFolder, setNewFolder] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const refresh = useCallback(async (d: string) => {
    setBusy(true);
    setError(null);
    try {
      setEntries(await listSharedDir(req.uid, d));
    } catch (err) {
      setEntries([]);
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }, []);

  useEffect(() => {
    void refresh(dir);
  }, [dir, refresh]);

  const files = entries.filter(
    (e) => e.kind === "file" && (exts.length === 0 || exts.includes(extensionOf(e.name))),
  );
  const folders = entries.filter((e) => e.kind === "dir");

  const crumbs = dir ? dir.split("/") : [];

  const confirmSave = (target: string): void => {
    close(target);
  };

  const trySave = (): void => {
    const base = name.trim();
    if (!base) return setError("A file name is required.");
    const withExt = ext && extensionOf(base) !== ext ? `${base}.${ext}` : base;
    const target = joinPath(dir, withExt);
    const clash = entries.some(
      (e) => e.kind === "file" && e.name.toLowerCase() === withExt.toLowerCase(),
    );
    if (clash && overwrite !== withExt) {
      setOverwrite(withExt);
      return;
    }
    confirmSave(target);
  };

  return (
    <div className="dialog-backdrop" role="presentation" onPointerDown={(e) => { if (e.target === e.currentTarget) close(null); }}>
      <div className="dialog file-dialog" role="dialog" aria-modal="true" aria-label={req.title ?? (req.mode === "save" ? "Save as" : "Open file")}>
        <header className="dialog-title">{req.title ?? (req.mode === "save" ? "Save as" : "Open file")}</header>
        <div className="dialog-body">
          <nav className="dialog-crumbs" aria-label="Location">
            <button type="button" className="link" onClick={() => setDir("")}>Cloudex Shared</button>
            {crumbs.map((c, i) => (
              <span key={i}>
                <span className="muted"> › </span>
                <button type="button" className="link" onClick={() => setDir(crumbs.slice(0, i + 1).join("/"))}>{c}</button>
              </span>
            ))}
          </nav>
          <div className="dialog-list">
            {busy ? <div className="dialog-empty">Loading…</div> : null}
            {!busy && folders.length === 0 && files.length === 0 ? (
              <div className="dialog-empty">{error ?? "No matching files here."}</div>
            ) : null}
            {folders.map((f) => (
              <button
                key={f.name}
                type="button"
                className={`dialog-row folder ${selected === joinPath(dir, f.name) ? "selected" : ""}`}
                onDoubleClick={() => { setDir(joinPath(dir, f.name)); setSelected(null); }}
                onClick={() => setSelected(joinPath(dir, f.name))}
              >
                <span aria-hidden="true">📁</span> {f.name}
              </button>
            ))}
            {files.map((f) => (
              <button
                key={f.name}
                type="button"
                className={`dialog-row file ${req.mode === "open" && selected === joinPath(dir, f.name) ? "selected" : ""}`}
                onDoubleClick={() => req.mode === "open" && close(joinPath(dir, f.name))}
                onClick={() => { setSelected(joinPath(dir, f.name)); if (req.mode === "save") setName(f.name.replace(/\.[^.]+$/, "")); }}
              >
                <span aria-hidden="true">📄</span> {f.name}
                <span className="dialog-row-size muted">{Math.max(1, Math.round(f.sizeBytes / 1024))} KB</span>
              </button>
            ))}
          </div>
          {error ? <p className="dialog-error" role="alert">{error}</p> : null}
          <div className="dialog-actions-row">
            <button type="button" className="btn btn-sm" onClick={() => setNewFolder("")}>New folder</button>
            <span className="spacer" />
            {req.mode === "open" && selected ? (
              <span className="muted small">{selected}</span>
            ) : null}
          </div>
          {newFolder !== null ? (
            <form
              className="dialog-inline-form"
              onSubmit={(e) => {
                e.preventDefault();
                const nm = newFolder.trim();
                if (!nm) return setNewFolder(null);
                void (async () => {
                  try {
                    await createSharedFolder(req.uid, joinPath(dir, nm));
                    setNewFolder(null);
                    await refresh(dir);
                  } catch (err) {
                    setError(err instanceof Error ? err.message : String(err));
                  }
                })();
              }}
            >
              <input autoFocus value={newFolder} onChange={(e) => setNewFolder(e.target.value)} aria-label="New folder name" placeholder="Folder name" />
              <button className="btn btn-sm btn-primary" type="submit">Create</button>
              <button className="btn btn-sm" type="button" onClick={() => setNewFolder(null)}>Cancel</button>
            </form>
          ) : null}
          {req.mode === "save" ? (
            <form
              className="dialog-save-form"
              onSubmit={(e) => {
                e.preventDefault();
                trySave();
              }}
            >
              <input value={name} onChange={(e) => { setName(e.target.value); setOverwrite(null); }} aria-label="File name" placeholder="File name" />
              {exts.length > 0 ? (
                <select value={ext} onChange={(e) => setExt(e.target.value)} aria-label="File type">
                  {exts.map((x) => (
                    <option key={x} value={x}>
                      .{x} — {formatForExtension(x) ? formatForExtension(x)!.mimeType.split("/")[1] : "file"}
                    </option>
                  ))}
                </select>
              ) : null}
            </form>
          ) : null}
          {overwrite ? (
            <p className="dialog-error" role="alert">
              “{overwrite}” already exists here. Save replaces it — press Save again to confirm.
            </p>
          ) : null}
        </div>
        <footer className="dialog-footer">
          <span className="muted small">{folders.length} folder(s) · {files.length} file(s)</span>
          <span className="spacer" />
          <button type="button" className="btn" onClick={() => close(null)}>Cancel</button>
          {req.mode === "open" ? (
            <button
              type="button"
              className="btn btn-primary"
              disabled={!selected || entries.every((e) => joinPath(dir, e.name) !== selected)}
              onClick={() => selected && close(selected)}
            >
              Open
            </button>
          ) : (
            <button type="button" className="btn btn-primary" onClick={trySave}>Save</button>
          )}
        </footer>
      </div>
    </div>
  );
}
