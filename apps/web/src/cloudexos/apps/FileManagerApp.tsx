/**
 * FileManagerApp — the unified Cloudex File Manager.
 *
 * One tree on the left (Quick Access + connected providers), one listing on
 * the right — grid or list, sortable, searchable, multi-select. Files carry
 * their provider and original location; cross-provider copy/move goes
 * through the transfer engine (download → upload → verify → only then
 * offer to delete the original). Nothing unsupported is faked: providers
 * that are not connected are shown as such and their rows never render.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { formatStorageBytes } from "../../storage/types";
import { type FileMeta, type ProviderId } from "../../storage/types";
import { createRegistry, searchListing, sortFiles, type SortKey } from "../../storage/registry";
import { transferFile } from "../../storage/transferEngine";

interface ProviderUi {
  id: ProviderId;
  label: string;
  icon: string;
  connected: boolean;
  detail: string;
}

export function FileManagerApp({
  uid,
  onOpenText,
}: {
  uid: string;
  onOpenText: (path: string) => void;
}): JSX.Element {
  const registry = useMemo(() => createRegistry(uid), [uid]);
  const [providers, setProviders] = useState<ProviderUi[]>([
    { id: "local", label: "Cloudex Shared", icon: "💾", connected: true, detail: "this device" },
    { id: "telegram", label: "Telegram Vault", icon: "✈", connected: false, detail: "checking…" },
    { id: "gdrive", label: "Google Drive", icon: "🌐", connected: false, detail: "checking…" },
  ]);
  const [current, setCurrent] = useState<ProviderId>("local");
  const [cwd, setCwd] = useState("");
  const [entries, setEntries] = useState<FileMeta[]>([]);
  const [view, setView] = useState<"list" | "grid">("list");
  const [sortKey, setSortKey] = useState<SortKey>("name");
  const [ascending, setAscending] = useState(true);
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const [picker, setPicker] = useState<{ files: FileMeta[]; mode: "copy" | "move" } | null>(null);
  const fileInput = useRef<HTMLInputElement | null>(null);

  // Provider connection states (honest — ask each provider).
  useEffect(() => {
    let alive = true;
    void (async () => {
      const states = await Promise.all(
        (["telegram", "gdrive"] as ProviderId[]).map(async (id) => {
          try {
            const state = await registry.getProvider(id).checkConnection();
            return { id, connected: state.status === "connected", detail: state.detail };
          } catch {
            return { id, connected: false, detail: "unavailable" };
          }
        }),
      );
      if (!alive) return;
      setProviders((prev) =>
        prev.map((p) => {
          const hit = states.find((s) => s.id === p.id);
          return hit ? { ...p, connected: hit.connected, detail: hit.detail } : p;
        }),
      );
    })();
    return () => {
      alive = false;
    };
  }, [registry]);

  const refresh = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const listing = query.trim()
        ? await searchListing(registry.getProvider(current), "", query)
        : await registry.getProvider(current).listFiles(cwd);
      setEntries(sortFiles(listing, sortKey, ascending));
      setSelected(new Set());
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      setError(
        (err as { setup?: boolean }).setup === true || /not configured/i.test(message)
          ? `${message}`
          : message,
      );
      setEntries([]);
    } finally {
      setLoading(false);
    }
  }, [registry, current, cwd, query, sortKey, ascending]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const crumbs = cwd ? cwd.split("/") : [];
  const providerConnected = (id: ProviderId) => id === "local" || providers.find((p) => p.id === id)?.connected === true;

  const open = (entry: FileMeta) => {
    if (entry.kind === "dir") {
      setCwd(entry.path);
      setQuery("");
    } else if (entry.provider === "local" && /\.(txt|md|json|csv|log|xml|html|css|js|ts)$/i.test(entry.name)) {
      onOpenText(entry.path);
    } else {
      void download([entry]);
    }
  };

  const upload = async (file: File | undefined) => {
    if (!file) return;
    const provider = registry.getProvider(current);
    setToast(`Uploading ${file.name} to ${provider.label}…`);
    setError(null);
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      const target = cwd ? `${cwd}/${file.name}` : file.name;
      await provider.uploadFile(target, bytes);
      setToast(`Uploaded ${file.name} (${formatStorageBytes(bytes.byteLength)}).`);
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setToast(null);
    }
  };

  const download = async (files: FileMeta[]) => {
    setError(null);
    for (const file of files) {
      try {
        setToast(`Downloading ${file.name}…`);
        const provider = registry.getProvider(file.provider);
        const data = await provider.downloadFile(file.path);
        const blob = new Blob([data.slice().buffer], { type: "application/octet-stream" });
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url;
        a.download = file.name;
        a.click();
        URL.revokeObjectURL(url);
        setToast(`Downloaded ${file.name}.`);
      } catch (err) {
        setError(`${file.name}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  };

  const remove = async (files: FileMeta[]) => {
    if (
      !window.confirm(
        files.length === 1
          ? `Delete "${files[0].name}" from ${registry.getProvider(files[0].provider).label}?`
          : `Delete ${files.length} files from ${registry.getProvider(files[0].provider).label}?`,
      )
    ) {
      return;
    }
    setError(null);
    const provider = registry.getProvider(files[0].provider);
    try {
      for (const f of files) await provider.deleteFile(f.path);
      setToast("Deleted.");
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const rename = async (entry: FileMeta) => {
    const next = window.prompt(`Rename "${entry.name}" to:`, entry.name);
    if (!next || next === entry.name) return;
    try {
      await registry.getProvider(entry.provider).renameFile(entry.path, next);
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const newFolder = async () => {
    const name = window.prompt("Folder name");
    if (!name) return;
    try {
      const target = cwd ? `${cwd}/${name}` : name;
      await registry.getProvider(current).createFolder(target);
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const startTransfer = (files: FileMeta[], mode: "copy" | "move") => {
    setPicker({ files, mode });
  };

  const runTransfer = async (dest: ProviderId, destDir: string) => {
    if (!picker) return;
    setPicker(null);
    setError(null);
    let movedCount = 0;
    for (const file of picker.files) {
      try {
        setToast(`Transferring ${file.name}…`);
        const result = await transferFile(
          { getProvider: (id) => registry.getProvider(id) },
          file,
          dest,
          destDir,
          {
            kind: picker.mode,
            confirmSourceDelete:
              picker.mode === "move"
                ? (record) =>
                    window.confirm(
                      `"${record.source.name}" was verified at the destination.\n\nDelete the original from ${registry.getProvider(file.provider).label}?`,
                    )
                : undefined,
          },
        );
        movedCount += 1;
        setToast(
          result.record.renamedTo
            ? `Transferred as "${result.record.renamedTo}" (a file with the original name already existed there — nothing was overwritten).`
            : `Transferred ${file.name}.`,
        );
      } catch (err) {
        setError(`${file.name}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    if (movedCount) await refresh();
  };

  const toggleSelect = (path: string) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  };
  const selectedFiles = entries.filter((e) => selected.has(e.path));

  return (
    <div className="fileman unified">
      <div className="fileman-side">
        <div className="fileman-side-head">Quick Access</div>
        {registry.quickAccess.map((q) => (
          <button
            key={q.path}
            className={`side-item ${current === "local" && cwd === q.path ? "active" : ""}`}
            type="button"
            onClick={() => {
              setCurrent("local");
              setCwd(q.path);
              setQuery("");
            }}
          >
            📂 {q.label}
          </button>
        ))}
        <div className="fileman-side-head">Storage</div>
        {providers.map((p) => (
          <button
            key={p.id}
            className={`side-item ${current === p.id && !cwd ? "active" : ""}`}
            type="button"
            onClick={() => {
              setCurrent(p.id);
              setCwd("");
              setQuery("");
            }}
            title={p.detail}
          >
            {p.icon} {p.label}
            {p.id === "local" ? (
              <span className="side-dot ok" />
            ) : p.connected ? (
              <span className="side-dot ok" />
            ) : (
              <span className="side-dot off" />
            )}
          </button>
        ))}
        <p className="muted xsmall fileman-side-note">
          {current === "local"
            ? "Cloudex Shared lives on this device and is the folder Windows 7 sees on its shared disk."
            : providers.find((p) => p.id === current)?.connected === true
              ? providers.find((p) => p.id === current)?.detail
              : "Not connected — open Storage Manager (from Settings or the Start menu) to connect."}
        </p>
      </div>

      <div className="fileman-main">
        <div className="fileman-toolbar">
          <button
            className="btn btn-sm"
            type="button"
            onClick={() => setCwd(cwd.includes("/") ? cwd.slice(0, cwd.lastIndexOf("/")) : "")}
            disabled={!cwd || !!query}
          >
            ↑ Up
          </button>
          <button className="btn btn-sm" type="button" onClick={() => { setCwd(""); setQuery(""); }} disabled={!cwd && !query}>
            ⌂ Home
          </button>
          {query ? (
            <span className="fileman-title">Searching “{query}” on {registry.getProvider(current).label}</span>
          ) : (
            <span className="fileman-crumbs">
              <strong>{providers.find((p) => p.id === current)?.label}</strong>
              {crumbs.map((c, i) => (
                <button
                  key={i}
                  type="button"
                  className="crumb"
                  onClick={() => setCwd(crumbs.slice(0, i + 1).join("/"))}
                >
                  / {c}
                </button>
              ))}
            </span>
          )}
          <span className="spacer" />
          <input
            className="fileman-search"
            placeholder="Search this provider…"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            aria-label="Search files"
          />
          <select value={sortKey} onChange={(e) => setSortKey(e.target.value as SortKey)} aria-label="Sort by">
            <option value="name">Name</option>
            <option value="size">Size</option>
            <option value="modified">Modified</option>
          </select>
          <button className="btn btn-sm" type="button" onClick={() => setAscending((a) => !a)} title="Toggle sort direction">
            {ascending ? "↑" : "↓"}
          </button>
          <div className="segmented">
            <button type="button" className={view === "list" ? "active" : ""} onClick={() => setView("list")} title="List view">☰</button>
            <button type="button" className={view === "grid" ? "active" : ""} onClick={() => setView("grid")} title="Grid view">▦</button>
          </div>
        </div>

        <div className="fileman-toolbar second">
          <button
            className="btn btn-sm"
            type="button"
            onClick={() => fileInput.current?.click()}
            disabled={!providerConnected(current)}
          >
            ⬆ Upload
          </button>
          <input ref={fileInput} type="file" className="visually-hidden" onChange={(e) => void upload(e.target.files?.[0])} />
          <button className="btn btn-sm" type="button" onClick={() => void newFolder()} disabled={!providerConnected(current)}>
            ＋ New folder
          </button>
          <button
            className="btn btn-sm"
            type="button"
            onClick={() => void download(selectedFiles)}
            disabled={selectedFiles.length === 0}
          >
            ⬇ Download
          </button>
          <button
            className="btn btn-sm"
            type="button"
            onClick={() => startTransfer(selectedFiles, "copy")}
            disabled={selectedFiles.length === 0}
          >
            ⧉ Copy to…
          </button>
          <button
            className="btn btn-sm"
            type="button"
            onClick={() => startTransfer(selectedFiles, "move")}
            disabled={selectedFiles.length === 0}
          >
            ⇄ Move to…
          </button>
          <button
            className="btn btn-sm btn-danger"
            type="button"
            onClick={() => void remove(selectedFiles)}
            disabled={selectedFiles.length === 0}
          >
            🗑 Delete
          </button>
          <span className="spacer" />
          <span className="muted xsmall">
            {selected.size > 0 ? `${selected.size} selected · ` : ""}
            {entries.filter((e) => e.kind === "file").length} files
          </span>
        </div>

        {toast ? (
          <div className="alert alert-info xsmall" role="status">{toast}</div>
        ) : null}
        {error ? (
          <div className="alert alert-error xsmall" role="alert">{error}</div>
        ) : null}
        {loading ? <div className="alert alert-info xsmall" role="status">Loading…</div> : null}

        <div className={`fileman-list ${view === "grid" ? "grid" : ""}`} role="list">
          {entries.length === 0 && !loading ? (
            <p className="muted small fileman-empty">
              {providerConnected(current) ? "This folder is empty." : "Not connected."}
            </p>
          ) : null}
          {entries.map((entry) => {
            const icon = entry.kind === "dir" ? "📁" : entry.provider === "local" && /\.(txt|md|json|csv|log|xml|html|css|js|ts)$/i.test(entry.name) ? "📝" : "📄";
            return (
              <div
                key={entry.path}
                className={`fileman-entry ${view === "grid" ? "tile" : ""} ${selected.has(entry.path) ? "sel" : ""}`}
                role="listitem"
                onDoubleClick={() => open(entry)}
              >
                <label className="fileman-check">
                  <input
                    type="checkbox"
                    checked={selected.has(entry.path)}
                    onChange={() => toggleSelect(entry.path)}
                    aria-label={`Select ${entry.name}`}
                  />
                </label>
                <button className="fileman-open" type="button" onClick={() => open(entry)} title="Open">
                  <span aria-hidden="true" className="fileman-icon">{icon}</span>
                  <span className="fileman-name">{entry.name}</span>
                </button>
                {view === "list" ? (
                  <>
                    <span className="fileman-meta muted xsmall">{formatStorageBytes(entry.sizeBytes)}</span>
                    <span className="fileman-provider xsmall" title={registry.getProvider(entry.provider).label}>
                      {providers.find((p) => p.id === entry.provider)?.icon ?? "?"} {entry.provider === "local" ? "this device" : entry.provider === "telegram" ? "Telegram" : "Drive"}
                    </span>
                    <span className="fileman-actions">
                      <button type="button" title="Download" onClick={() => void download([entry])}>⬇</button>
                      <button type="button" title="Rename" onClick={() => void rename(entry)}>✎</button>
                      <button type="button" title="Delete" onClick={() => void remove([entry])}>🗑</button>
                    </span>
                  </>
                ) : null}
              </div>
            );
          })}
        </div>

        <footer className="fileman-foot muted xsmall">
          Cloudex Shared = this device + the Windows 7 shared disk. Telegram / Google Drive files stay
          with their provider until you copy them into Cloudex Shared.
        </footer>
      </div>

      {picker ? (
        <TransferPicker
          files={picker.files}
          mode={picker.mode}
          providers={providers.filter((p) => p.connected)}
          registry={registry}
          onCancel={() => setPicker(null)}
          onConfirm={(dest, dir) => void runTransfer(dest, dir)}
        />
      ) : null}
    </div>
  );
}

/** Destination picker for cross-provider copy/move. */
function TransferPicker({
  files,
  mode,
  providers,
  registry,
  onCancel,
  onConfirm,
}: {
  files: FileMeta[];
  mode: "copy" | "move";
  providers: ProviderUi[];
  registry: ReturnType<typeof createRegistry>;
  onCancel: () => void;
  onConfirm: (dest: ProviderId, destDir: string) => void;
}): JSX.Element {
  const [dest, setDest] = useState<ProviderId>(files[0].provider === "local" ? "telegram" : "local");
  const [dir, setDir] = useState("");
  const [folders, setFolders] = useState<string[]>([]);

  useEffect(() => {
    let alive = true;
    void (async () => {
      try {
        const listing = await registry.getProvider(dest).listFiles("");
        if (alive) setFolders(["", ...listing.filter((f) => f.kind === "dir").map((f) => f.path)]);
      } catch {
        if (alive) setFolders([""]);
      }
    })();
    return () => {
      alive = false;
    };
  }, [dest, registry]);

  return (
    <div className="modal-backdrop" role="dialog" aria-modal="true" aria-label={`${mode} files`}>
      <div className="modal panel">
        <h3>
          {mode === "copy" ? "Copy" : "Move"} {files.length} file{files.length > 1 ? "s" : ""} to…
        </h3>
        <p className="muted small">
          {mode === "move"
            ? "The original is deleted only after the copy at the destination is verified — and you confirm it."
            : "The original file is not touched."}
        </p>
        <label className="settings-row">
          Destination provider
          <select value={dest} onChange={(e) => setDest(e.target.value as ProviderId)}>
            {providers.map((p) => (
              <option key={p.id} value={p.id}>
                {p.icon} {p.label}
              </option>
            ))}
          </select>
        </label>
        <label className="settings-row">
          Folder
          <select value={dir} onChange={(e) => setDir(e.target.value)}>
            {folders.map((f) => (
              <option key={f} value={f}>
                {f === "" ? "(root)" : f}
              </option>
            ))}
          </select>
        </label>
        <div className="form-actions">
          <button className="btn" type="button" onClick={onCancel}>Cancel</button>
          <button className="btn btn-primary" type="button" onClick={() => onConfirm(dest, dir)}>
            Start {mode}
          </button>
        </div>
      </div>
    </div>
  );
}
