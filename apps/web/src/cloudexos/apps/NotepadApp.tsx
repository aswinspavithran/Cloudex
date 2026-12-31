/**
 * NotepadApp — plain-text editor for files in Cloudex Shared.
 *
 * Opens a file path handed over by the File Manager (or restored from the
 * session), edits in memory, and saves back into the per-account shared
 * store — which is the same file Windows 7 sees on its shared disk after
 * the next launch.
 */
import { useCallback, useEffect, useState } from "react";
import { joinPath, readSharedTextFile, validSharedName, writeSharedFile } from "../../shared/storage/sharedStore";

export function NotepadApp({
  uid,
  path,
  onPathChange,
}: {
  uid: string;
  path: string | null;
  onPathChange: (path: string | null) => void;
}): JSX.Element {
  const [text, setText] = useState("");
  const [loadedPath, setLoadedPath] = useState<string | null>(null);
  const [dirty, setDirty] = useState(false);
  const [status, setStatus] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [newName, setNewName] = useState("notes.txt");

  // Load the requested file (once per path change). A path equal to the one
  // already loaded (e.g. the prop catching up after our own save) is skipped,
  // so the save status message survives.
  useEffect(() => {
    if (!path || path === loadedPath) return;
    let alive = true;
    setError(null);
    readSharedTextFile(uid, path)
      .then((content) => {
        if (!alive) return;
        setText(content);
        setLoadedPath(path);
        setDirty(false);
        setStatus(null);
      })
      .catch((err) => {
        if (!alive) return;
        setError(err instanceof Error ? err.message : String(err));
        setText("");
        setLoadedPath(path);
      });
    return () => {
      alive = false;
    };
  }, [uid, path, loadedPath]);

  const save = useCallback(
    async (asPath?: string) => {
      const target = asPath ?? loadedPath;
      if (!target) return;
      try {
        await writeSharedFile(uid, target, new TextEncoder().encode(text));
        setDirty(false);
        setLoadedPath(target);
        onPathChange(target);
        setStatus(`Saved ${target.split("/").pop()} — visible in Windows 7 after your next launch.`);
        setError(null);
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      }
    },
    [uid, loadedPath, text, onPathChange],
  );

  const createNew = async () => {
    const name = newName.trim();
    if (!validSharedName(name)) {
      setError("Pick a file name with no / \\ : * ? \" < > | characters.");
      return;
    }
    const target = joinPath("Documents", name);
    try {
      await writeSharedFile(uid, target, new TextEncoder().encode(text));
      setDirty(false);
      setLoadedPath(target);
      onPathChange(target);
      setStatus(`Saved as ${target}`);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <div className="notepad">
      <div className="notepad-toolbar">
        {loadedPath ? (
          <span className="notepad-file mono xsmall" title={loadedPath}>
            {loadedPath} {dirty ? "•" : ""}
          </span>
        ) : (
          <span className="notepad-file muted xsmall">Untitled</span>
        )}
        <span className="spacer" />
        <label className="notepad-new xsmall">
          <input
            value={newName}
            onChange={(e) => setNewName(e.target.value)}
            aria-label="New file name"
          />
        </label>
        <button className="btn btn-sm" type="button" onClick={() => void createNew()}>
          Save as
        </button>
        <button className="btn btn-sm btn-primary" type="button" onClick={() => void save()} disabled={!loadedPath}>
          Save
        </button>
      </div>
      {error ? (
        <div className="alert alert-error xsmall" role="alert">{error}</div>
      ) : null}
      {status ? (
        <div className="alert alert-info xsmall" role="status">{status}</div>
      ) : null}
      <textarea
        className="notepad-area"
        value={text}
        onChange={(e) => {
          setText(e.target.value);
          setDirty(true);
        }}
        spellCheck={false}
        placeholder={
          loadedPath ? "" : "Type notes, then use “Save as” to keep them in Cloudex Shared…"
        }
      />
      <footer className="notepad-foot muted xsmall">
        Files are saved to Cloudex Shared — the same folder you see inside Windows 7.
      </footer>
    </div>
  );
}
