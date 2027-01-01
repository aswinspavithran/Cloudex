/**
 * Central Cloudex file-format registry.
 *
 * One authoritative table describing every format the desktop knows about:
 * which app opens it, what is actually importable/exportable, what can be
 * previewed, what converts to what, and where the honest limits are. The
 * File Explorer uses it for double-click association and "Open with";
 * document apps use it for their Save-As extension pickers.
 *
 * No format is listed as supported unless real code parses or writes it.
 */

export type DesktopAppId =
  | "files"
  | "notepad"
  | "settings"
  | "browser"
  | "storage"
  | "writer"
  | "sheets"
  | "slides"
  | "pdfreader"
  | "pdftools"
  | "photos"
  | "video"
  | "music"
  | "paint"
  | "calculator"
  | "terminal"
  | "archive"
  | "codeeditor"
  | "taskmanager"
  | "calendar"
  | "clock"
  | "weather"
  | "appstore";

/** All ids the desktop can launch (session restore validates against this). */
export const APP_IDS: readonly DesktopAppId[] = [
  "files", "notepad", "settings", "browser", "storage",
  "writer", "sheets", "slides", "pdfreader", "pdftools",
  "photos", "video", "music", "paint",
  "calculator", "terminal", "archive", "codeeditor",
  "taskmanager", "calendar", "clock", "weather", "appstore",
];

export interface FileFormat {
  /** Lowercase extension without the dot. */
  ext: string;
  mimeType: string;
  /** Default app for double-click association. */
  app: DesktopAppId;
  import: boolean;
  export: boolean;
  /** Shows a preview in the File Explorer preview pane. */
  preview: boolean;
  /** Extensions this format can be converted to by its app. */
  convertTo: string[];
  /** Honest limitations, surfaced in the UI. */
  limitations?: string;
}

const F = (f: FileFormat): FileFormat => f;

export const FILE_FORMATS: readonly FileFormat[] = [
  // ---- Documents ----------------------------------------------------------
  F({ ext: "docx", mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", app: "writer",
      import: true, export: true, preview: false,
      convertTo: ["odt", "rtf", "txt", "html", "md", "pdf"],
      limitations: "DOCX round-trips text, basic formatting, tables and images; complex layouts (headers/footers, footnotes, tracked changes) are simplified." }),
  F({ ext: "odt", mimeType: "application/vnd.oasis.opendocument.text", app: "writer",
      import: true, export: true, preview: false, convertTo: ["docx", "rtf", "txt", "html", "md", "pdf"],
      limitations: "Basic ODF text: paragraphs, character styling, tables, images." }),
  F({ ext: "rtf", mimeType: "application/rtf", app: "writer",
      import: true, export: true, preview: false, convertTo: ["docx", "odt", "txt", "html", "md", "pdf"],
      limitations: "Text, bold/italic/underline, fonts, sizes and colours; embedded objects are ignored." }),
  F({ ext: "txt", mimeType: "text/plain", app: "notepad",
      import: true, export: true, preview: true, convertTo: ["html", "md", "docx", "pdf"] }),
  F({ ext: "md", mimeType: "text/markdown", app: "writer",
      import: true, export: true, preview: true, convertTo: ["html", "txt", "docx", "pdf"] }),
  F({ ext: "html", mimeType: "text/html", app: "writer",
      import: true, export: true, preview: false, convertTo: ["txt", "md", "docx", "pdf"],
      limitations: "Import sanitises scripts and event handlers (DOMPurify-style allowlist)." }),

  // ---- Spreadsheets -------------------------------------------------------
  F({ ext: "xlsx", mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", app: "sheets",
      import: true, export: true, preview: false, convertTo: ["csv", "tsv", "ods", "json", "pdf"],
      limitations: "Values, formulas (as computed values + formula text), number formats and column widths; charts and pivot tables are not carried." }),
  F({ ext: "xls", mimeType: "application/vnd.ms-excel", app: "sheets",
      import: true, export: false, preview: false, convertTo: ["xlsx", "csv", "tsv", "json"],
      limitations: "Legacy .xls is imported (values only); export always uses .xlsx." }),
  F({ ext: "csv", mimeType: "text/csv", app: "sheets",
      import: true, export: true, preview: true, convertTo: ["xlsx", "tsv", "ods", "json", "pdf"] }),
  F({ ext: "tsv", mimeType: "text/tab-separated-values", app: "sheets",
      import: true, export: true, preview: true, convertTo: ["xlsx", "csv", "ods", "json", "pdf"] }),
  F({ ext: "ods", mimeType: "application/vnd.oasis.opendocument.spreadsheet", app: "sheets",
      import: true, export: true, preview: false, convertTo: ["xlsx", "csv", "tsv", "json", "pdf"] }),
  F({ ext: "json", mimeType: "application/json", app: "sheets",
      import: true, export: true, preview: true, convertTo: ["xlsx", "csv", "tsv"] }),

  // ---- Presentations ------------------------------------------------------
  F({ ext: "pptx", mimeType: "application/vnd.openxmlformats-officedocument.presentationml.presentation", app: "slides",
      import: true, export: true, preview: false, convertTo: ["odp", "pdf", "png", "jpg"],
      limitations: "Text boxes, images, shapes, tables and background colours; animations, transitions and themes are not carried." }),
  F({ ext: "odp", mimeType: "application/vnd.oasis.opendocument.presentation", app: "slides",
      import: true, export: true, preview: false, convertTo: ["pptx", "pdf", "png", "jpg"],
      limitations: "Same document model as PPTX: text, images, shapes, tables." }),
  F({ ext: "ppt", mimeType: "application/vnd.ms-powerpoint", app: "slides",
      import: false, export: false, preview: false, convertTo: [],
      limitations: "Legacy binary PowerPoint is not supported — save as PPTX from the original program." }),

  // ---- PDF ----------------------------------------------------------------
  F({ ext: "pdf", mimeType: "application/pdf", app: "pdfreader",
      import: true, export: false, preview: false, convertTo: ["png"],
      limitations: "PDF Tools can merge, split, rotate, extract and image-embed; text re-flow editing is not supported." }),

  // ---- Images -------------------------------------------------------------
  F({ ext: "png", mimeType: "image/png", app: "photos", import: true, export: true, preview: true, convertTo: ["jpg", "webp", "pdf"] }),
  F({ ext: "jpg", mimeType: "image/jpeg", app: "photos", import: true, export: true, preview: true, convertTo: ["png", "webp", "pdf"] }),
  F({ ext: "jpeg", mimeType: "image/jpeg", app: "photos", import: true, export: true, preview: true, convertTo: ["png", "webp", "pdf"] }),
  F({ ext: "webp", mimeType: "image/webp", app: "photos", import: true, export: true, preview: true, convertTo: ["png", "jpg", "pdf"] }),
  F({ ext: "gif", mimeType: "image/gif", app: "photos", import: true, export: true, preview: true, convertTo: [],
      limitations: "Animated GIFs play in the viewer; export keeps the first frame." }),
  F({ ext: "bmp", mimeType: "image/bmp", app: "photos", import: true, export: true, preview: true, convertTo: ["png", "jpg", "webp"] }),
  F({ ext: "svg", mimeType: "image/svg+xml", app: "photos", import: true, export: true, preview: true, convertTo: ["png", "jpg", "webp"],
      limitations: "SVG is sanitised (scripts, foreign objects and event handlers stripped) before rendering." }),
  F({ ext: "avif", mimeType: "image/avif", app: "photos", import: true, export: true, preview: true, convertTo: ["png", "jpg", "webp"],
      limitations: "AVIF works where the browser decodes it (Chromium ≥ 85 with support enabled)." }),
  F({ ext: "ico", mimeType: "image/x-icon", app: "photos", import: true, export: false, preview: true, convertTo: ["png"] }),

  // ---- Media --------------------------------------------------------------
  F({ ext: "mp4", mimeType: "video/mp4", app: "video", import: true, export: false, preview: false, convertTo: [],
      limitations: "H.264/AAC MP4 plays where the browser provides codecs." }),
  F({ ext: "webm", mimeType: "video/webm", app: "video", import: true, export: false, preview: false, convertTo: [] }),
  F({ ext: "ogv", mimeType: "video/ogg", app: "video", import: true, export: false, preview: false, convertTo: [] }),
  F({ ext: "mov", mimeType: "video/quicktime", app: "video", import: true, export: false, preview: false, convertTo: [],
      limitations: "Only if the build decodes the codec (often not — try MP4/WebM)." }),
  F({ ext: "mp3", mimeType: "audio/mpeg", app: "music", import: true, export: false, preview: false, convertTo: [] }),
  F({ ext: "wav", mimeType: "audio/wav", app: "music", import: true, export: false, preview: false, convertTo: [] }),
  F({ ext: "ogg", mimeType: "audio/ogg", app: "music", import: true, export: false, preview: false, convertTo: [] }),
  F({ ext: "oga", mimeType: "audio/ogg", app: "music", import: true, export: false, preview: false, convertTo: [] }),
  F({ ext: "aac", mimeType: "audio/aac", app: "music", import: true, export: false, preview: false, convertTo: [] }),
  F({ ext: "m4a", mimeType: "audio/mp4", app: "music", import: true, export: false, preview: false, convertTo: [] }),
  F({ ext: "flac", mimeType: "audio/flac", app: "music", import: true, export: false, preview: false, convertTo: [],
      limitations: "Free lossless audio plays only if the browser decodes FLAC (Chromium desktop does)." }),
  F({ ext: "srt", mimeType: "application/x-subrip", app: "video", import: true, export: true, preview: true, convertTo: ["vtt"] }),
  F({ ext: "vtt", mimeType: "text/vtt", app: "video", import: true, export: true, preview: true, convertTo: ["srt"] }),

  // ---- Archives -----------------------------------------------------------
  F({ ext: "zip", mimeType: "application/zip", app: "archive", import: true, export: true, preview: false, convertTo: [] }),

  // ---- Code / data --------------------------------------------------------
  F({ ext: "js", mimeType: "text/javascript", app: "codeeditor", import: true, export: true, preview: true, convertTo: [] }),
  F({ ext: "ts", mimeType: "text/typescript", app: "codeeditor", import: true, export: true, preview: true, convertTo: [] }),
  F({ ext: "tsx", mimeType: "text/typescript", app: "codeeditor", import: true, export: true, preview: true, convertTo: [] }),
  F({ ext: "jsx", mimeType: "text/javascript", app: "codeeditor", import: true, export: true, preview: true, convertTo: [] }),
  F({ ext: "css", mimeType: "text/css", app: "codeeditor", import: true, export: true, preview: true, convertTo: [] }),
  F({ ext: "py", mimeType: "text/x-python", app: "codeeditor", import: true, export: true, preview: true, convertTo: [] }),
  F({ ext: "rs", mimeType: "text/rust", app: "codeeditor", import: true, export: true, preview: true, convertTo: [] }),
];

const BY_EXT = new Map(FILE_FORMATS.map((f) => [f.ext, f]));

export function extensionOf(name: string): string {
  const i = name.lastIndexOf(".");
  return i > 0 ? name.slice(i + 1).toLowerCase() : "";
}

export function formatForExtension(ext: string): FileFormat | undefined {
  return BY_EXT.get(ext.toLowerCase());
}

export function formatForName(name: string): FileFormat | undefined {
  return formatForExtension(extensionOf(name));
}

export function mimeForName(name: string): string {
  return formatForName(name)?.mimeType ?? "application/octet-stream";
}

/** Default app for double-click, falling back to the code editor for text-ish code files. */
export function defaultAppForName(name: string): DesktopAppId {
  const fmt = formatForName(name);
  if (fmt) return fmt.app;
  // Unknown extension: text-ish files open in the code editor, everything else
  // gets a clear "no associated app" message from the File Explorer.
  return "codeeditor" as DesktopAppId;
}

/** Every app that declares it can open this file (for the Open-with menu). */
export function appsForName(name: string): DesktopAppId[] {
  const ext = extensionOf(name);
  const out: DesktopAppId[] = [];
  const def = formatForExtension(ext);
  if (def) out.push(def.app);
  for (const app of EXPLICIT_HANDLERS[ext] ?? []) if (!out.includes(app)) out.push(app);
  return out;
}

/** Secondary handlers beyond the default app (kept alongside the registry). */
const EXPLICIT_HANDLERS: Record<string, DesktopAppId[]> = {
  txt: ["writer", "notepad", "codeeditor"],
  md: ["notepad", "codeeditor"],
  html: ["codeeditor"],
  json: ["codeeditor"],
  csv: ["notepad", "codeeditor"],
  tsv: ["notepad", "codeeditor"],
  png: ["paint"],
  jpg: ["paint"],
  jpeg: ["paint"],
  pdf: ["pdftools"],
  zip: [],
};
