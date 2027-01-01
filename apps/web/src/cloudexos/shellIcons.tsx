/**
 * Original Cloudex app icons.
 *
 * Every icon is drawn from scratch here (rounded-square tile, Cloudex
 * gradient, simple geometric glyph) — no third-party or Microsoft assets.
 * One visual system across desktop, taskbar, Start menu and title bars.
 */
interface IconStyle {
  from: string;
  to: string;
  glyph: string;
  title: string;
}

/** appId → tile colours + glyph. Glyphs are single characters/dingbats. */
const ICONS: Record<string, IconStyle> = {
  files: { from: "#4c8bf5", to: "#2b5fd9", glyph: "🗂", title: "File Explorer" },
  notepad: { from: "#7fc97f", to: "rgb(107, 161, 79)", glyph: "✎", title: "Notes" },
  settings: { from: "#8b93a7", to: "#5d6577", glyph: "⚙", title: "Settings" },
  browser: { from: "#5aa9e6", to: "#2d72b8", glyph: "🌐", title: "Cloudex Browser" },
  storage: { from: "#f0b429", to: "#c98a10", glyph: "🗄", title: "Storage Manager" },
  writer: { from: "#2b6cb0", to: "#1a4a85", glyph: "W", title: "Cloudex Writer" },
  sheets: { from: "rgb(107, 161, 79)", to: "#3f7d33", glyph: "#", title: "Cloudex Sheets" },
  slides: { from: "#e07a3f", to: "#b8592a", glyph: "▤", title: "Cloudex Slides" },
  pdfreader: { from: "#ef5350", to: "#c62828", glyph: "PDF", title: "Cloudex PDF Reader" },
  pdftools: { from: "#d9534f", to: "#a02c28", glyph: "⚒", title: "Cloudex PDF Tools" },
  photos: { from: "#26c6da", to: "#0097a7", glyph: "🖼", title: "Cloudex Photos" },
  video: { from: "#7e57c2", to: "#5e35b1", glyph: "▶", title: "Cloudex Video Player" },
  music: { from: "#ec407a", to: "#ad1457", glyph: "♪", title: "Cloudex Music Player" },
  paint: { from: "#ffca28", to: "#f57f17", glyph: "✦", title: "Cloudex Paint" },
  calculator: { from: "#78909c", to: "#455a64", glyph: "=", title: "Calculator" },
  terminal: { from: "#37474f", to: "#102027", glyph: ">_", title: "Terminal" },
  archive: { from: "#ffb74d", to: "#e65100", glyph: "🗜", title: "Archive Manager" },
  codeeditor: { from: "#42a5f5", to: "#1565c0", glyph: "</>", title: "Code Editor" },
  taskmanager: { from: "#66bb6a", to: "#2e7d32", glyph: "▮▮▯", title: "Task Manager" },
  calendar: { from: "#4db6ac", to: "#00695c", glyph: "▦", title: "Calendar" },
  clock: { from: "#90a4ae", to: "#37474f", glyph: "⏰", title: "Clock & Alarms" },
  weather: { from: "#64b5f6", to: "#1976d2", glyph: "⛅", title: "Weather" },
  appstore: { from: "#5c6bc0", to: "#283593", glyph: "🛍", title: "Cloudex App Store" },
  recycle: { from: "#a0aec0", to: "#5f6b7a", glyph: "♻", title: "Recycle Bin" },
};

export function AppIcon({ app, small, tiny }: { app: string; small?: boolean; tiny?: boolean }): JSX.Element {
  const style = ICONS[app] ?? { from: "#90a4ae", to: "#546e7a", glyph: "◆", title: app };
  const id = `g-${app}`;
  const size = tiny ? 14 : small ? 20 : 44;
  const fontSize = tiny ? 9 : small ? 13 : 24;
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 44 44"
      role="img"
      aria-label={style.title}
      className={tiny ? "appicon tiny" : small ? "appicon small" : "appicon"}
    >
      <defs>
        <linearGradient id={id} x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor={style.from} />
          <stop offset="1" stopColor={style.to} />
        </linearGradient>
      </defs>
      <rect x="1" y="1" width="42" height="42" rx="10" fill={`url(#${id})`} />
      <rect x="1" y="1" width="42" height="42" rx="10" fill="none" stroke="rgba(255,255,255,0.25)" strokeWidth="1" />
      <text
        x="22"
        y="23"
        textAnchor="middle"
        dominantBaseline="central"
        fontSize={fontSize}
        fill="#fff"
        fontFamily="system-ui, sans-serif"
        fontWeight="700"
      >
        {style.glyph}
      </text>
    </svg>
  );
}

/** Taskbar-sized icon (slightly tighter glyph). */
export function TaskbarAppIcon({ app }: { app: string }): JSX.Element {
  return <AppIcon app={app} small />;
}
