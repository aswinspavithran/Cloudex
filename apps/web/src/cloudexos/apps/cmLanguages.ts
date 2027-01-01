/**
 * Language support for the Cloudex Code Editor (CodeMirror 6).
 * All grammars live in the editor's own lazy chunk — they never load at
 * desktop start, only when the Code Editor opens. The caller receives a
 * ready Extension (resolved here) and mounts it through a Compartment.
 */
import type { Extension } from "@codemirror/state";

/** The CodeMirror grammar for a file name, or undefined for plain text. */
export async function languageForFile(name: string): Promise<Extension | undefined> {
  const ext = name.slice(name.lastIndexOf(".") + 1).toLowerCase();
  switch (ext) {
    case "js":
    case "jsx":
    case "mjs":
    case "cjs": {
      const m = await import("@codemirror/lang-javascript");
      return m.javascript({ jsx: ext === "jsx" });
    }
    case "ts":
    case "tsx": {
      const m = await import("@codemirror/lang-javascript");
      return m.javascript({ typescript: true, jsx: ext === "tsx" });
    }
    case "html":
    case "htm": {
      const m = await import("@codemirror/lang-html");
      return m.html();
    }
    case "css": {
      const m = await import("@codemirror/lang-css");
      return m.css();
    }
    case "json": {
      const m = await import("@codemirror/lang-json");
      return m.json();
    }
    case "md": {
      const m = await import("@codemirror/lang-markdown");
      return m.markdown();
    }
    case "py": {
      const m = await import("@codemirror/lang-python");
      return m.python();
    }
    default:
      return undefined;
  }
}
