/**
 * FileManagerApp — the Cloudex Shared folder, in Cloudex OS.
 *
 * Real CRUD over the per-account shared tree (OPFS): browse, create
 * folders, upload from this device, download, rename, delete, and open text
 * files in the Notepad. The same tree is materialized onto the shared FAT32
 * disk when Windows 7 launches — so what you manage here is exactly what
 * Windows sees, and files changed in Windows come back here on your next
 * Windows launch.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import {
  type SharedEntry,
  createSharedFolder,
  deleteSharedEntry,
  ensureSharedTree,
  joinPath,
  listSharedDir,
  readSharedFile,
  renameSharedEntry,
  sharedUsageBytes,
  writeSharedFile,
} from "../../shared/storage/sharedStore";
import { formatBytes } from "../../lib/format";

const TEXT_EXTENSIONS = ["txt", "md", "json", "csv", "log", "xml", "html", "css", "js", "ts"];

function isTextFile(name: string): boolean {
  const ext = name.split(".").pop()?.toLowerCase() ?? "";
  return TEXT_EXTENSIONS.includes(ext);
}

export function FileManagerApp({
  uid,
  onOpenText,
}: {
  uid: string;
  onOpenText: (path: string) => void;
}): JSX.Element {
  const [cwd, setCwd] = useState("");
  const [entries, setEntries] = useState<SharedEntry[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [renaming, setRenaming] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState("");
  const [usage, setUsage] = useState<number | null>(null);
  const fileInput = useRef<HTMLInputElement | null>(null);

  const refresh = useCallback(async () => {
    setError(null);
    try {
      await ensureSharedTree(uid);
      const [list, used] = await Promise.all([listSharedDir(uid, cwd), sharedUsageBytes(uid)]);
      setEntries(list);
      setUsage(used);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, [uid, cwd]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const upload = async (file: File | undefined) => {
    if (!file) return;
    setBusy(`Uploading ${file.name}…`);
    setError(null);
    try {
      const data = new Uint8Array(await file.arrayBuffer());
      await writeSharedFile(uid, joinPath(cwd, file.name), data);
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  };

  const download = async (entry: SharedEntry) => {
    const path = joinPath(cwd, entry.name);
    setBusy(`Reading ${entry.name}…`);
    setError(null);
    try {
      const data = await readSharedFile(uid, path);
      const blob = new Blob([data.slice().buffer], { type: "application/octet-stream" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = entry.name;
      a.click();
      URL.revokeObjectURL(url);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  };

  const newFolder = async () => {
    const name = window.prompt("Folder name");
    if (!name) return;
    setBusy("Creating folder…");
    try {
      await createSharedFolder(uid, joinPath(cwd, name));
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  };

  const remove = async (entry: SharedEntry) => {
    const path = joinPath(cwd, entry.name);
    const question =
      entry.kind === "dir"
        ? `Delete "${entry.name}" and everything inside it? This also removes the folder from Windows 7 after your next Windows launch.`
        : `Delete "${entry.name}"? It will also disappear from Windows 7 after your next Windows launch.`;
    if (!window.confirm(question)) return;
    setBusy("Deleting…");
    try {
      await deleteSharedEntry(uid, path, { recursive: true });
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  };

  const startRename = (entry: SharedEntry) => {
    setRenaming(entry.name);
    setRenameValue(entry.name);
  };
  const commitRename = async () => {
    const oldName = renaming;
    setRenaming(null);
    if (!oldName) return;
    const next = renameValue.trim();
    if (!next || next === oldName) return;
    try {
      await renameSharedEntry(uid, joinPath(cwd, oldName), next);
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const open = (entry: SharedEntry) => {
    if (entry.kind === "dir") {
      setCwd(joinPath(cwd, entry.name));
    } else if (isTextFile(entry.name)) {
      onOpenText(joinPath(cwd, entry.name));
    } else {
      void download(entry);
    }
  };

  const crumbs = cwd ? cwd.split("/") : [];

  return (
    <div className="fileman">
      <div className="fileman-toolbar">
        <button className="btn btn-sm" type="button" onClick={() => setCwd("")} disabled={!cwd}>
          ↑ Home
        </button>
        {crumbs.length > 0 ? (
          <span className="fileman-crumbs">
            {crumbs.map((c, i) => (
              <button
                key={i}
                type="button"
                className="crumb"
                onClick={() => setCwd(crumbs.slice(0, i + 1).join("/"))}
              >
                {c}
              </button>
            ))}
          </span>
        ) : (
          <span className="fileman-title">Cloudex Shared</span>
        )}
        <span className="spacer" />
        <button className="btn btn-sm" type="button" onClick={() => void newFolder()}>
          New folder
        </button>
        <button className="btn btn-sm" type="button" onClick={() => fileInput.current?.click()}>
          Upload
        </button>
        <input
          ref={fileInput}
          type="file"
          className="visually-hidden"
          onChange={(e) => void upload(e.target.files?.[0])}
        />
      </div>

      {busy ? (
        <div className="alert alert-info xsmall" role="status">{busy}</div>
      ) : null}
      {error ? (
        <div className="alert alert-error xsmall" role="alert">{error}</div>
      ) : null}

      <div className="fileman-list" role="list">
        {entries.length === 0 ? (
          <p className="muted small fileman-empty">This folder is empty.</p>
        ) : (
          entries.map((entry) => (
            <div
              key={entry.name}
              className="fileman-entry"
              role="listitem"
              onDoubleClick={() => open(entry)}
            >
              {renaming === entry.name ? (
                <input
                  autoFocus
                  className="rename-input"
                  value={renameValue}
                  onChange={(e) => setRenameValue(e.target.value)}
                  onBlur={() => void commitRename()}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") void commitRename();
                    if (e.key === "Escape") setRenaming(null);
                  }}
                />
              ) : (
                <>
                  <button className="fileman-open" type="button" onClick={() => open(entry)} title="Open">
                    <span aria-hidden="true">{entry.kind === "dir" ? "📁" : isTextFile(entry.name) ? "📝" : "📄"}</span>
                    <span className="fileman-name">{entry.name}</span>
                  </button>
                  <span className="fileman-meta">
                    {entry.kind === "file" ? formatBytes(entry.sizeBytes) : "folder"}
                  </span>
                  <span className="fileman-actions">
                    {entry.kind === "file" ? (
                      <button type="button" title="Download" onClick={() => void download(entry)}>⬇</button>
                    ) : null}
                    <button type="button" title="Rename" onClick={() => startRename(entry)}>✎</button>
                    <button type="button" title="Delete" onClick={() => void remove(entry)}>🗑</button>
                  </span>
                </>
              )}
            </div>
          ))
        )}
      </div>

      <footer className="fileman-foot muted xsmall">
        {usage !== null ? `${formatBytes(usage)} used in Cloudex Shared · ` : ""}
        Same files as inside Windows 7 — changes sync when you next launch Windows.
      </footer>
    </div>
  );
}
