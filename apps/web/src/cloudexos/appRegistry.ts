/**
 * Central Cloudex application registry.
 *
 * One authoritative list of every desktop application: how it loads (lazy
 * chunk), what it is called, where it appears (Start menu, search, App Store,
 * desktop), what it can open, and its default window size. The Start menu,
 * taskbar, search, App Store, File Explorer associations and the session
 * restore all read from here — no app exists except through the registry.
 */
import { lazy } from "react";
import type { ComponentType, LazyExoticComponent } from "react";
import type { DesktopAppId } from "./fileFormats";
import type { AppProps } from "./shellApi";

export interface AppMeta {
  id: DesktopAppId;
  /** Window title / taskbar label. */
  name: string;
  /** One-line description for search and the App Store. */
  description: string;
  category: "Productivity" | "Media" | "Tools" | "System" | "Internet";
  keywords: string[];
  /** Extensions this app can usefully open (Open-with + association). */
  extensions?: string[];
  /** Default window geometry (clamped to the viewport by the window manager). */
  width: number;
  height: number;
  /** Loads the app component from its own chunk. */
  load: () => Promise<{ default: ComponentType<AppProps> }>;
  /** Hidden from the App Store "available" list (system surfaces). */
  system?: boolean;
}

export const APPS: readonly AppMeta[] = [
  { id: "files", name: "File Explorer", description: "Browse, organise and open files in Cloudex Shared storage.", category: "System", keywords: ["files", "explorer", "folder", "storage"], width: 860, height: 540, load: () => import("./apps/FileManagerApp").then((m) => ({ default: m.FileManagerApp })), system: true },
  { id: "notepad", name: "Notes", description: "Quick plain-text notes with autosave to your Cloudex files.", category: "Productivity", keywords: ["notes", "notepad", "text", "txt"], extensions: ["txt", "md"], width: 660, height: 460, load: () => import("./apps/NotepadApp").then((m) => ({ default: m.NotepadApp })) },
  { id: "settings", name: "Settings", description: "Personalise the desktop, manage storage and account settings.", category: "System", keywords: ["settings", "theme", "wallpaper", "account", "preferences"], width: 720, height: 520, load: () => import("./apps/SettingsApp").then((m) => ({ default: m.SettingsApp })), system: true },
  { id: "browser", name: "Cloudex Browser", description: "Browse the real web inside the desktop (iframe-based, honest about sites that refuse embedding).", category: "Internet", keywords: ["browser", "web", "internet"], width: 720, height: 520, load: () => import("./apps/BrowserApp").then((m) => ({ default: m.BrowserApp })) },
  { id: "storage", name: "Storage Manager", description: "Manage Cloudex Shared storage, Google Drive and Telegram providers.", category: "System", keywords: ["storage", "drive", "telegram", "gdrive", "cloud"], width: 760, height: 540, load: () => import("./apps/StorageManagerApp").then((m) => ({ default: m.StorageManagerApp })), system: true },
  { id: "writer", name: "Cloudex Writer", description: "Word processor with rich text, tables, images and DOCX/ODT/RTF/Markdown support.", category: "Productivity", keywords: ["writer", "word", "document", "docx", "odt", "rtf", "office"], extensions: ["docx", "odt", "rtf", "txt", "md", "html"], width: 880, height: 600, load: () => import("./apps/WriterApp").then((m) => ({ default: m.WriterApp })) },
  { id: "sheets", name: "Cloudex Sheets", description: "Spreadsheet with formulas, formatting and XLSX/ODS/CSV/TSV/JSON support.", category: "Productivity", keywords: ["sheets", "spreadsheet", "excel", "xlsx", "csv", "formulas", "office"], extensions: ["xlsx", "xls", "ods", "csv", "tsv", "json"], width: 900, height: 600, load: () => import("./apps/SheetsApp").then((m) => ({ default: m.SheetsApp })) },
  { id: "slides", name: "Cloudex Slides", description: "Presentation editor with themes, present mode and PPTX/ODP/PNG/JPEG export.", category: "Productivity", keywords: ["slides", "presentation", "powerpoint", "pptx", "odp", "office"], extensions: ["pptx", "odp"], width: 900, height: 600, load: () => import("./apps/SlidesApp").then((m) => ({ default: m.SlidesApp })) },
  { id: "pdfreader", name: "Cloudex PDF Reader", description: "Read PDFs with search, thumbnails and print.", category: "Tools", keywords: ["pdf", "reader", "viewer", "document"], extensions: ["pdf"], width: 840, height: 600, load: () => import("./apps/PdfReaderApp").then((m) => ({ default: m.PdfReaderApp })) },
  { id: "pdftools", name: "Cloudex PDF Tools", description: "Merge, split, rotate, extract and compress PDFs; images to PDF.", category: "Tools", keywords: ["pdf", "merge", "split", "rotate", "compress", "tools"], extensions: ["pdf"], width: 720, height: 560, load: () => import("./apps/PdfToolsApp").then((m) => ({ default: m.PdfToolsApp })) },
  { id: "photos", name: "Cloudex Photos", description: "Gallery with zoom, crop, resize, adjustments and image conversion.", category: "Media", keywords: ["photos", "image", "picture", "gallery", "crop", "resize"], extensions: ["png", "jpg", "jpeg", "webp", "gif", "bmp", "svg", "avif", "ico"], width: 860, height: 580, load: () => import("./apps/PhotosApp").then((m) => ({ default: m.PhotosApp })) },
  { id: "video", name: "Cloudex Video Player", description: "Play browser-decodable video with playlists and subtitles.", category: "Media", keywords: ["video", "player", "movie", "mp4", "webm"], extensions: ["mp4", "webm", "ogv", "mov", "srt", "vtt"], width: 760, height: 540, load: () => import("./apps/MediaApps").then((m) => ({ default: m.VideoPlayerApp })) },
  { id: "music", name: "Cloudex Music Player", description: "Play browser-decodable audio with playlists, shuffle and repeat.", category: "Media", keywords: ["music", "audio", "mp3", "player", "playlist"], extensions: ["mp3", "wav", "ogg", "oga", "aac", "m4a", "flac"], width: 680, height: 520, load: () => import("./apps/MediaApps").then((m) => ({ default: m.MusicPlayerApp })) },
  { id: "paint", name: "Cloudex Paint", description: "Draw with brushes, shapes, text and layers; export PNG/JPEG/WebP.", category: "Media", keywords: ["paint", "draw", "drawing", "canvas", "brush"], extensions: ["png", "jpg", "jpeg", "webp", "bmp"], width: 880, height: 600, load: () => import("./apps/PaintApp").then((m) => ({ default: m.PaintApp })) },
  { id: "calculator", name: "Calculator", description: "Standard and scientific calculator with history and keyboard input.", category: "Tools", keywords: ["calculator", "math", "compute"], width: 340, height: 520, load: () => import("./apps/UtilityApps").then((m) => ({ default: m.CalculatorApp })) },
  { id: "terminal", name: "Terminal", description: "Real command shell over Cloudex Shared storage.", category: "Tools", keywords: ["terminal", "console", "shell", "command"], width: 720, height: 440, load: () => import("./apps/UtilityApps").then((m) => ({ default: m.TerminalApp })) },
  { id: "archive", name: "Archive Manager", description: "Create and extract ZIP archives.", category: "Tools", keywords: ["archive", "zip", "compress", "extract"], extensions: ["zip"], width: 720, height: 520, load: () => import("./apps/UtilityApps").then((m) => ({ default: m.ArchiveApp })) },
  { id: "codeeditor", name: "Code Editor", description: "Edit source files with syntax highlighting and search.", category: "Tools", keywords: ["code", "editor", "source", "programming"], extensions: ["js", "ts", "tsx", "jsx", "css", "py", "rs", "json", "html", "md", "txt"], width: 880, height: 600, load: () => import("./apps/UtilityApps").then((m) => ({ default: m.CodeEditorApp })) },
  { id: "taskmanager", name: "Task Manager", description: "Live window list, memory and performance metrics for the desktop.", category: "System", keywords: ["task", "manager", "processes", "performance", "memory"], width: 720, height: 520, load: () => import("./apps/UtilityApps").then((m) => ({ default: m.TaskManagerApp })), system: true },
  { id: "calendar", name: "Calendar", description: "Month calendar with events and reminders.", category: "Productivity", keywords: ["calendar", "events", "schedule", "dates"], width: 820, height: 560, load: () => import("./apps/UtilityApps").then((m) => ({ default: m.CalendarApp })) },
  { id: "clock", name: "Clock & Alarms", description: "Clock, stopwatch, timer and alarms while the desktop is open.", category: "Tools", keywords: ["clock", "alarm", "timer", "stopwatch", "time"], width: 560, height: 480, load: () => import("./apps/UtilityApps").then((m) => ({ default: m.ClockApp })) },
  { id: "weather", name: "Weather", description: "Live weather and forecast by city (Open-Meteo, free and keyless).", category: "Tools", keywords: ["weather", "forecast", "temperature", "rain"], width: 640, height: 540, load: () => import("./apps/UtilityApps").then((m) => ({ default: m.WeatherApp })) },
  { id: "appstore", name: "Cloudex App Store", description: "Browse, launch and pin every Cloudex application.", category: "System", keywords: ["store", "apps", "install", "applications"], width: 860, height: 580, load: () => import("./apps/AppStoreApp").then((m) => ({ default: m.AppStoreApp })), system: true },
];

/** Loaded component cache — the desktop renders apps through this map. */
/** Lazy component per app (built once from the registry's loaders). */
export const APP_COMPONENTS: Record<DesktopAppId, LazyExoticComponent<ComponentType<AppProps>>> = Object.fromEntries(
  APPS.map((a) => [a.id, lazy(a.load)]),
) as unknown as Record<DesktopAppId, LazyExoticComponent<ComponentType<AppProps>>>;

const BY_ID = new Map(APPS.map((a) => [a.id, a]));

export function appMeta(id: DesktopAppId): AppMeta | undefined {
  return BY_ID.get(id);
}

export function appName(id: DesktopAppId): string {
  return BY_ID.get(id)?.name ?? id;
}

/** Search apps by name/keyword (Start menu + App Store). */
export function searchApps(query: string): AppMeta[] {
  const q = query.trim().toLowerCase();
  if (!q) return [...APPS];
  return APPS.filter(
    (a) =>
      a.name.toLowerCase().includes(q) ||
      a.description.toLowerCase().includes(q) ||
      a.keywords.some((k) => k.includes(q)),
  );
}

/** Apps pinned to the taskbar/Start by default (order matters). */
export const DEFAULT_PINNED: readonly DesktopAppId[] = [
  "files", "browser", "writer", "sheets", "slides", "photos", "paint", "codeeditor", "notepad", "terminal",
];
