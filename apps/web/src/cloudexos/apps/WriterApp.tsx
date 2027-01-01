/**
 * Cloudex Writer — the word processor.
 *
 * A contentEditable document surface with a real formatting model (runs with
 * inline styles, headings, lists, tables, images), find & replace, spell
 * checking (the browser's native engine), print with headers/footers, and
 * full Cloudex Shared storage integration (open / save / save as / autosave)
 * through the system dialogs. Every format is converted by office/docFormats.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { AppProps } from "../shellApi";
import { useDocSession } from "../docSession";
import {
  exportWriterDocument,
  importWriterDocument,
} from "../office/docFormats";
import { openFileDialog } from "../fileDialogs";
import { readSharedFile } from "../../shared/storage/sharedStore";
import { extensionOf } from "../fileFormats";

const FONTS = ["Calibri", "Arial", "Georgia", "Times New Roman", "Courier New", "Verdana", "Comic Sans MS"];
const SIZES = [10, 11, 12, 14, 16, 18, 20, 24, 28, 32, 48];
const HEADINGS = ["Body text", "Heading 1", "Heading 2", "Heading 3", "Heading 4"];

export function WriterApp({ uid, openPath }: AppProps): JSX.Element {
  const editorRef = useRef<HTMLDivElement | null>(null);
  const [headerText, setHeaderText] = useState("");
  const [footerText, setFooterText] = useState("");
  const [findOpen, setFindOpen] = useState(false);
  const [findQuery, setFindQuery] = useState("");
  const [replaceWith, setReplaceWith] = useState("");
  const [findCount, setFindCount] = useState(0);
  const [insertTable, setInsertTable] = useState<{ rows: string; cols: string } | null>(null);
  const [status, setStatus] = useState("Ready");
  const [currentExt, setCurrentExt] = useState("docx");
  const [loading, setLoading] = useState(false);

  const serialize = useCallback(async (): Promise<Uint8Array | string> => {
    const html = editorRef.current?.innerHTML ?? "";
    return exportWriterDocument(html, currentExt);
  }, [currentExt]);

  const doc = useDocSession({ uid, exts: ["docx", "odt", "rtf", "txt", "md", "html"], appName: "Cloudex Writer", getData: serialize, defaultExt: () => currentExt });

  // ---- Load a document from the shared store --------------------------------
  const loadFrom = useCallback(
    async (path: string) => {
      setLoading(true);
      try {
        const bytes = await doc.openPath(path);
        if (!bytes) return;
        const ext = extensionOf(path);
        setCurrentExt(FORMAT_FOR_EXT[ext] ?? "txt");
        const html = await importWriterDocument(bytes, ext);
        if (editorRef.current) editorRef.current.innerHTML = html || "<p><br></p>";
        setStatus(`Opened ${path.split("/").pop()}`);
      } catch (err) {
        setStatus(`Import failed: ${err instanceof Error ? err.message : String(err)}`);
      } finally {
        setLoading(false);
      }
    },
    [doc],
  );

  useEffect(() => {
    if (openPath) void loadFrom(openPath);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [openPath]);

  // ---- Open / New ------------------------------------------------------------
  const onOpen = useCallback(async () => {
    const path = await openFileDialog({ uid, mode: "open", title: "Cloudex Writer — Open", exts: ["docx", "odt", "rtf", "txt", "md", "html"] });
    if (path) await loadFrom(path);
  }, [uid, loadFrom]);

  const onNew = useCallback(() => {
    doc.reset();
    setCurrentExt("docx");
    if (editorRef.current) editorRef.current.innerHTML = "<p><br></p>";
    setStatus("New document");
  }, [doc]);

  const onInput = useCallback(() => {
    doc.modify();
    setStatus("Editing…");
  }, [doc]);

  // ---- Formatting commands ---------------------------------------------------
  const exec = useCallback((cmd: string, value?: string) => {
    editorRef.current?.focus();
    document.execCommand("styleWithCSS", false, "true");
    document.execCommand(cmd, false, value);
    doc.modify();
  }, [doc]);

  /** Wrap the selection in a span with the given inline style. */
  const wrapStyle = useCallback(
    (prop: string, value: string) => {
      const sel = window.getSelection();
      if (!sel || sel.isCollapsed || !sel.rangeCount) return;
      const range = sel.getRangeAt(0);
      const span = document.createElement("span");
      span.style.setProperty(prop, value);
      try {
        span.appendChild(range.extractContents());
        range.insertNode(span);
        sel.removeAllRanges();
        const after = document.createRange();
        after.selectNodeContents(span);
        sel.addRange(after);
      } catch {
        // Selection crosses a non-wrappable boundary — fall back to CSS command.
        setStatus("Cannot apply that style across this selection.");
        return;
      }
      doc.modify();
    },
    [doc],
  );

  const blockTag = useCallback(
    (tag: string) => {
      editorRef.current?.focus();
      document.execCommand("formatBlock", false, tag);
      doc.modify();
    },
    [doc],
  );

  const insertImage = useCallback(async () => {
    const path = await openFileDialog({ uid, mode: "open", title: "Insert image", exts: ["png", "jpg", "jpeg", "webp", "gif", "bmp"] });
    if (!path) return;
    try {
      const bytes = await readSharedFile(uid, path);
      const blob = new Blob([bytes as BlobPart], { type: "image/png" });
      const url = URL.createObjectURL(blob);
      editorRef.current?.focus();
      document.execCommand("insertHTML", false, `<img src="${url}" alt="${path.split("/").pop() ?? ""}" style="max-width:100%">`);
      doc.modify();
    } catch (err) {
      setStatus(`Image import failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }, [uid, doc]);

  const doInsertTable = useCallback(() => {
    const rows = Math.min(20, Math.max(1, parseInt(insertTable?.rows ?? "3", 10) || 3));
    const cols = Math.min(10, Math.max(1, parseInt(insertTable?.cols ?? "3", 10) || 3));
    const html =
      `<table class="writer-table"><tbody>` +
      Array.from({ length: rows }, () => `<tr>${`<td><br></td>`.repeat(cols)}</tr>`).join("") +
      `</tbody></table><p><br></p>`;
    editorRef.current?.focus();
    document.execCommand("insertHTML", false, html);
    setInsertTable(null);
    doc.modify();
  }, [insertTable, doc]);

  // ---- Find & replace --------------------------------------------------------
  const runFind = useCallback(() => {
    const root = editorRef.current;
    if (!root) return;
    root.querySelectorAll("mark.writer-find").forEach((m) => {
      const parent = m.parentNode;
      if (parent) parent.replaceChild(document.createTextNode(m.textContent ?? ""), m);
      parent?.normalize();
    });
    setFindCount(0);
    if (!findQuery) return;
    let count = 0;
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    const nodes: Text[] = [];
    while (walker.nextNode()) nodes.push(walker.currentNode as Text);
    for (const node of nodes) {
      const text = node.textContent ?? "";
      const idx = text.toLowerCase().indexOf(findQuery.toLowerCase());
      if (idx < 0) continue;
      const after = node.splitText(idx);
      after.splitText(findQuery.length);
      const mark = document.createElement("mark");
      mark.className = "writer-find";
      mark.textContent = after.textContent;
      after.parentNode?.replaceChild(mark, after);
      count++;
    }
    setFindCount(count);
    setStatus(count ? `${count} match(es)` : "No matches");
  }, [findQuery]);

  const runReplaceAll = useCallback(() => {
    const root = editorRef.current;
    if (!root || !findQuery) return;
    runFind();
    const marks = root.querySelectorAll("mark.writer-find");
    marks.forEach((m) => {
      const parent = m.parentNode;
      if (parent) parent.replaceChild(document.createTextNode(replaceWith), m);
      parent?.normalize();
    });
    if (marks.length) doc.modify();
    setStatus(`Replaced ${marks.length} match(es)`);
  }, [findQuery, replaceWith, runFind, doc]);

  // ---- Print -----------------------------------------------------------------
  const printRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    const onBeforePrint = (): void => {
      if (printRef.current && editorRef.current) {
        printRef.current.innerHTML = editorRef.current.innerHTML;
      }
    };
    window.addEventListener("beforeprint", onBeforePrint);
    return () => window.removeEventListener("beforeprint", onBeforePrint);
  }, []);

  const words = useMemo(() => (editorRef.current?.innerText ?? "").split(/\s+/).filter(Boolean).length, [status]);

  const extOptions: Array<[string, string]> = [
    ["docx", "Word document (.docx)"],
    ["odt", "OpenDocument text (.odt)"],
    ["rtf", "Rich text (.rtf)"],
    ["txt", "Plain text (.txt)"],
    ["md", "Markdown (.md)"],
    ["html", "Web page (.html)"],
  ];

  return (
    <div className="writer">
      <div className="writer-toolbar" role="toolbar" aria-label="Writer formatting">
        <div className="writer-toolbar-group">
          <button className="btn btn-sm" type="button" onClick={onNew} title="New document">New</button>
          <button className="btn btn-sm" type="button" onClick={onOpen} title="Open (Ctrl+O)">Open</button>
          <button className="btn btn-sm" type="button" onClick={() => void doc.save()} disabled={doc.saving} title="Save (Ctrl+S)">
            {doc.saving ? "Saving…" : "Save"}
          </button>
          <button className="btn btn-sm" type="button" onClick={() => void doc.saveAs()} title="Save as">Save as</button>
        </div>

        <div className="writer-toolbar-group">
          <select
            aria-label="Block style"
            defaultValue="p"
            onChange={(e) => blockTag(e.target.value === "p" ? "p" : e.target.value)}
            title="Paragraph style"
          >
            {HEADINGS.map((h, i) => (
              <option key={h} value={i === 0 ? "p" : `h${i}`}>{h}</option>
            ))}
          </select>
          <select
            aria-label="Font"
            defaultValue="Calibri"
            onChange={(e) => wrapStyle("font-family", `"${e.target.value}"`)}
            title="Font"
          >
            {FONTS.map((f) => <option key={f}>{f}</option>)}
          </select>
          <select
            aria-label="Font size (pt)"
            defaultValue="12"
            onChange={(e) => wrapStyle("font-size", `${e.target.value}pt`)}
            title="Font size"
          >
            {SIZES.map((s) => <option key={s} value={s}>{s} pt</option>)}
          </select>
        </div>

        <div className="writer-toolbar-group">
          <button className="btn btn-sm" type="button" onClick={() => exec("bold")} title="Bold (Ctrl+B)"><b>B</b></button>
          <button className="btn btn-sm" type="button" onClick={() => exec("italic")} title="Italic (Ctrl+I)"><i>I</i></button>
          <button className="btn btn-sm" type="button" onClick={() => exec("underline")} title="Underline (Ctrl+U)"><u>U</u></button>
          <button className="btn btn-sm" type="button" onClick={() => exec("strikeThrough")} title="Strikethrough"><s>S</s></button>
          <input type="color" aria-label="Text colour" title="Text colour" onChange={(e) => wrapStyle("color", e.target.value)} />
          <input type="color" aria-label="Highlight colour" title="Highlight" onChange={(e) => wrapStyle("background-color", e.target.value)} />
        </div>

        <div className="writer-toolbar-group">
          <button className="btn btn-sm" type="button" onClick={() => exec("justifyLeft")} title="Align left">⯇</button>
          <button className="btn btn-sm" type="button" onClick={() => exec("justifyCenter")} title="Align centre">≡</button>
          <button className="btn btn-sm" type="button" onClick={() => exec("justifyRight")} title="Align right">⯈</button>
          <button className="btn btn-sm" type="button" onClick={() => exec("justifyFull")} title="Justify">☰</button>
        </div>

        <div className="writer-toolbar-group">
          <button className="btn btn-sm" type="button" onClick={() => exec("insertUnorderedList")} title="Bullet list">• List</button>
          <button className="btn btn-sm" type="button" onClick={() => exec("insertOrderedList")} title="Numbered list">1. List</button>
          <button className="btn btn-sm" type="button" onClick={() => exec("outdent")} title="Decrease indent">⇤</button>
          <button className="btn btn-sm" type="button" onClick={() => exec("indent")} title="Increase indent">⇥</button>
          <button className="btn btn-sm" type="button" onClick={() => setInsertTable({ rows: "3", cols: "3" })} title="Insert table">⊞ Table</button>
          <button className="btn btn-sm" type="button" onClick={() => void insertImage()} title="Insert image from your files">🖼 Image</button>
          <button className="btn btn-sm" type="button" onClick={() => exec("horizontalRule")} title="Horizontal rule">―</button>
          <button className="btn btn-sm" type="button" onClick={() => exec("undo")} title="Undo (Ctrl+Z)">↩</button>
          <button className="btn btn-sm" type="button" onClick={() => exec("redo")} title="Redo (Ctrl+Y)">↪</button>
        </div>

        <div className="writer-toolbar-group">
          <button className="btn btn-sm" type="button" onClick={() => setFindOpen((o) => !o)} title="Find & replace (Ctrl+F)">🔍 Find</button>
          <button className="btn btn-sm" type="button" onClick={() => window.print()} title="Print (Ctrl+P)">🖨 Print</button>
        </div>
      </div>

      {findOpen ? (
        <form
          className="writer-findbar"
          onSubmit={(e) => {
            e.preventDefault();
            runFind();
          }}
        >
          <input placeholder="Find" value={findQuery} onChange={(e) => setFindQuery(e.target.value)} aria-label="Find" />
          <input placeholder="Replace with" value={replaceWith} onChange={(e) => setReplaceWith(e.target.value)} aria-label="Replace with" />
          <button className="btn btn-sm" type="submit">Find</button>
          <button className="btn btn-sm" type="button" onClick={runReplaceAll}>Replace all</button>
          <span className="muted small">{findCount ? `${findCount} match(es)` : ""}</span>
        </form>
      ) : null}

      {insertTable ? (
        <form
          className="writer-findbar"
          onSubmit={(e) => {
            e.preventDefault();
            doInsertTable();
          }}
        >
          <span className="small">Insert table</span>
          <input type="number" min={1} max={20} value={insertTable.rows} onChange={(e) => setInsertTable({ ...insertTable, rows: e.target.value })} aria-label="Rows" />
          ×
          <input type="number" min={1} max={10} value={insertTable.cols} onChange={(e) => setInsertTable({ ...insertTable, cols: e.target.value })} aria-label="Columns" />
          <button className="btn btn-sm btn-primary" type="submit">Insert</button>
          <button className="btn btn-sm" type="button" onClick={() => setInsertTable(null)}>Cancel</button>
        </form>
      ) : null}

      <div className="writer-meta">
        <label className="small">
          Header <input value={headerText} onChange={(e) => setHeaderText(e.target.value)} placeholder="Appears at the top of every printed page" aria-label="Header text" />
        </label>
        <label className="small">
          Footer <input value={footerText} onChange={(e) => setFooterText(e.target.value)} placeholder="Appears at the bottom of every printed page" aria-label="Footer text" />
        </label>
        <label className="small">
          Format
          <select value={currentExt} onChange={(e) => setCurrentExt(e.target.value)} aria-label="Save format">
            {extOptions.map(([v, label]) => <option key={v} value={v}>{label}</option>)}
          </select>
        </label>
      </div>

      <div className="writer-scroll">
        {loading ? <div className="app-loading">Opening…</div> : null}
        <div
          ref={editorRef}
          className="writer-page"
          contentEditable
          suppressContentEditableWarning
          spellCheck
          role="textbox"
          aria-multiline="true"
          aria-label="Document body"
          onInput={onInput}
          onKeyUp={() => setStatus("Editing…")}
          dangerouslySetInnerHTML={{ __html: "<p><br></p>" }}
        />
      </div>

      <footer className="writer-status">
        <span className="muted small">{doc.path ?? "Unsaved document"}</span>
        <span className="muted small">{doc.dirty ? "Modified — autosaving" : doc.lastSavedAt ? "Saved" : ""}</span>
        <span className="spacer" />
        <span className="muted small">{words} words</span>
        <span className="muted small">{status}</span>
      </footer>

      {/* Print surface: only this block prints (see print CSS). */}
      <div className="writer-print" ref={printRef} aria-hidden="true">
        {headerText ? <div className="writer-print-header">{headerText}</div> : null}
        {footerText ? <div className="writer-print-footer">{footerText}</div> : null}
      </div>
    </div>
  );
}

/** Which save format a given opened file keeps. */
const FORMAT_FOR_EXT: Record<string, string> = {
  docx: "docx", odt: "odt", rtf: "rtf", txt: "txt", md: "md", html: "html",
};
