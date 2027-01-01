/**
 * CloudexDesktop — the Cloudex OS desktop environment.
 *
 * Central window manager (every app uses it, none implements its own):
 *   - drag by title bar, 8-direction edge/corner resize
 *   - minimize / maximize / restore / close, each on first click
 *   - double-click title bar → maximize/restore
 *   - snap left, snap right, maximize (keyboard + title-bar drag)
 *   - z-order + focus, taskbar running/active indicators
 *   - windows always stay within the visible desktop
 * The session (theme, wallpaper, open windows) persists per account and is
 * restored on return — including across an OS switch to Windows 7 and back.
 *
 * Apps load lazily on launch (code splitting) — the desktop's first paint
 * carries only the shell.
 */
import { lazy, Suspense, useCallback, useEffect, useRef, useState } from "react";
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
// Apps load on launch, not at desktop start: the File Manager + Storage
// Manager pull the multi-provider storage layer (Firebase Firestore client
// included) — none of that belongs in the desktop's first paint.
const FileManagerApp = lazy(() => import("./apps/FileManagerApp").then((m) => ({ default: m.FileManagerApp })));
const NotepadApp = lazy(() => import("./apps/NotepadApp").then((m) => ({ default: m.NotepadApp })));
const SettingsApp = lazy(() => import("./apps/SettingsApp").then((m) => ({ default: m.SettingsApp })));
const StorageManagerApp = lazy(() => import("./apps/StorageManagerApp").then((m) => ({ default: m.StorageManagerApp })));
const BrowserApp = lazy(() => import("./apps/BrowserApp").then((m) => ({ default: m.BrowserApp })));

function AppLoading(): JSX.Element {
  return (
    <div className="app-loading" role="status" aria-label="Loading application">
      <span className="route-loading-spinner" aria-hidden="true" />
    </div>
  );
}

export type SnapSide = "left" | "right";

interface WinState extends DesktopWindowLayout {
  id: number;
  minimized: boolean;
  maximized: boolean;
  snapped: SnapSide | null;
}

const APP_META: Record<DesktopAppId, { title: string; icon: string }> = {
  files: { title: "Files — all storage", icon: "📁" },
  notepad: { title: "Notepad", icon: "📝" },
  settings: { title: "Settings", icon: "⚙" },
  browser: { title: "Browser", icon: "🌐" },
  storage: { title: "Storage Manager", icon: "🗄" },
};

const APP_ORDER: DesktopAppId[] = ["files", "notepad", "browser", "storage", "settings"];

/** Taskbar geometry — matches styles.css (.taskbar bottom:10, height:48). */
const TASKBAR_SPACE = 60;
const MIN_WIDTH = 320;
const MIN_HEIGHT = 200;

interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

function clamp(n: number, min: number, max: number): number {
  return Math.min(Math.max(n, min), max);
}

/** The working area windows may occupy (viewport minus the taskbar strip). */
function desktopArea(): Rect {
  return {
    x: 0,
    y: 0,
    width: window.innerWidth,
    height: Math.max(240, window.innerHeight - TASKBAR_SPACE),
  };
}

/** Keep a window's title bar reachable and its bulk on screen. */
function clampToDesktop(r: Rect): Rect {
  const area = desktopArea();
  return {
    x: clamp(r.x, -r.width + 96, Math.max(0, area.width - 96)),
    y: clamp(r.y, 0, Math.max(0, area.height - 40)),
    width: clamp(r.width, MIN_WIDTH, area.width),
    height: clamp(r.height, MIN_HEIGHT, area.height),
  };
}

export function CloudexDesktop(): JSX.Element {
  const { user, ready, configured } = useAuth();
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const uid = uidOf(user);

  const [windows, setWindows] = useState<WinState[]>([]);
  const [focusedId, setFocusedId] = useState<number | null>(null);
  const zRef = useRef(10);
  const [theme, setTheme] = useState<ThemeName>("light");
  const [wallpaper, setWallpaper] = useState("aurora");
  const [notepadPath, setNotepadPath] = useState<string | null>(null);
  const [startOpen, setStartOpen] = useState(false);
  const [clock, setClock] = useState(() => new Date());
  const [switching, setSwitching] = useState(false);
  const nextId = useRef(1);
  const dirty = useRef(false);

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
          setFocusedId(existing.id);
          return prev.map((w) => (w.app === app ? { ...w, z, minimized: false } : w));
        }
        const count = prev.length;
        const area = desktopArea();
        const width = Math.min(area.width - 24, app === "files" ? 760 : 640);
        const height = Math.min(area.height - 24, app === "files" ? 480 : 440);
        const x = clamp(60 + count * 28, 8, Math.max(8, area.width - width - 8));
        const y = clamp(40 + count * 24, 8, Math.max(8, area.height - height - 24));
        const id = nextId.current++;
        setFocusedId(id);
        return [...prev, { id, app, x, y, width, height, z: nextZ(), minimized: false, maximized: false, snapped: null }];
      });
    },
    [nextZ],
  );

  const closeWindow = useCallback((id: number) => {
    setWindows((prev) => {
      const next = prev.filter((w) => w.id !== id);
      setFocusedId((cur) => {
        if (cur !== id) return cur;
        const top = [...next].filter((w) => !w.minimized).sort((a, b) => b.z - a.z)[0];
        return top ? top.id : null;
      });
      return next;
    });
  }, []);

  const focusWindow = useCallback(
    (id: number) => {
      const z = nextZ();
      setWindows((prev) => prev.map((w) => (w.id === id ? { ...w, z, minimized: false } : w)));
      setFocusedId(id);
    },
    [nextZ],
  );

  const minimizeWindow = useCallback((id: number) => {
    setWindows((prev) => {
      const next = prev.map((w) => (w.id === id ? { ...w, minimized: true } : w));
      setFocusedId((cur) => {
        if (cur !== id) return cur;
        const top = [...next].filter((w) => !w.minimized).sort((a, b) => b.z - a.z)[0];
        return top ? top.id : null;
      });
      return next;
    });
  }, []);

  /** Un-maximize / un-snap: raw geometry moves again. */
  const restoreWindow = useCallback((id: number) => {
    setWindows((prev) => prev.map((w) => (w.id === id ? { ...w, maximized: false, snapped: null } : w)));
  }, []);

  const toggleMaximize = useCallback((id: number) => {
    setWindows((prev) =>
      prev.map((w) => (w.id === id ? { ...w, maximized: !w.maximized, snapped: w.maximized ? w.snapped : null } : w)),
    );
  }, []);

  const snapWindow = useCallback((id: number, side: SnapSide) => {
    setWindows((prev) =>
      prev.map((w) =>
        w.id === id
          ? { ...w, snapped: w.snapped === side && !w.maximized ? null : side, maximized: false }
          : w,
      ),
    );
  }, []);

  const moveWindow = useCallback((id: number, x: number, y: number) => {
    setWindows((prev) =>
      prev.map((w) =>
        w.id === id ? { ...w, ...clampToDesktop({ x, y, width: w.width, height: w.height }) } : w,
      ),
    );
  }, []);

  const resizeWindowTo = useCallback((id: number, rect: Rect) => {
    setWindows((prev) => prev.map((w) => (w.id === id ? { ...w, ...clampToDesktop(rect) } : w)));
  }, []);

  /** Alt+Tab: focus the next window in z order. */
  const cycleFocus = useCallback(() => {
    setWindows((prev) => {
      const candidates = prev.filter((w) => !w.minimized);
      if (candidates.length < 2) return prev;
      const sorted = [...candidates].sort((a, b) => b.z - a.z);
      const target = sorted[1]; // second-topmost becomes focused
      const z = nextZ();
      setFocusedId(target.id);
      return prev.map((w) => (w.id === target.id ? { ...w, z } : w));
    });
  }, [nextZ]);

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
        maximized: false,
        snapped: null,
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

  // Desktop keyboard shortcuts (window manager level).
  // Note: these fire while the desktop document has focus. Clicks inside a
  // cross-origin iframe (e.g. the Browser app's page view) give that iframe
  // keyboard focus, where no parent listener can see keys — the same platform
  // limit every web desktop has. Clicking any window chrome restores focus.
  useEffect(() => {
    let metaAlone = false;
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const typing =
        !!target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.tagName === "SELECT" ||
          target.isContentEditable);
      if (e.key === "Meta" && !e.repeat) metaAlone = true;
      if (e.key !== "Meta") metaAlone = false;

      // Window-manager shortcuts are OS-level: they work even while typing in
      // an app (Alt+F4, Alt+Tab and Win+arrows must not be eaten by a focused
      // textarea or input).
      if (e.altKey && e.key === "F4") {
        e.preventDefault();
        if (focusedId !== null) closeWindow(focusedId);
        return;
      }
      if (e.altKey && e.key === "Tab") {
        e.preventDefault();
        cycleFocus();
        return;
      }
      if (e.metaKey && focusedId !== null) {
        if (e.key === "ArrowLeft") {
          e.preventDefault();
          snapWindow(focusedId, "left");
          return;
        }
        if (e.key === "ArrowRight") {
          e.preventDefault();
          snapWindow(focusedId, "right");
          return;
        }
        if (e.key === "ArrowUp") {
          e.preventDefault();
          toggleMaximize(focusedId);
          return;
        }
        if (e.key === "ArrowDown") {
          e.preventDefault();
          restoreWindow(focusedId);
          return;
        }
      }
      if (typing) return;
    };
    const onKeyUp = (e: KeyboardEvent) => {
      if (e.key === "Meta" && metaAlone) {
        metaAlone = false;
        setStartOpen((o) => !o);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("keyup", onKeyUp);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("keyup", onKeyUp);
    };
  }, [focusedId, closeWindow, cycleFocus, snapWindow, toggleMaximize, restoreWindow]);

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
  const focused = windows.find((w) => w.id === focusedId && !w.minimized) ?? null;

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
          focused={w.id === focusedId}
          title={APP_META[w.app].title}
          onFocus={() => focusWindow(w.id)}
          onClose={() => closeWindow(w.id)}
          onMinimize={() => minimizeWindow(w.id)}
          onToggleMaximize={() => toggleMaximize(w.id)}
          onMove={(x, y) => moveWindow(w.id, x, y)}
          onRestoreGeometry={(rect) => {
            // Dragging a maximized/snapped window restores it under the pointer.
            restoreWindow(w.id);
            setWindows((prev) => prev.map((w2) => (w2.id === w.id ? { ...w2, ...clampToDesktop(rect) } : w2)));
          }}
          onResize={(rect) => resizeWindowTo(w.id, rect)}
        >
          {w.app === "files" ? (
            <Suspense fallback={<AppLoading />}>
              <FileManagerApp uid={uid} onOpenText={(p) => { setNotepadPath(p); openApp("notepad"); }} />
            </Suspense>
          ) : w.app === "notepad" ? (
            <Suspense fallback={<AppLoading />}>
              <NotepadApp uid={uid} path={notepadPath} onPathChange={setNotepadPath} />
            </Suspense>
          ) : w.app === "storage" ? (
            <Suspense fallback={<AppLoading />}>
              <StorageManagerApp uid={uid} />
            </Suspense>
          ) : w.app === "settings" ? (
            <Suspense fallback={<AppLoading />}>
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
            </Suspense>
          ) : (
            <Suspense fallback={<AppLoading />}>
              <BrowserApp />
            </Suspense>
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
          {windows.map((w) => {
            const active = focused !== null && w.id === focused.id;
            return (
              <button
                key={w.id}
                type="button"
                className={`taskbar-app ${w.minimized ? "min" : "running"} ${active ? "active" : ""}`}
                onClick={() =>
                  w.minimized || !active
                    ? focusWindow(w.id)
                    : minimizeWindow(w.id) /* clicking the active window's button minimizes it */
                }
                title={APP_META[w.app].title}
                aria-pressed={active}
              >
                <span aria-hidden="true">{APP_META[w.app].icon}</span>
                <span className="taskbar-app-label">
                  {APP_META[w.app].title.split(" — ")[0]}
                </span>
                <span className="taskbar-indicator" aria-hidden="true" />
              </button>
            );
          })}
        </div>
        <div className="taskbar-clock" aria-label="Clock">
          <span>{clock.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}</span>
          <span className="muted xsmall">{clock.toLocaleDateString()}</span>
        </div>
      </div>
    </div>
  );
}

const RESIZE_HANDLES: Array<{ dir: string; style: React.CSSProperties }> = [
  { dir: "n", style: { top: -3, left: 8, right: 8, height: 6, cursor: "ns-resize" } },
  { dir: "s", style: { bottom: -3, left: 8, right: 8, height: 6, cursor: "ns-resize" } },
  { dir: "w", style: { left: -3, top: 8, bottom: 8, width: 6, cursor: "ew-resize" } },
  { dir: "e", style: { right: -3, top: 8, bottom: 8, width: 6, cursor: "ew-resize" } },
  { dir: "nw", style: { top: -3, left: -3, width: 12, height: 12, cursor: "nwse-resize" } },
  { dir: "ne", style: { top: -3, right: -3, width: 12, height: 12, cursor: "nesw-resize" } },
  { dir: "sw", style: { bottom: -3, left: -3, width: 12, height: 12, cursor: "nesw-resize" } },
  { dir: "se", style: { bottom: -3, right: -3, width: 12, height: 12, cursor: "nwse-resize" } },
];

function WindowFrame({
  win,
  focused,
  title,
  children,
  onFocus,
  onClose,
  onMinimize,
  onToggleMaximize,
  onMove,
  onRestoreGeometry,
  onResize,
}: {
  win: WinState;
  focused: boolean;
  title: string;
  children: React.ReactNode;
  onFocus: () => void;
  onClose: () => void;
  onMinimize: () => void;
  onToggleMaximize: () => void;
  onMove: (x: number, y: number) => void;
  onRestoreGeometry: (rect: Rect) => void;
  onResize: (rect: Rect) => void;
}): JSX.Element {
  const drag = useRef<{
    mode: "move" | `resize:${string}`;
    px: number;
    py: number;
    rect: Rect;
    /** Pinned (maximized/snapped) window: restore-to-drag on real movement. */
    restorePending?: boolean;
  } | null>(null);
  const [interacting, setInteracting] = useState(false);

  const area = desktopArea();
  // The geometry actually rendered: snapped/maximized override the raw rect.
  const shown: Rect = win.maximized
    ? area
    : win.snapped === "left"
      ? { x: 0, y: 0, width: Math.round(area.width / 2), height: area.height }
      : win.snapped === "right"
        ? { x: Math.round(area.width / 2), y: 0, width: Math.round(area.width / 2), height: area.height }
        : { x: win.x, y: win.y, width: win.width, height: win.height };

  const onTitlePointerDown = (e: React.PointerEvent) => {
    if (e.button !== 0) return;
    // Buttons handle their own events and never start a drag.
    if ((e.target as HTMLElement).closest(".window-controls")) return;
    e.preventDefault();
    onFocus();
    const wasPinned = win.maximized || !!win.snapped;
    const start: Rect = wasPinned
      ? {
          // Restore-to-drag: the window resumes its raw size under the cursor.
          x: e.clientX - (win.snapped === "right" ? 0.75 : 0.25) * win.width,
          y: Math.max(0, e.clientY - 18),
          width: win.width,
          height: win.height,
        }
      : { x: win.x, y: win.y, width: win.width, height: win.height };
    // The restore itself waits for real drag movement — a plain click or
    // double-click on a pinned title bar must never move the window.
    drag.current = { mode: "move", px: e.clientX, py: e.clientY, rect: start, restorePending: wasPinned };
    setInteracting(true);
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
  };

  const onResizePointerDown = (dir: string) => (e: React.PointerEvent) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    onFocus();
    drag.current = { mode: `resize:${dir}`, px: e.clientX, py: e.clientY, rect: { ...shown } };
    setInteracting(true);
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
  };

  const onPointerMove = (e: React.PointerEvent) => {
    const d = drag.current;
    if (!d) return;
    const dx = e.clientX - d.px;
    const dy = e.clientY - d.py;
    if (d.mode === "move") {
      if (d.restorePending) {
        // Drag intent = a few px of movement. Until then a click/dblclick on
        // a pinned (maximized/snapped) window does nothing.
        if (Math.abs(dx) < 4 && Math.abs(dy) < 4) return;
        d.restorePending = false;
        onRestoreGeometry(d.rect);
      }
      onMove(d.rect.x + dx, d.rect.y + dy);
      return;
    }
    const dir = d.mode.slice("resize:".length);
    let { x, y, width, height } = d.rect;
    if (dir.includes("e")) width = d.rect.width + dx;
    if (dir.includes("s")) height = d.rect.height + dy;
    if (dir.includes("w")) {
      width = d.rect.width - dx;
      x = d.rect.x + dx;
    }
    if (dir.includes("n")) {
      height = d.rect.height - dy;
      y = d.rect.y + dy;
    }
    if (width < MIN_WIDTH && dir.includes("w")) x = d.rect.x + d.rect.width - MIN_WIDTH;
    if (height < MIN_HEIGHT && dir.includes("n")) y = d.rect.y + d.rect.height - MIN_HEIGHT;
    onResize({ x, y, width: Math.max(MIN_WIDTH, width), height: Math.max(MIN_HEIGHT, height) });
  };

  const onPointerUp = () => {
    drag.current = null;
    setInteracting(false);
  };

  return (
    <section
      className={`window ${win.maximized ? "maximized" : ""} ${win.snapped ? `snapped-${win.snapped}` : ""} ${focused ? "focused" : ""} ${interacting ? "dragging" : ""}`}
      style={{ left: shown.x, top: shown.y, width: shown.width, height: shown.height, zIndex: win.z }}
      onPointerDown={onFocus}
      aria-label={title}
    >
      <header
        className="window-title"
        onPointerDown={onTitlePointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onDoubleClick={(e) => {
          // Double-click the title bar → maximize / restore (not the buttons).
          if ((e.target as HTMLElement).closest(".window-controls")) return;
          onToggleMaximize();
        }}
      >
        <span className="window-title-text">{title}</span>
        {/* Buttons stop pointerdown so a click never becomes a drag. */}
        <span className="window-controls" onPointerDown={(e) => e.stopPropagation()}>
          <button type="button" onClick={onMinimize} title="Minimize" aria-label="Minimize">–</button>
          <button
            type="button"
            onClick={onToggleMaximize}
            title={win.maximized || win.snapped ? "Restore" : "Maximize"}
            aria-label={win.maximized || win.snapped ? "Restore" : "Maximize"}
          >
            {win.maximized || win.snapped ? "❐" : "□"}
          </button>
          <button type="button" onClick={onClose} title="Close" aria-label="Close">✕</button>
        </span>
      </header>
      <div className="window-body">{children}</div>
      {!win.maximized
        ? RESIZE_HANDLES.map((h) => (
            <span
              key={h.dir}
              className="window-resize-handle"
              data-dir={h.dir}
              style={{ position: "absolute", ...h.style }}
              onPointerDown={onResizePointerDown(h.dir)}
              onPointerMove={onPointerMove}
              onPointerUp={onPointerUp}
              aria-hidden="true"
            />
          ))
        : null}
    </section>
  );
}
