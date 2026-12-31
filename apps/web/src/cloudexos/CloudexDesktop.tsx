/**
 * CloudexDesktop — the Cloudex OS desktop environment.
 *
 * A real (small) window manager: draggable, resizable windows; a taskbar
 * with running apps and a clock; a start menu with the apps and "Switch
 * operating system". The session (theme, wallpaper, open windows) persists
 * per account and is restored on return — including across an OS switch to
 * Windows 7 and back.
 *
 * The apps are ordinary web apps whose data lives in the per-account Cloudex
 * Shared store, so the File Manager's files are exactly the files Windows 7
 * sees on its shared disk.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import { signOut, useAuth } from "../lib/firebase";
import { uidOf } from "../lib/account";
import {
  type DesktopAppId,
  type DesktopWindowLayout,
  type ThemeName,
  applyTheme,
  loadSession,
  saveSession,
} from "./session";
import { saveLastUsedOs } from "./prefs";
import { FileManagerApp } from "./apps/FileManagerApp";
import { NotepadApp } from "./apps/NotepadApp";
import { SettingsApp } from "./apps/SettingsApp";
import { StorageManagerApp } from "./apps/StorageManagerApp";
import { BrowserApp } from "./apps/BrowserApp";

interface WinState extends DesktopWindowLayout {
  id: number;
  minimized: boolean;
}

const APP_META: Record<DesktopAppId, { title: string; icon: string }> = {
  files: { title: "Files — all storage", icon: "📁" },
  notepad: { title: "Notepad", icon: "📝" },
  settings: { title: "Settings", icon: "⚙" },
  browser: { title: "Browser", icon: "🌐" },
  storage: { title: "Storage Manager", icon: "🗄" },
};

const APP_ORDER: DesktopAppId[] = ["files", "notepad", "browser", "storage", "settings"];

function clamp(n: number, min: number, max: number): number {
  return Math.min(Math.max(n, min), max);
}

export function CloudexDesktop(): JSX.Element {
  const { user, ready, configured } = useAuth();
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const uid = uidOf(user);

  const [windows, setWindows] = useState<WinState[]>([]);
  const zRef = useRef(10);
  const [theme, setTheme] = useState<ThemeName>("light");
  const [wallpaper, setWallpaper] = useState("aurora");
  const [notepadPath, setNotepadPath] = useState<string | null>(null);
  const [startOpen, setStartOpen] = useState(false);
  const [clock, setClock] = useState(() => new Date());
  const [switching, setSwitching] = useState(false);
  const nextId = useRef(1);
  const dirty = useRef(false);

  // Restore the session.
  useEffect(() => {
    const session = loadSession(uid);
    setTheme(session.theme);
    setWallpaper(session.wallpaper);
    setNotepadPath(session.notepadPath);
    setWindows(
      session.windows.map((w) => ({
        ...w,
        id: nextId.current++,
        minimized: false,
      })),
    );
    // Restored windows keep their z order; new windows must open on top.
    zRef.current = Math.max(10, ...session.windows.map((w) => w.z || 0));
    saveLastUsedOs(uid, "cloudex-os");
    applyTheme(session.theme);
    // ?app=settings etc. opens that app on arrival (from the Boot Center).
    const appParam = params.get("app");
    if (
      appParam === "settings" ||
      appParam === "files" ||
      appParam === "notepad" ||
      appParam === "browser" ||
      appParam === "storage"
    ) {
      openApp(appParam);
    }
    // The Google OAuth callback lands on /os?gdrive=connected|error|expired —
    // open the Storage Manager so the user sees the real result.
    const gdriveResult = params.get("gdrive");
    if (gdriveResult) {
      openApp("storage");
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [uid]);

  // Clock.
  useEffect(() => {
    const t = window.setInterval(() => setClock(new Date()), 30_000);
    return () => window.clearInterval(t);
  }, []);

  // Persist the session (debounced) and flush on unload.
  useEffect(() => {
    dirty.current = true;
  }, [windows, theme, wallpaper, notepadPath]);

  useEffect(() => {
    const flush = () => {
      if (!dirty.current) return;
      dirty.current = false;
      saveSession(uid, {
        theme,
        wallpaper,
        notepadPath,
        windows: windows.map(({ app, x, y, width, height, z }) => ({ app, x, y, width, height, z })),
      });
    };
    const t = window.setInterval(flush, 800);
    window.addEventListener("beforeunload", flush);
    const onHide = () => flush();
    document.addEventListener("visibilitychange", onHide);
    return () => {
      flush();
      window.clearInterval(t);
      window.removeEventListener("beforeunload", flush);
      document.removeEventListener("visibilitychange", onHide);
    };
  }, [uid, windows, theme, wallpaper, notepadPath]);

  const nextZ = useCallback(() => {
    zRef.current += 1;
    return zRef.current;
  }, []);

  const openApp = useCallback(
    (app: DesktopAppId) => {
      setStartOpen(false);
      setWindows((prev) => {
        const existing = prev.find((w) => w.app === app);
        if (existing) {
          const z = nextZ();
          return prev.map((w) => (w.app === app ? { ...w, z, minimized: false } : w));
        }
        const count = prev.length;
        const vw = window.innerWidth;
        const vh = window.innerHeight;
        const width = Math.min(vw - 24, app === "files" ? 760 : 640);
        const height = Math.min(vh - 100, app === "files" ? 480 : 440);
        const x = clamp(60 + count * 28, 8, Math.max(8, vw - width - 8));
        const y = clamp(40 + count * 24, 8, Math.max(8, vh - height - 60));
        const id = nextId.current++;
        return [...prev, { id, app, x, y, width, height, z: nextZ(), minimized: false }];
      });
    },
    [nextZ],
  );

  const closeWindow = (id: number) => setWindows((prev) => prev.filter((w) => w.id !== id));
  const focusWindow = (id: number) => {
    const z = nextZ();
    setWindows((prev) => prev.map((w) => (w.id === id ? { ...w, z, minimized: false } : w)));
  };
  const minimizeWindow = (id: number) =>
    setWindows((prev) => prev.map((w) => (w.id === id ? { ...w, minimized: true } : w)));

  const moveWindow = (id: number, x: number, y: number) =>
    setWindows((prev) => prev.map((w) => (w.id === id ? { ...w, x, y } : w)));
  const resizeWindow = (id: number, width: number, height: number) =>
    setWindows((prev) => prev.map((w) => (w.id === id ? { ...w, width, height } : w)));

  const switchOs = () => {
    setSwitching(true);
    // Session is already persisted by the flush loop; save immediately too.
    saveSession(uid, {
      theme,
      wallpaper,
      notepadPath,
      windows: windows.map(({ app, x, y, width, height, z }) => ({ app, x, y, width, height, z })),
    });
    navigate("/boot-center");
  };

  if (configured && !ready) {
    return <div className="desktop-shell loading" aria-busy="true"><p className="muted">Loading…</p></div>;
  }
  if (configured && !user) {
    return (
      <div className="desktop-shell loading">
        <p className="muted">You need to sign in to use Cloudex OS.</p>
        <Link className="btn btn-primary" to="/login">Sign in</Link>
      </div>
    );
  }

  const visible = windows.filter((w) => !w.minimized).sort((a, b) => a.z - b.z);

  return (
    <div className={`desktop-shell wallpaper-${wallpaper}`} data-theme={theme}>
      <div className="desktop-icons">
        {APP_ORDER.map((app) => (
          <button
            key={app}
            className="desktop-icon"
            type="button"
            onDoubleClick={() => openApp(app)}
            onClick={(e) => {
              if (e.detail === 2) return;
              // Single tap on touch devices opens too; double-click on desktop.
              if (window.matchMedia("(pointer: coarse)").matches) openApp(app);
            }}
          >
            <span className="desktop-icon-art" aria-hidden="true">{APP_META[app].icon}</span>
            <span className="desktop-icon-label">
              {app === "files" ? "Files" : APP_META[app].title.split(" — ")[0]}
            </span>
          </button>
        ))}
      </div>

      {visible.map((w) => (
        <WindowFrame
          key={w.id}
          win={w}
          title={APP_META[w.app].title}
          onFocus={() => focusWindow(w.id)}
          onClose={() => closeWindow(w.id)}
          onMinimize={() => minimizeWindow(w.id)}
          onMove={(x, y) => moveWindow(w.id, x, y)}
          onResize={(width, height) => resizeWindow(w.id, width, height)}
        >
          {w.app === "files" ? (
            <FileManagerApp uid={uid} onOpenText={(p) => { setNotepadPath(p); openApp("notepad"); }} />
          ) : w.app === "notepad" ? (
            <NotepadApp uid={uid} path={notepadPath} onPathChange={setNotepadPath} />
          ) : w.app === "storage" ? (
            <StorageManagerApp uid={uid} />
          ) : w.app === "settings" ? (
            <SettingsApp
              uid={uid}
              theme={theme}
              wallpaper={wallpaper}
              onTheme={(t) => {
                setTheme(t);
                applyTheme(t);
              }}
              onWallpaper={setWallpaper}
              onOpenStorage={() => openApp("storage")}
            />
          ) : (
            <BrowserApp />
          )}
        </WindowFrame>
      ))}

      {startOpen ? (
        <div className="start-menu" role="menu" aria-label="Start menu">
          <div className="start-menu-apps">
            {APP_ORDER.map((app) => (
              <button key={app} type="button" role="menuitem" onClick={() => openApp(app)}>
                <span aria-hidden="true">{APP_META[app].icon}</span>
                {app === "files" ? "Files" : APP_META[app].title.split(" — ")[0]}
              </button>
            ))}
          </div>
          <div className="start-menu-footer">
            <button type="button" role="menuitem" onClick={switchOs} disabled={switching}>
              ⇄ Switch operating system
            </button>
            {configured ? (
              <button type="button" role="menuitem" onClick={() => void signOut()}>
                ⏻ Sign out
              </button>
            ) : null}
          </div>
        </div>
      ) : null}

      <div className="taskbar">
        <button
          className={`taskbar-start ${startOpen ? "open" : ""}`}
          type="button"
          aria-expanded={startOpen}
          aria-label="Start"
          onClick={() => setStartOpen((o) => !o)}
        >
          <span className="brand-mark small" aria-hidden="true" />
          Start
        </button>
        <div className="taskbar-apps">
          {windows.map((w) => (
            <button
              key={w.id}
              type="button"
              className={`taskbar-app ${w.minimized ? "min" : ""}`}
              onClick={() => (w.minimized ? focusWindow(w.id) : minimizeWindow(w.id))}
              title={APP_META[w.app].title}
            >
              <span aria-hidden="true">{APP_META[w.app].icon}</span>
              <span className="taskbar-app-label">
                {APP_META[w.app].title.split(" — ")[0]}
              </span>
            </button>
          ))}
        </div>
        <div className="taskbar-clock" aria-label="Clock">
          <span>{clock.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}</span>
          <span className="muted xsmall">{clock.toLocaleDateString()}</span>
        </div>
      </div>
    </div>
  );
}

function WindowFrame({
  win,
  title,
  children,
  onFocus,
  onClose,
  onMinimize,
  onMove,
  onResize,
}: {
  win: WinState;
  title: string;
  children: React.ReactNode;
  onFocus: () => void;
  onClose: () => void;
  onMinimize: () => void;
  onMove: (x: number, y: number) => void;
  onResize: (width: number, height: number) => void;
}): JSX.Element {
  const drag = useRef<{ mode: "move" | "resize"; x: number; y: number; w: number; h: number } | null>(null);

  const onPointerDown = (mode: "move" | "resize") => (e: React.PointerEvent) => {
    if (e.button !== 0) return;
    e.preventDefault();
    onFocus();
    drag.current = { mode, x: e.clientX, y: e.clientY, w: win.width, h: win.height };
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
  };
  const onPointerMove = (e: React.PointerEvent) => {
    const d = drag.current;
    if (!d) return;
    const dx = e.clientX - d.x;
    const dy = e.clientY - d.y;
    if (d.mode === "move") {
      const vw = window.innerWidth;
      const vh = window.innerHeight - 48; // taskbar
      onMove(clamp(win.x + dx, -win.width + 80, vw - 80), clamp(win.y + dy, 0, vh - 32));
    } else {
      onResize(clamp(d.w + dx, 320, window.innerWidth - win.x), clamp(d.h + dy, 200, window.innerHeight - win.y - 48));
    }
  };
  const onPointerUp = () => {
    drag.current = null;
  };

  return (
    <section
      className={`window ${win.minimized ? "hidden" : ""}`}
      style={{ left: win.x, top: win.y, width: win.width, height: win.height, zIndex: win.z }}
      onPointerDown={onFocus}
      aria-label={title}
    >
      <header
        className="window-title"
        onPointerDown={onPointerDown("move")}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onDoubleClick={onMinimize}
      >
        <span className="window-title-text">{title}</span>
        <span className="window-controls">
          <button type="button" onClick={onMinimize} title="Minimize" aria-label="Minimize">–</button>
          <button type="button" onClick={onClose} title="Close" aria-label="Close">✕</button>
        </span>
      </header>
      <div className="window-body">{children}</div>
      <span
        className="window-resize"
        onPointerDown={onPointerDown("resize")}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        aria-hidden="true"
      />
    </section>
  );
}
