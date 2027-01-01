/**
 * Cloudex Notes — plain-text notes with autosave.
 *
 * Reads and writes real files in Cloudex Shared storage through the system
 * open/save dialogs, with a shared document session (autosave, Save As,
 * dirty tracking) and word count.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import type { AppProps } from "../shellApi";
import { useDocSession } from "../docSession";
import { notify } from "../notifications";

export function NotepadApp({ uid, openPath }: AppProps): JSX.Element {
  const [text, setText] = useState("");
  const [status, setStatus] = useState("Ready");
  const [ext, setExt] = useState("txt");
  const areaRef = useRef<HTMLTextAreaElement | null>(null);

  const serialize = useCallback(async (): Promise<string> => text, [text]);
  const doc = useDocSession({ uid, exts: ["txt", "md"], appName: "Cloudex Notes", getData: serialize, defaultExt: () => ext });

  const loadFrom = useCallback(
    async (path: string) => {
      try {
        const bytes = await doc.openPath(path);
        if (bytes === null) return;
        setText(new TextDecoder().decode(bytes));
        setExt(path.endsWith(".md") ? "md" : "txt");
        setStatus(`Opened ${path.split("/").pop()}`);
      } catch (err) {
        notify("Cloudex Notes", `Could not open ${path}: ${err instanceof Error ? err.message : String(err)}`);
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [uid],
  );

  useEffect(() => {
    if (openPath) void loadFrom(openPath);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [openPath]);

  const words = text.split(/\s+/).filter(Boolean).length;

  return (
    <div className="notepad">
      <div className="writer-toolbar" role="toolbar" aria-label="Notes commands">
        <button className="btn btn-sm" type="button" onClick={async () => {
          const bytes = await doc.pickOpen();
          if (bytes) {
            setText(new TextDecoder().decode(bytes));
            setExt(doc.path?.endsWith(".md") ? "md" : "txt");
            setStatus(`Opened ${doc.path?.split("/").pop() ?? ""}`);
          }
        }}>Open</button>
        <button className="btn btn-sm" type="button" onClick={() => void doc.save()} disabled={doc.saving}>{doc.saving ? "Saving…" : "Save"}</button>
        <button className="btn btn-sm" type="button" onClick={() => void doc.saveAs()}>Save as</button>
        <select value={ext} onChange={(e) => setExt(e.target.value)} aria-label="Save format">
          <option value="txt">Plain text (.txt)</option>
          <option value="md">Markdown (.md)</option>
        </select>
      </div>
      <textarea
        ref={areaRef}
        className="notepad-area"
        value={text}
        spellCheck
        aria-label="Notes text"
        onChange={(e) => { setText(e.target.value); doc.modify(); }}
        placeholder="Write a note — files save into Cloudex Shared storage."
      />
      <footer className="writer-status">
        <span className="muted small">{doc.path ?? "Unsaved note"}</span>
        <span className="muted small">{doc.dirty ? "Modified — autosaving" : doc.lastSavedAt ? "Saved" : ""}</span>
        <span className="spacer" />
        <span className="muted small">{words} words · {text.length} chars</span>
        <span className="muted small">{status}</span>
      </footer>
    </div>
  );
}
