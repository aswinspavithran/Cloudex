/**
 * Cloudex utility applications — Calculator, Terminal, Archive Manager,
 * Code Editor, Task Manager, Calendar, Clock & Alarms, Weather.
 *
 * Real implementations: the calculator evaluates expressions with a proper
 * parser, the terminal runs commands over the actual Cloudex Shared store,
 * the archive manager creates and extracts real ZIPs, the code editor is
 * CodeMirror 6, the task manager shows real browser metrics, the calendar
 * persists events per account, alarms ring while the desktop is open, and
 * weather comes live from Open-Meteo (free, keyless).
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { AppProps } from "../shellApi";
import { launchApp } from "../shellApi";
import { openFileDialog } from "../fileDialogs";
import {
  createSharedFolder,
  deleteSharedEntry,
  listSharedDir,
  readSharedTextFile,
  writeSharedFile,
} from "../../shared/storage/sharedStore";
import { notify } from "../notifications";
import { extensionOf } from "../fileFormats";

// ===========================================================================
// Calculator
// ===========================================================================

/** Safe expression evaluator: numbers, + - * / % ^ ( ), decimals. */
function evaluateExpression(input: string): number {
  const src = input.replace(/[×]/g, "*").replace(/[÷]/g, "/").replace(/,/g, "");
  let i = 0;
  const peek = (): string => src[i] ?? "";
  const eat = (): string => src[i++] ?? "";
  const parseExpr = (): number => {
    let left = parseTerm();
    while (peek() === "+" || peek() === "-") {
      const op = eat();
      const right = parseTerm();
      left = op === "+" ? left + right : left - right;
    }
    return left;
  };
  const parseTerm = (): number => {
    let left = parsePow();
    while (peek() === "*" || peek() === "/" || peek() === "%") {
      const op = eat();
      const right = parsePow();
      if (op === "*") left *= right;
      else if (op === "/") {
        if (right === 0) throw new Error("Division by zero");
        left /= right;
      } else left %= right;
    }
    return left;
  };
  const parsePow = (): number => {
    const base = parseUnary();
    if (peek() === "^") {
      eat();
      return Math.pow(base, parsePow());
    }
    return base;
  };
  const parseUnary = (): number => {
    if (peek() === "-") {
      eat();
      return -parseUnary();
    }
    if (peek() === "+") {
      eat();
      return parseUnary();
    }
    return parseAtom();
  };
  const parseAtom = (): number => {
    if (peek() === "(") {
      eat();
      const v = parseExpr();
      if (eat() !== ")") throw new Error("Missing )");
      return v;
    }
    const m = /^(\d+(\.\d+)?|\.\d+)/.exec(src.slice(i));
    if (!m) throw new Error("Unexpected input");
    i += m[0].length;
    return parseFloat(m[0]);
  };
  const result = parseExpr();
  if (i < src.length) throw new Error("Unexpected input");
  return result;
}

export function CalculatorApp(): JSX.Element {
  const [display, setDisplay] = useState("0");
  const [history, setHistory] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);

  const press = (key: string): void => {
    setError(null);
    if (key === "C") { setDisplay("0"); return; }
    if (key === "⌫") { setDisplay((d) => (d.length > 1 ? d.slice(0, -1) : "0")); return; }
    if (key === "=") {
      try {
        const value = evaluateExpression(display);
        setHistory((h) => [`${display} = ${value}`, ...h].slice(0, 20));
        setDisplay(String(value));
      } catch (err) {
        setError(err instanceof Error ? err.message : "Error");
      }
      return;
    }
    if (key === "±") { setDisplay((d) => (d.startsWith("-") ? d.slice(1) : `-${d}`)); return; }
    if (key === "√") {
      try {
        setDisplay(String(Math.sqrt(evaluateExpression(display))));
      } catch { setError("Error"); }
      return;
    }
    setDisplay((d) => (d === "0" && /[0-9.]/.test(key) ? key : d + key));
  };

  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (/^[0-9+\-*/().^%]$/.test(e.key)) press(e.key);
      else if (e.key === "Enter") press("=");
      else if (e.key === "Backspace") press("⌫");
      else if (e.key === "Escape") press("C");
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [display]);

  const KEYS = ["C", "⌫", "√", "÷", "7", "8", "9", "×", "4", "5", "6", "-", "1", "2", "3", "+", "±", "0", ".", "^", "%", "="];

  return (
    <div className="calc">
      <div className="calc-display" role="status" aria-live="polite">
        <span className="calc-expr">{error ?? display}</span>
      </div>
      <div className="calc-keys">
        {KEYS.map((k) => (
          <button key={k} type="button" className={`calc-key ${k === "=" ? "equals" : ""}`} onClick={() => press(k)} aria-label={k}>{k}</button>
        ))}
      </div>
      {history.length ? (
        <ul className="calc-history">
          {history.map((h, i) => <li key={i} className="muted small">{h}</li>)}
        </ul>
      ) : null}
    </div>
  );
}

// ===========================================================================
// Terminal — a real shell over Cloudex Shared
// ===========================================================================

interface TerminalLine { kind: "in" | "out" | "err"; text: string }

export function TerminalApp({ uid }: AppProps): JSX.Element {
  const [lines, setLines] = useState<TerminalLine[]>([
    { kind: "out", text: "Cloudex Terminal — real commands over Cloudex Shared storage." },
    { kind: "out", text: "Type `help` for the command list." },
  ]);
  const [cwd, setCwd] = useState("");
  const [input, setInput] = useState("");
  const scrollerRef = useRef<HTMLDivElement | null>(null);
  const historyRef = useRef<string[]>([]);
  const histPos = useRef(0);

  useEffect(() => {
    scrollerRef.current?.scrollTo({ top: scrollerRef.current.scrollHeight });
  }, [lines]);

  const out = (text: string, kind: "out" | "err" = "out"): void =>
    setLines((l) => [...l, { kind, text }]);

  const run = useCallback(
    async (raw: string): Promise<void> => {
      const [cmd, ...args] = raw.trim().split(/\s+/);
      const rest = args.join(" ");
      switch (cmd) {
        case "help":
          out("Commands: ls, cd, pwd, cat, echo, write, mkdir, rm, mv, tree, df, whoami, date, open, clear, help");
          out("  cat FILE        print a text file");
          out("  write FILE TEXT write TEXT into FILE");
          out("  open [app]      launch an app (files, writer, sheets, paint, …)");
          break;
        case "pwd":
          out(`/Cloudex Shared/${cwd}`.replace(/\/$/, ""));
          break;
        case "ls": {
          const target = rest
            ? rest.startsWith("/")
              ? rest.slice(1)
              : `${cwd}/${rest}`.replace(/^\/+/, "")
            : cwd;
          const entries = await listSharedDir(uid, target).catch(() => null);
          if (entries === null) { out(`ls: ${rest}: no such folder`, "err"); break; }
          if (!entries.length) { out("(empty)"); break; }
          for (const e of entries) out(`${e.kind === "dir" ? "d" : "-"}  ${e.name}${e.kind === "dir" ? "/" : `  (${e.sizeBytes} B)`}`);
          break;
        }
        case "cd": {
          if (!rest || rest === "/") { setCwd(""); break; }
          if (rest === "..") { setCwd(cwd.split("/").slice(0, -1).join("/")); break; }
          const target = rest.startsWith("/") ? rest.slice(1) : `${cwd}/${rest}`.replace(/^\/+/, "");
          const entries = await listSharedDir(uid, target).catch(() => null);
          if (entries === null) { out(`cd: ${rest}: no such folder`, "err"); break; }
          setCwd(target);
          break;
        }
        case "cat": {
          if (!rest) { out("cat: file name required", "err"); break; }
          const path = rest.startsWith("/") ? rest.slice(1) : `${cwd}/${rest}`.replace(/^\/+/, "");
          const text = await readSharedTextFile(uid, path).catch(() => null);
          if (text === null) out(`cat: ${rest}: no such file`, "err");
          else out(text.split("\n").slice(0, 200).join("\n"));
          break;
        }
        case "echo": {
          const redirect = /^([^>]*?)\s*>\s*(\S+)$/.exec(rest);
          if (redirect) {
            const path = redirect[2].startsWith("/") ? redirect[2].slice(1) : `${cwd}/${redirect[2]}`.replace(/^\/+/, "");
            await writeSharedFile(uid, path, new TextEncoder().encode(redirect[1].trim()));
            out(`wrote ${redirect[1].trim().length} bytes to ${redirect[2]}`);
          } else out(rest);
          break;
        }
        case "write": {
          const m = /^(\S+)\s+([\s\S]+)$/.exec(rest);
          if (!m) { out("write: usage: write FILE TEXT", "err"); break; }
          // Shell-style: one pair of surrounding quotes is removed.
          const quoted = /^"([\s\S]*)"$/.exec(m[2]);
          const path = m[1].startsWith("/") ? m[1].slice(1) : `${cwd}/${m[1]}`.replace(/^\/+/, "");
          const text = quoted ? quoted[1] : m[2];
          await writeSharedFile(uid, path, new TextEncoder().encode(text));
          out(`wrote ${text.length} bytes to ${m[1]}`);
          break;
        }
        case "mkdir": {
          if (!rest) { out("mkdir: folder name required", "err"); break; }
          try {
            await createSharedFolder(uid, rest.startsWith("/") ? rest.slice(1) : `${cwd}/${rest}`.replace(/^\/+/, ""));
            out(`created ${rest}/`);
          } catch (err) {
            out(`mkdir: ${err instanceof Error ? err.message : String(err)}`, "err");
          }
          break;
        }
        case "rm": {
          if (!rest) { out("rm: path required", "err"); break; }
          try {
            const removed = await deleteSharedEntry(uid, rest.startsWith("/") ? rest.slice(1) : `${cwd}/${rest}`.replace(/^\/+/, ""));
            out(`removed ${removed} entr${removed === 1 ? "y" : "ies"}`);
          } catch (err) {
            out(`rm: ${err instanceof Error ? err.message : String(err)}`, "err");
          }
          break;
        }
        case "mv": {
          const m = /^(\S+)\s+(\S+)$/.exec(rest);
          if (!m) { out("mv: usage: mv OLD NEW", "err"); break; }
          const { renameSharedEntry } = await import("../../shared/storage/sharedStore");
          const oldPath = m[1].startsWith("/") ? m[1].slice(1) : `${cwd}/${m[1]}`.replace(/^\/+/, "");
          const target = m[2].startsWith("/") ? m[2].slice(1) : `${cwd}/${m[2]}`.replace(/^\/+/, "");
          try {
            await renameSharedEntry(uid, oldPath, target);
            out(`moved to ${target}`);
          } catch (err) {
            out(`mv: ${err instanceof Error ? err.message : String(err)}`, "err");
          }
          break;
        }
        case "tree": {
          const { walkSharedTree } = await import("../../shared/storage/sharedStore");
          let count = 0;
          await walkSharedTree(uid, cwd, (relPath, entry) => {
            if (count >= 200) return;
            count++;
            out(`${"  ".repeat(relPath.split("/").length - 1)}${entry.name}${entry.kind === "dir" ? "/" : ""}`);
          });
          break;
        }
        case "df": {
          const { storageEstimate } = await import("../../windows7/storage/diskStore");
          const est = await storageEstimate();
          if (est) out(`Cloudex Shared storage: ${(est.usage / 1048576).toFixed(1)} MB used of ${(est.quota / 1048576).toFixed(0)} MB quota`);
          else out("storage estimate unavailable in this browser");
          break;
        }
        case "whoami":
          out(uid || "local");
          break;
        case "date":
          out(new Date().toString());
          break;
        case "open": {
          const { APPS } = await import("../appRegistry");
          const app = APPS.find((a) => a.id === rest?.toLowerCase() || a.name.toLowerCase() === rest?.toLowerCase());
          if (!app) { out(`open: unknown app "${rest ?? ""}" — try: ${APPS.map((a) => a.id).join(", ")}`, "err"); break; }
          launchApp(app.id);
          out(`launched ${app.name}`);
          break;
        }
        case "clear":
          setLines([]);
          return;
        case "":
          break;
        default:
          out(`${cmd}: command not found`, "err");
      }
    },
    [uid, cwd],
  );

  return (
    <div className="terminal" ref={scrollerRef}>
      {lines.map((line, i) => (
        <pre key={i} className={`terminal-line ${line.kind}`}>{line.text}</pre>
      ))}
      <form
        className="terminal-inputrow"
        onSubmit={(e) => {
          e.preventDefault();
          if (!input.trim()) return;
          setLines((l) => [...l, { kind: "in", text: `cloudex:${cwd || "~"}$ ${input}` }]);
          historyRef.current.unshift(input);
          histPos.current = 0;
          const cmd = input;
          setInput("");
          void run(cmd);
        }}
      >
        <label className="terminal-prompt" htmlFor="terminal-input">cloudex:{cwd || "~"}$</label>
        <input
          id="terminal-input"
          value={input}
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "ArrowUp" && historyRef.current.length) {
              e.preventDefault();
              histPos.current = Math.min(historyRef.current.length, histPos.current + 1);
              setInput(historyRef.current[histPos.current - 1] ?? "");
            }
            if (e.key === "ArrowDown" && historyRef.current.length) {
              e.preventDefault();
              histPos.current = Math.max(0, histPos.current - 1);
              setInput(histPos.current ? historyRef.current[histPos.current - 1] : "");
            }
          }}
          aria-label="Terminal command"
          autoComplete="off"
          spellCheck={false}
        />
      </form>
    </div>
  );
}

// ===========================================================================
// Archive Manager — real ZIP via JSZip
// ===========================================================================

export function ArchiveApp({ uid }: AppProps): JSX.Element {
  const [archiveEntries, setArchiveEntries] = useState<Array<{ path: string; size: number }>>([]);
  const [sourceName, setSourceName] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const openArchive = useCallback(async (): Promise<void> => {
    const path = await openFileDialog({ uid, mode: "open", title: "Open ZIP archive", exts: ["zip"] });
    if (!path) return;
    setBusy(true);
    try {
      const bytes = await (await import("../../shared/storage/sharedStore")).readSharedFile(uid, path);
      const JSZip = (await import("jszip")).default;
      const zip = await JSZip.loadAsync(bytes);
      const entries: Array<{ path: string; size: number }> = [];
      zip.forEach((relPath, file) => {
        if (!file.dir) entries.push({ path: relPath, size: (file as unknown as { _data?: { uncompressedSize?: number } })._data?.uncompressedSize ?? 0 });
      });
      setArchiveEntries(entries);
      setSourceName(path);
    } catch (err) {
      notify("Cloudex Archive", `Could not read archive: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusy(false);
    }
  }, [uid]);

  const extract = useCallback(async (): Promise<void> => {
    if (!sourceName) return;
    setBusy(true);
    try {
      const { readSharedFile } = await import("../../shared/storage/sharedStore");
      const bytes = await readSharedFile(uid, sourceName);
      const JSZip = (await import("jszip")).default;
      const zip = await JSZip.loadAsync(bytes);
      const targetFolder = sourceName.split("/").pop()?.replace(/\.zip$/i, "") ?? "archive";
      await createSharedFolder(uid, `Documents/${targetFolder}`).catch(() => undefined);
      let count = 0;
      const jobs: Promise<void>[] = [];
      zip.forEach((relPath, file) => {
        if (file.dir) return;
        jobs.push(
          file.async("uint8array").then((data) => {
            const target = `Documents/${targetFolder}/${relPath}`;
            const dir = target.slice(0, target.lastIndexOf("/"));
            return (async () => {
              await ensureFolders(uid, dir);
              await writeSharedFile(uid, target, data);
              count++;
            })();
          }),
        );
      });
      await Promise.all(jobs);
      notify("Cloudex Archive", `Extracted ${count} file(s) to Documents/${targetFolder}/`);
    } catch (err) {
      notify("Cloudex Archive", `${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusy(false);
    }
  }, [uid, sourceName]);

  const createArchive = useCallback(async (): Promise<void> => {
    setBusy(true);
    try {
      const sourceFolder = await openFileDialog({ uid, mode: "open", title: "Choose a file to archive", exts: [] });
      if (!sourceFolder) return;
      const { readSharedFile } = await import("../../shared/storage/sharedStore");
      const bytes = await readSharedFile(uid, sourceFolder);
      const JSZip = (await import("jszip")).default;
      const zip = new JSZip();
      zip.file(sourceFolder.split("/").pop() ?? "file", bytes);
      const blob = await zip.generateAsync({ type: "uint8array" });
      const path = await openFileDialog({ uid, mode: "save", title: "Save archive", exts: ["zip"], defaultName: (sourceFolder.split("/").pop() ?? "archive").replace(/\.[^.]+$/, ""), defaultExt: "zip" });
      if (!path) return;
      await writeSharedFile(uid, path, blob);
      setSourceName(path);
      setArchiveEntries([{ path: sourceFolder.split("/").pop() ?? "file", size: bytes.byteLength }]);
      notify("Cloudex Archive", `Created ${path.split("/").pop()}`);
    } catch (err) {
      notify("Cloudex Archive", `${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusy(false);
    }
  }, [uid]);

  return (
    <div className="archive">
      <div className="writer-toolbar" role="toolbar" aria-label="Archive commands">
        <button className="btn btn-sm" type="button" onClick={() => void openArchive()} disabled={busy}>Open archive…</button>
        <button className="btn btn-sm" type="button" onClick={() => void createArchive()} disabled={busy}>Create archive from file…</button>
        <button className={`btn btn-sm ${sourceName ? "btn-primary" : ""}`} type="button" onClick={() => void extract()} disabled={!sourceName || busy}>
          {sourceName ? `Extract ${sourceName.split("/").pop()} → Documents/` : "Open a ZIP first"}
        </button>
      </div>
      <div className="archive-list">
        {archiveEntries.map((e) => (
          <div key={e.path} className="dialog-row file">
            <span aria-hidden="true">🗜</span> {e.path}
            <span className="dialog-row-size muted">{Math.max(1, Math.round(e.size / 1024))} KB</span>
          </div>
        ))}
        {!archiveEntries.length ? <p className="muted small archive-empty">Open a .zip to inspect and extract it, or create one from any file in your storage.</p> : null}
      </div>
    </div>
  );
}

/** Ensure every folder segment of a path exists. */
async function ensureFolders(uid: string, dir: string): Promise<void> {
  const parts = dir.split("/").filter(Boolean);
  let cur = "";
  for (const part of parts) {
    cur = cur ? `${cur}/${part}` : part;
    await createSharedFolder(uid, cur).catch(() => undefined);
  }
}

// ===========================================================================
// Code Editor — CodeMirror 6 (lazy)
// ===========================================================================

interface CodeEditorView {
  dispatch: (spec: unknown) => void;
  destroy: () => void;
  state: { doc: { length: number } };
}

export function CodeEditorApp({ uid, openPath }: AppProps): JSX.Element {
  const [path, setPath] = useState<string | null>(openPath ?? null);
  const [dirty, setDirty] = useState(false);
  const [ext, setExt] = useState("txt");
  const containerRef = useRef<HTMLDivElement | null>(null);
  const viewRef = useRef<CodeEditorView | null>(null);
  const langCompRef = useRef<((ext: unknown) => unknown) | null>(null);
  const fileRef = useRef<string | null>(openPath ?? null);

  const getValue = useCallback(async (): Promise<string> => {
    const shim = await import("./codemirrorShim");
    return shim.currentValue;
  }, []);

  const save = useCallback(async (): Promise<void> => {
    const target = fileRef.current ?? (await openFileDialog({
      uid,
      mode: "save",
      title: "Cloudex Code Editor — Save as",
      exts: ["txt", "js", "ts", "tsx", "jsx", "css", "html", "json", "md", "py", "rs"],
      defaultName: "untitled",
      defaultExt: ext,
    }));
    if (!target) return;
    const value = await getValue();
    await writeSharedFile(uid, target, new TextEncoder().encode(value));
    fileRef.current = target;
    setPath(target);
    setDirty(false);
    notify("Cloudex Code Editor", `Saved ${target.split("/").pop()}`);
  }, [uid, ext, getValue]);

  // Boot CodeMirror once the container exists.
  useEffect(() => {
    if (!containerRef.current || viewRef.current) return;
    let disposed = false;
    void (async () => {
      const [{ EditorView, keymap }, { Compartment, EditorState }, { defaultKeymap, historyKeymap, indentWithTab }, { searchKeymap }, { basicSetup }] = await Promise.all([
        import("@codemirror/view"),
        import("@codemirror/state"),
        import("@codemirror/commands"),
        import("@codemirror/search"),
        import("codemirror"),
      ]);
      if (disposed || !containerRef.current) return;
      const langComp = new Compartment();
      langCompRef.current = (ext: unknown) => langComp.reconfigure(ext as Parameters<typeof langComp.reconfigure>[0]);
      const view = new EditorView({
        state: EditorState.create({
          doc: "",
          extensions: [
            basicSetup,
            keymap.of([...defaultKeymap, ...historyKeymap, ...searchKeymap, indentWithTab]),
            langComp.of([] as unknown as Parameters<typeof langComp.of>[0]),
            EditorView.updateListener.of((u) => {
              if (u.docChanged) {
                setDirty(true);
                void import("./codemirrorShim").then((shim) => { shim.currentValue = u.state.doc.toString(); });
              }
            }),
            EditorView.theme({
              "&": { height: "100%", fontSize: "13px" },
              ".cm-scroller": { overflow: "auto" },
            }),
          ],
        }),
        parent: containerRef.current,
      });
      viewRef.current = view as unknown as CodeEditorView;
    })();
    return () => {
      disposed = true;
    };
  }, []);

  /** Set the editor document and grammar for a file. */
  const loadInto = useCallback(async (name: string, text: string): Promise<void> => {
    const shim = await import("./codemirrorShim");
    shim.currentValue = text;
    const reconfigure = langCompRef.current;
    const grammar = await (await import("./cmLanguages")).languageForFile(name);
    const view = viewRef.current;
    if (!view) return;
    view.dispatch({
      changes: { from: 0, to: view.state.doc.length, insert: text },
      effects: reconfigure ? [reconfigure(grammar ?? [])] : [],
    });
  }, []);

  // Open a file into the editor.
  const loadFile = useCallback(async (target: string): Promise<void> => {
    const text = await readSharedTextFile(uid, target).catch(() => null);
    if (text === null) {
      notify("Cloudex Code Editor", `Could not read ${target}`);
      return;
    }
    fileRef.current = target;
    setPath(target);
    setExt(extensionOf(target) || "txt");
    setDirty(false);
    await loadInto(target.split("/").pop() ?? target, text);
  }, [uid, loadInto]);

  useEffect(() => {
    if (openPath) void loadFile(openPath);
  }, [openPath, loadFile]);

  // Ctrl+S saves.
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if ((e.ctrlKey || e.metaKey) && e.key === "s") {
        e.preventDefault();
        void save();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [save]);

  return (
    <div className="codeeditor">
      <div className="writer-toolbar" role="toolbar" aria-label="Code editor commands">
        <button className="btn btn-sm" type="button" onClick={async () => {
          const target = await openFileDialog({ uid, mode: "open", title: "Cloudex Code Editor — Open", exts: ["js", "ts", "tsx", "jsx", "css", "py", "rs", "json", "html", "md", "txt"] });
          if (target) await loadFile(target);
        }}>Open</button>
        <button className="btn btn-sm" type="button" onClick={() => void save()}>{dirty ? "Save*" : "Save"}</button>
        <span className="muted xsmall">{path ?? "untitled"} · Ctrl+S</span>
      </div>
      <div className="codeeditor-body" ref={containerRef} aria-label="Code editor" />
    </div>
  );
}

// ===========================================================================
// Task Manager — real browser/desktop metrics
// ===========================================================================

interface PerfMemory { usedJSHeapSize: number; totalJSHeapSize: number }

export function TaskManagerApp({ uid }: AppProps): JSX.Element {
  const [fps, setFps] = useState(0);
  const [heap, setHeap] = useState<PerfMemory | null>(null);
  const [domNodes, setDomNodes] = useState(0);
  const [storage, setStorage] = useState<{ usage: number; quota: number } | null>(null);
  const [windows, setWindows] = useState<Array<{ title: string }>>([]);
  const [uptime, setUptime] = useState(0);
  const startRef = useRef(Date.now());

  useEffect(() => {
    let frames = 0;
    let last = performance.now();
    let raf = 0;
    const tick = (): void => {
      frames++;
      const now = performance.now();
      if (now - last >= 1000) {
        setFps(Math.round((frames * 1000) / (now - last)));
        frames = 0;
        last = now;
      }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);

    const interval = window.setInterval(() => {
      const perf = performance as Performance & { memory?: PerfMemory };
      if (perf.memory) setHeap(perf.memory);
      setDomNodes(document.getElementsByTagName("*").length);
      setUptime(Math.round((Date.now() - startRef.current) / 1000));
      void navigator.storage?.estimate?.().then((est) => {
        if (est.usage !== undefined && est.quota !== undefined) setStorage({ usage: est.usage, quota: est.quota });
      });
      setWindows(Array.from(document.querySelectorAll<HTMLElement>(".window[aria-label]")).map((el) => ({ title: el.getAttribute("aria-label") ?? "?" })));
    }, 1000);

    return () => {
      cancelAnimationFrame(raf);
      window.clearInterval(interval);
    };
  }, []);

  const metrics: Array<[string, string]> = [
    ["Rendering", `${fps} fps`],
    ["JS heap", heap ? `${(heap.usedJSHeapSize / 1048576).toFixed(1)} MB of ${(heap.totalJSHeapSize / 1048576).toFixed(1)} MB` : "not exposed by this browser"],
    ["DOM nodes", String(domNodes)],
    ["Cloudex Shared", storage ? `${(storage.usage / 1048576).toFixed(1)} MB used · ${(storage.quota / 1073741824).toFixed(1)} GB quota` : "…"],
    ["Desktop uptime", `${Math.floor(uptime / 60)}m ${uptime % 60}s`],
    ["Account", uid || "local"],
  ];

  return (
    <div className="taskmanager">
      <h2 className="small">Performance</h2>
      <dl className="taskmanager-metrics">
        {metrics.map(([label, value]) => (
          <div key={label} className="taskmanager-metric">
            <dt className="muted small">{label}</dt>
            <dd>{value}</dd>
          </div>
        ))}
      </dl>
      <h2 className="small">Open windows ({windows.length})</h2>
      <ul className="taskmanager-windows">
        {windows.map((w, i) => <li key={i}>🪟 {w.title}</li>)}
        {!windows.length ? <li className="muted small">No app windows open.</li> : null}
      </ul>
      <p className="muted xsmall">Metrics come from the real browser performance APIs (requestAnimationFrame, performance.memory, navigator.storage). Values the browser does not expose are labelled, never faked.</p>
    </div>
  );
}

// ===========================================================================
// Calendar — per-account events
// ===========================================================================

interface CalEvent { id: number; date: string; title: string }

const calKey = (uid: string): string => `cloudex.calendar.${uid || "local"}.v1`;

export function CalendarApp({ uid }: AppProps): JSX.Element {
  const [monthOffset, setMonthOffset] = useState(0);
  const [events, setEvents] = useState<CalEvent[]>([]);
  const [picked, setPicked] = useState<string | null>(null);
  const [newTitle, setNewTitle] = useState("");

  useEffect(() => {
    try {
      setEvents(JSON.parse(localStorage.getItem(calKey(uid)) ?? "[]") as CalEvent[]);
    } catch {
      setEvents([]);
    }
  }, [uid]);

  const persist = (next: CalEvent[]): void => {
    setEvents(next);
    try {
      localStorage.setItem(calKey(uid), JSON.stringify(next));
    } catch {
      // storage full: events last for this visit
    }
  };

  const viewDate = useMemo(() => {
    const now = new Date();
    return new Date(now.getFullYear(), now.getMonth() + monthOffset, 1);
  }, [monthOffset]);

  const days = useMemo(() => {
    const first = new Date(viewDate.getFullYear(), viewDate.getMonth(), 1);
    const startDay = (first.getDay() + 6) % 7; // Monday first
    const total = new Date(viewDate.getFullYear(), viewDate.getMonth() + 1, 0).getDate();
    const cells: Array<{ date: Date | null }> = [];
    for (let i = 0; i < startDay; i++) cells.push({ date: null });
    for (let d = 1; d <= total; d++) cells.push({ date: new Date(viewDate.getFullYear(), viewDate.getMonth(), d) });
    return cells;
  }, [viewDate]);

  const isoOf = (d: Date): string => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  const today = isoOf(new Date());
  const eventsOn = (iso: string): CalEvent[] => events.filter((e) => e.date === iso);

  return (
    <div className="calendar">
      <div className="calendar-head">
        <button className="btn btn-sm" type="button" onClick={() => setMonthOffset((m) => m - 1)} aria-label="Previous month">‹</button>
        <strong>{viewDate.toLocaleDateString(undefined, { month: "long", year: "numeric" })}</strong>
        <button className="btn btn-sm" type="button" onClick={() => setMonthOffset((m) => m + 1)} aria-label="Next month">›</button>
        <button className="btn btn-sm" type="button" onClick={() => { setMonthOffset(0); setPicked(today); }}>Today</button>
      </div>
      <div className="calendar-grid" role="grid">
        {["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"].map((d) => <div key={d} className="calendar-dow muted xsmall">{d}</div>)}
        {days.map((cell, i) => {
          const iso = cell.date ? isoOf(cell.date) : "";
          return (
            <button
              key={i}
              type="button"
              className={`calendar-day ${iso === today ? "today" : ""} ${iso && iso === picked ? "picked" : ""}`}
              disabled={!cell.date}
              onClick={() => setPicked(iso)}
            >
              {cell.date?.getDate() ?? ""}
              {cell.date && eventsOn(iso).length ? <span className="calendar-dot" aria-label={`${eventsOn(iso).length} event(s)`} /> : null}
            </button>
          );
        })}
      </div>
      <div className="calendar-side">
        {picked ? (
          <>
            <h3 className="small">Events on {picked}</h3>
            <ul>
              {eventsOn(picked).map((e) => (
                <li key={e.id}>
                  {e.title}
                  <button className="link" type="button" onClick={() => persist(events.filter((x) => x.id !== e.id))} aria-label={`Delete ${e.title}`}>✕</button>
                </li>
              ))}
              {!eventsOn(picked).length ? <li className="muted small">Nothing planned.</li> : null}
            </ul>
            <form
              onSubmit={(e) => {
                e.preventDefault();
                if (!newTitle.trim()) return;
                persist([...events, { id: Date.now(), date: picked, title: newTitle.trim() }]);
                setNewTitle("");
              }}
            >
              <input value={newTitle} onChange={(e) => setNewTitle(e.target.value)} placeholder="New event" aria-label="New event title" />
              <button className="btn btn-sm btn-primary" type="submit">Add</button>
            </form>
          </>
        ) : (
          <p className="muted small">Pick a day to see and add events (stored per account on this device).</p>
        )}
      </div>
    </div>
  );
}

// ===========================================================================
// Clock & Alarms
// ===========================================================================

export function ClockApp(): JSX.Element {
  const [now, setNow] = useState(new Date());
  const [tab, setTab] = useState<"clock" | "stopwatch" | "timer" | "alarms">("clock");
  const [swElapsed, setSwElapsed] = useState(0);
  const [swRunning, setSwRunning] = useState(false);
  const [timerLeft, setTimerLeft] = useState(0);
  const [timerSet, setTimerSet] = useState("0:10");
  const [alarms, setAlarms] = useState<Array<{ id: number; time: string; label: string }>>([]);
  const [ringing, setRinging] = useState<string | null>(null);

  useEffect(() => {
    const t = window.setInterval(() => setNow(new Date()), 1000);
    return () => window.clearInterval(t);
  }, []);

  useEffect(() => {
    if (!swRunning) return;
    const start = Date.now() - swElapsed;
    const t = window.setInterval(() => setSwElapsed(Date.now() - start), 50);
    return () => window.clearInterval(t);
  }, [swRunning]);

  useEffect(() => {
    if (timerLeft <= 0) return;
    const t = window.setTimeout(() => {
      setTimerLeft((l) => {
        if (l <= 1) {
          notify("Cloudex Clock", "Timer finished");
          return 0;
        }
        return l - 1;
      });
    }, 1000);
    return () => window.clearTimeout(t);
  }, [timerLeft]);

  // Alarms: fire while the desktop is open (honest about that).
  useEffect(() => {
    const t = window.setInterval(() => {
      const hhmm = `${String(now.getHours()).padStart(2, "0")}:${String(now.getMinutes()).padStart(2, "0")}`;
      const hit = alarms.find((a) => a.time === hhmm);
      if (hit && !ringing) {
        setRinging(`${hit.label || hit.time}`);
        notify("Cloudex Clock", `⏰ Alarm: ${hit.label || hit.time}`);
      }
    }, 10000);
    return () => window.clearInterval(t);
  }, [alarms, now, ringing]);

  const pad = (n: number): string => String(n).padStart(2, "0");

  return (
    <div className="clockapp">
      <div className="writer-toolbar" role="tablist" aria-label="Clock tabs">
        {(["clock", "stopwatch", "timer", "alarms"] as const).map((t) => (
          <button key={t} role="tab" aria-selected={tab === t} className={`btn btn-sm ${tab === t ? "btn-primary" : ""}`} type="button" onClick={() => setTab(t)}>{t[0].toUpperCase() + t.slice(1)}</button>
        ))}
      </div>
      {ringing ? (
        <p className="clockapp-ring" role="alert">
          ⏰ {ringing} <button className="btn btn-sm" type="button" onClick={() => setRinging(null)}>Dismiss</button>
        </p>
      ) : null}
      {tab === "clock" ? (
        <div className="clockapp-face">
          <span className="clockapp-time">{pad(now.getHours())}:{pad(now.getMinutes())}</span>
          <span className="clockapp-sec">:{pad(now.getSeconds())}</span>
          <p className="muted small">{now.toLocaleDateString(undefined, { weekday: "long", day: "numeric", month: "long", year: "numeric" })}</p>
        </div>
      ) : null}
      {tab === "stopwatch" ? (
        <div className="clockapp-face">
          <span className="clockapp-time">{pad(Math.floor(swElapsed / 60000))}:{pad(Math.floor((swElapsed % 60000) / 1000))}</span>
          <span className="clockapp-sec">.{String(Math.floor((swElapsed % 1000) / 10)).padStart(2, "0")}</span>
          <div>
            <button className="btn btn-sm" type="button" onClick={() => setSwRunning((r) => !r)}>{swRunning ? "Pause" : "Start"}</button>
            <button className="btn btn-sm" type="button" onClick={() => { setSwRunning(false); setSwElapsed(0); }}>Reset</button>
          </div>
        </div>
      ) : null}
      {tab === "timer" ? (
        <div className="clockapp-face">
          <span className="clockapp-time">{pad(Math.floor(timerLeft / 60))}:{pad(timerLeft % 60)}</span>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              const m = /^(\d+):(\d{1,2})$/.exec(timerSet);
              if (m) setTimerLeft(parseInt(m[1], 10) * 60 + parseInt(m[2], 10));
            }}
          >
            <input value={timerSet} onChange={(e) => setTimerSet(e.target.value)} aria-label="Timer minutes:seconds" placeholder="m:ss" />
            <button className="btn btn-sm btn-primary" type="submit">Start</button>
            <button className="btn btn-sm" type="button" onClick={() => setTimerLeft(0)}>Stop</button>
          </form>
        </div>
      ) : null}
      {tab === "alarms" ? (
        <div className="clockapp-alarms">
          <form
            onSubmit={(e) => {
              e.preventDefault();
              const timeInput = (e.currentTarget.elements.namedItem("time") as HTMLInputElement).value;
              const label = (e.currentTarget.elements.namedItem("label") as HTMLInputElement).value;
              if (!/^\d{2}:\d{2}$/.test(timeInput)) return;
              setAlarms((a) => [...a, { id: Date.now(), time: timeInput, label }]);
            }}
          >
            <input name="time" type="time" required aria-label="Alarm time" />
            <input name="label" placeholder="Label (optional)" aria-label="Alarm label" />
            <button className="btn btn-sm btn-primary" type="submit">Add alarm</button>
          </form>
          <ul>
            {alarms.map((a) => (
              <li key={a.id}>
                {a.time} {a.label ? `— ${a.label}` : ""}
                <button className="link" type="button" onClick={() => setAlarms((prev) => prev.filter((x) => x.id !== a.id))} aria-label="Remove alarm">✕</button>
              </li>
            ))}
            {!alarms.length ? <li className="muted small">No alarms set. Alarms ring only while the Cloudex desktop is open in this tab.</li> : null}
          </ul>
        </div>
      ) : null}
    </div>
  );
}

// ===========================================================================
// Weather — live Open-Meteo (free, keyless)
// ===========================================================================

interface WeatherNow { temp: number; wind: number; code: number; isDay: boolean }
interface ForecastDay { date: string; max: number; min: number; code: number }

const WMO: Record<number, string> = {
  0: "Clear sky", 1: "Mostly clear", 2: "Partly cloudy", 3: "Overcast", 45: "Fog", 48: "Icy fog",
  51: "Light drizzle", 53: "Drizzle", 55: "Heavy drizzle", 61: "Light rain", 63: "Rain", 65: "Heavy rain",
  71: "Light snow", 73: "Snow", 75: "Heavy snow", 80: "Rain showers", 81: "Showers", 82: "Violent showers",
  95: "Thunderstorm", 96: "Thunderstorm + hail", 99: "Severe thunderstorm",
};

export function WeatherApp(): JSX.Element {
  const [city, setCity] = useState("");
  const [place, setPlace] = useState<{ name: string; lat: number; lon: number } | null>(null);
  const [now, setNow] = useState<WeatherNow | null>(null);
  const [forecast, setForecast] = useState<ForecastDay[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const search = useCallback(async (query: string): Promise<void> => {
    setLoading(true);
    setError(null);
    try {
      const geo = await fetch(
        `https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(query)}&count=1&language=en&format=json`,
      ).then((r) => r.json() as Promise<{ results?: Array<{ name: string; latitude: number; longitude: number }> }>);
      const hit = geo.results?.[0];
      if (!hit) throw new Error(`No place called “${query}” was found.`);
      setPlace({ name: hit.name, lat: hit.latitude, lon: hit.longitude });
      const wx = await fetch(
        `https://api.open-meteo.com/v1/forecast?latitude=${hit.latitude}&longitude=${hit.longitude}` +
          `&current=temperature_2m,wind_speed_10m,weather_code,is_day&daily=weather_code,temperature_2m_max,temperature_2m_min&forecast_days=6`,
      ).then(
        (r) =>
          r.json() as Promise<{
            current: { temperature_2m: number; wind_speed_10m: number; weather_code: number; is_day: number };
            daily: { time: string[]; weather_code: number[]; temperature_2m_max: number[]; temperature_2m_min: number[] };
          }>,
      );
      setNow({ temp: wx.current.temperature_2m, wind: wx.current.wind_speed_10m, code: wx.current.weather_code, isDay: wx.current.is_day === 1 });
      setForecast(wx.daily.time.map((date, i) => ({ date, max: wx.daily.temperature_2m_max[i], min: wx.daily.temperature_2m_min[i], code: wx.daily.weather_code[i] })));
      try {
        localStorage.setItem("cloudex.weather.city", query);
      } catch {
        // fine
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, []);

  const lastCity = useMemo(() => {
    try {
      return localStorage.getItem("cloudex.weather.city");
    } catch {
      return null;
    }
  }, []);

  return (
    <div className="weather">
      <form
        className="weather-search"
        onSubmit={(e) => {
          e.preventDefault();
          if (city.trim()) void search(city.trim());
        }}
      >
        <input value={city} onChange={(e) => setCity(e.target.value)} placeholder="City, e.g. Kochi" aria-label="City" />
        <button className="btn btn-sm btn-primary" type="submit" disabled={loading}>{loading ? "…" : "Get weather"}</button>
      </form>
      {lastCity && !place ? (
        <button className="link small" type="button" onClick={() => { setCity(lastCity); void search(lastCity); }}>
          Reload last city ({lastCity})
        </button>
      ) : null}
      {error ? <p role="alert" className="small">{error}</p> : null}
      {place && now ? (
        <div className="weather-main">
          <h2>{place.name}</h2>
          <div className="weather-now">
            <span className="weather-temp">{Math.round(now.temp)}°C</span>
            <div>
              <strong>{WMO[now.code] ?? "Unknown condition"}</strong>
              <p className="muted small">Wind {now.wind} km/h · {now.isDay ? "day" : "night"} · {new Date().toLocaleTimeString()}</p>
            </div>
          </div>
          <div className="weather-forecast">
            {forecast.map((d) => (
              <div key={d.date} className="weather-day">
                <strong>{new Date(d.date).toLocaleDateString(undefined, { weekday: "short" })}</strong>
                <span aria-hidden="true">{d.code === 0 ? "☀" : d.code < 3 ? "🌤" : d.code < 50 ? "☁" : d.code < 70 ? "🌧" : d.code < 90 ? "🌨" : "⛈"}</span>
                <span className="small">{WMO[d.code] ?? "?"}</span>
                <span className="small">{Math.round(d.min)}–{Math.round(d.max)}°</span>
              </div>
            ))}
          </div>
          <p className="muted xsmall">Live data from Open-Meteo (open data, no API key). Requires internet; nothing is sent anywhere except the city you type.</p>
        </div>
      ) : null}
    </div>
  );
}
