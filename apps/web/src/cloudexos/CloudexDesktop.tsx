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
 *
 * Shell (Windows 11-inspired, original Cloudex assets):
 *   - Start menu with search over apps AND files, pinned + all apps,
 *     recommended (recent files), profile and power (lock / sign out /
 *     restart / shut down)
 *   - centred taskbar with pinned + running apps, indicators, right-click
 *     app menus, system tray, quick settings, notification center
 *   - Task View with virtual desktops (create / rename / switch / move)
 *   - desktop icon grid with drag-to-reposition (persisted), context menu
 *   - lock screen; every control works — nothing is decorative
 *
 * The session (theme, wallpaper, open windows, virtual desktops) persists
 * per account. Apps load lazily on launch through the app registry.
 */
import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import { signOut, useAuth } from "../lib/firebase";
import { uidOf } from "../lib/account";
import {
  type DesktopWindowLayout,
  applyTheme,
  loadSession,
  saveSession,
} from "./session";
import { saveLastUsedOs } from "./prefs";
import { APP_COMPONENTS, APPS, appName, searchApps } from "./appRegistry";
import type { DesktopAppId } from "./fileFormats";
import { defaultAppForName } from "./fileFormats";
import { openFile as shellOpenFile, setLaunchHandler } from "./shellApi";
import { setSettingsUid, useDesktopSettings } from "./desktopSettings";
import { useNotifications, dismissNotification, clearNotifications, notify } from "./notifications";
import { FileDialogHost } from "./fileDialogs";
import { AppIcon, TaskbarAppIcon } from "./shellIcons";
import { walkSharedTree, createSharedFolder } from "../shared/storage/sharedStore";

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
  /** File this window was launched with (file association). */
  openPath: string | null;
  /** Virtual desktop this window lives on. */
  desktopId: number;
}

interface VirtualDesktop {
  id: number;
  name: string;
}

/** Taskbar geometry — matches styles.css (.taskbar bottom:10, height:48). */
const TASKBAR_SPACE = 60;
const MIN_WIDTH = 320;
const MIN_HEIGHT = 200;

/** Default desktop icon set (left column order). */
const DEFAULT_DESKTOP_ICONS: DesktopAppId[] = [
  "files", "browser", "writer", "sheets", "slides", "pdfreader", "pdftools",
  "photos", "video", "music", "paint", "notepad", "calculator", "terminal",
  "codeeditor", "archive", "calendar", "clock", "weather", "appstore",
  "settings", "storage", "taskmanager",
];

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

/** Recently opened files (Start menu → Recommended). */
function pushRecent(uid: string, path: string): void {
  try {
    const key = `cloudex.recent.${uid}.v1`;
    const list = JSON.parse(localStorage.getItem(key) ?? "[]") as string[];
    const next = [path, ...list.filter((p) => p !== path)].slice(0, 12);
    localStorage.setItem(key, JSON.stringify(next));
  } catch {
    // ignore
  }
}

export function CloudexDesktop(): JSX.Element {
  const { user, ready, configured } = useAuth();
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const uid = uidOf(user);
  const settings = useDesktopSettings();

  const [windows, setWindows] = useState<WinState[]>([]);
  const [focusedId, setFocusedId] = useState<number | null>(null);
  const zRef = useRef(10);
  const [startOpen, setStartOpen] = useState(false);
  const [startQuery, setStartQuery] = useState("");
  const [quickOpen, setQuickOpen] = useState(false);
  const [notifOpen, setNotifOpen] = useState(false);
  const [taskViewOpen, setTaskViewOpen] = useState(false);
  const [locked, setLocked] = useState(false);
  const [clock, setClock] = useState(() => new Date());
  const [switching, setSwitching] = useState(false);
  const nextId = useRef(1);
  const dirty = useRef(false);
  const notifications = useNotifications();

  // Virtual desktops.
  const [desktops, setDesktops] = useState<VirtualDesktop[]>([{ id: 1, name: "Desktop 1" }]);
  const [activeDesktop, setActiveDesktop] = useState(1);

  // Desktop icon positions (per account, persisted).
  const [iconPositions, setIconPositions] = useState<Record<string, { x: number; y: number }>>({});
  const [desktopMenu, setDesktopMenu] = useState<{ x: number; y: number } | null>(null);
  const [taskbarMenu, setTaskbarMenu] = useState<{ x: number; y: number; win: WinState } | null>(null);
  const iconDrag = useRef<{ app: DesktopAppId; startX: number; startY: number } | null>(null);

  const nextZ = useCallback(() => {
    zRef.current += 1;
    return zRef.current;
  }, []);

  const openApp = useCallback(
    (app: DesktopAppId, openPath: string | null = null) => {
      setStartOpen(false);
      setTaskViewOpen(false);
      if (openPath) pushRecent(uid, openPath);
      setWindows((prev) => {
        // Single instance per app: launching again focuses it — unless a file
        // is being opened that differs from the window's current file.
        const existing = prev.find((w) => w.app === app);
        if (existing && (!openPath || existing.openPath === openPath)) {
          const z = nextZ();
          setFocusedId(existing.id);
          return prev.map((w) => (w.id === existing.id ? { ...w, z, minimized: false, openPath } : w));
        }
        if (existing && openPath) {
          // A different file in the same app replaces the window's file.
          const z = nextZ();
          setFocusedId(existing.id);
          return prev.map((w) => (w.id === existing.id ? { ...w, z, minimized: false, openPath } : w));
        }
        const meta = APPS.find((a) => a.id === app);
        const count = prev.length;
        const area = desktopArea();
        const width = Math.min(area.width - 24, meta?.width ?? 640);
        const height = Math.min(area.height - 24, meta?.height ?? 440);
        const x = clamp(60 + count * 28, 8, Math.max(8, area.width - width - 8));
        const y = clamp(40 + count * 24, 8, Math.max(8, area.height - height - 24));
        const id = nextId.current++;
        setFocusedId(id);
        return [
          ...prev,
          { id, app, x, y, width, height, z: nextZ(), minimized: false, maximized: false, snapped: null, openPath, desktopId: activeDesktop },
        ];
      });
    },
    [nextZ, uid, activeDesktop],
  );

  // The shell API: apps and the File Explorer launch through this handler.
  // A path without an app goes to the format registry's default app; folders
  // (trailing "/") always open the File Explorer.
  useEffect(() => {
    setLaunchHandler((app, openPath) => {
      if (openPath && openPath.endsWith("/")) {
        openApp("files", openPath);
        return;
      }
      if (openPath) {
        pushRecent(uid, openPath);
        openApp(app ?? defaultAppForName(openPath), openPath);
        return;
      }
      openApp(app ?? "files", null);
    });
    return () => setLaunchHandler(null);
  }, [openApp, uid]);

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
      const candidates = prev.filter((w) => !w.minimized && w.desktopId === activeDesktop);
      if (candidates.length < 2) return prev;
      const sorted = [...candidates].sort((a, b) => b.z - a.z);
      const target = sorted[1]; // second-topmost becomes focused
      const z = nextZ();
      setFocusedId(target.id);
      return prev.map((w) => (w.id === target.id ? { ...w, z } : w));
    });
  }, [nextZ, activeDesktop]);

  const switchDesktop = useCallback((direction: -1 | 1) => {
    setActiveDesktop((cur) => {
      const idx = desktops.findIndex((d) => d.id === cur);
      const next = desktops[idx + direction];
      return next ? next.id : cur;
    });
  }, [desktops]);

  // Restore the session.
  useEffect(() => {
    const session = loadSession(uid);
    saveLastUsedOs(uid, "cloudex-os");
    applyTheme(session.theme);
    setSettingsUid(uid);
    setWindows(
      session.windows.map((w) => ({
        app: w.app,
        x: w.x,
        y: w.y,
        width: w.width,
        height: w.height,
        z: w.z,
        id: nextId.current++,
        minimized: false,
        maximized: false,
        snapped: null,
        openPath: w.openPath ?? null,
        desktopId: w.desktopId ?? 1,
      })),
    );
    zRef.current = Math.max(10, ...session.windows.map((w) => w.z || 0));
    try {
      const stored = JSON.parse(localStorage.getItem(`cloudex.desktops.${uid}.v1`) ?? "null") as { desktops?: VirtualDesktop[]; active?: number } | null;
      if (stored?.desktops?.length) setDesktops(stored.desktops);
      if (stored?.active) setActiveDesktop(stored.active);
      const positions = JSON.parse(localStorage.getItem(`cloudex.icons.${uid}.v1`) ?? "null") as Record<string, { x: number; y: number }> | null;
      if (positions) setIconPositions(positions);
    } catch {
      // fresh start
    }
    // ?app=… opens that app on arrival (from the Boot Center).
    const appParam = params.get("app");
    if (appParam) {
      const known = APPS.find((a) => a.id === appParam);
      if (known) openApp(known.id);
    }
    // The Google OAuth callback lands on /os?gdrive=connected|error|expired —
    // open the Storage Manager so the user sees the real result.
    if (params.get("gdrive")) openApp("storage");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [uid]);

  // Clock.
  useEffect(() => {
    const t = window.setInterval(() => setClock(new Date()), 10_000);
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
      if (e.ctrlKey && e.metaKey && (e.key === "ArrowLeft" || e.key === "ArrowRight")) {
        e.preventDefault();
        switchDesktop(e.key === "ArrowLeft" ? -1 : 1);
        return;
      }
      if (e.key === "Escape") {
        setStartOpen(false);
        setQuickOpen(false);
        setNotifOpen(false);
        setTaskViewOpen(false);
        setDesktopMenu(null);
        setTaskbarMenu(null);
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
  }, [focusedId, closeWindow, cycleFocus, snapWindow, toggleMaximize, restoreWindow, switchDesktop]);

  // Persist the session (debounced) and flush on unload.
  useEffect(() => {
    dirty.current = true;
  }, [windows, settings.theme, settings.wallpaper]);

  useEffect(() => {
    const flush = () => {
      if (!dirty.current) return;
      dirty.current = false;
      saveSession(uid, {
        theme: settings.theme,
        wallpaper: settings.wallpaper,
        notepadPath: null,
        windows: windows.map(({ app, x, y, width, height, z, openPath, desktopId }) => ({
          app, x, y, width, height, z, openPath: openPath ?? undefined, desktopId,
        })),
      });
      try {
        localStorage.setItem(
          `cloudex.desktops.${uid}.v1`,
          JSON.stringify({ desktops, active: activeDesktop }),
        );
        localStorage.setItem(`cloudex.icons.${uid}.v1`, JSON.stringify(iconPositions));
      } catch {
        // ignore
      }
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
  }, [uid, windows, settings.theme, settings.wallpaper, desktops, activeDesktop, iconPositions]);

  // Start-menu file search.
  const [fileHits, setFileHits] = useState<string[]>([]);
  useEffect(() => {
    if (!startQuery.trim() || !configured) {
      setFileHits([]);
      return;
    }
    let alive = true;
    const t = window.setTimeout(() => {
      void (async () => {
        try {
          const hits: string[] = [];
          await walkSharedTree(uid, "", (relPath, entry) => {
            if (hits.length < 8 && entry.kind === "file" && entry.name.toLowerCase().includes(startQuery.toLowerCase())) {
              hits.push(relPath);
            }
          });
          if (alive) setFileHits(hits);
        } catch {
          if (alive) setFileHits([]);
        }
      })();
    }, 220);
    return () => {
      alive = false;
      window.clearTimeout(t);
    };
  }, [startQuery, uid, configured]);

  const switchOs = () => {
    setSwitching(true);
    navigate("/boot-center");
  };

  const shutdown = async () => {
    await signOut();
    navigate("/");
  };

  // Memoised Start-menu data must run before the early returns — React
  // requires a stable hook order on every render (minified error #310).
  const appResults = startQuery.trim() ? searchApps(startQuery).slice(0, 8) : [];
  const pinnedApps: DesktopAppId[] = useMemo(() => {
    try {
      const raw = localStorage.getItem("cloudex.startpins.v1");
      const parsed = raw ? (JSON.parse(raw) as DesktopAppId[]) : null;
      if (parsed?.length) return parsed;
    } catch {
      // defaults
    }
    return ["files", "browser", "writer", "sheets", "slides", "photos", "paint", "codeeditor", "notepad", "terminal"];
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [startOpen]);

  const recentFiles: string[] = useMemo(() => {
    try {
      return JSON.parse(localStorage.getItem(`cloudex.recent.${uid}.v1`) ?? "[]") as string[];
    } catch {
      return [];
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [notifications.length, startOpen, uid]);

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

  const desktopWindows = windows.filter((w) => w.desktopId === activeDesktop);
  const visible = desktopWindows.filter((w) => !w.minimized).sort((a, b2) => a.z - b2.z);
  const focused = desktopWindows.find((w) => w.id === focusedId && !w.minimized) ?? null;


  const saveIconPositions = (next: Record<string, { x: number; y: number }>): void => {
    setIconPositions(next);
    try {
      localStorage.setItem(`cloudex.icons.${uid}.v1`, JSON.stringify(next));
    } catch {
      // ignore
    }
  };

  return (
    <div
      className={`desktop-shell wallpaper-${settings.wallpaper} taskbar-${settings.taskbarAlign}`}
      onContextMenu={(e) => {
        if (e.target === e.currentTarget || (e.target as HTMLElement).classList.contains("desktop-icons")) {
          e.preventDefault();
          setDesktopMenu({ x: e.clientX, y: e.clientY });
        }
      }}
    >
      <div
        className="desktop-icons"
        onPointerMove={(e) => {
          const d = iconDrag.current;
          if (!d) return;
          const dx = e.clientX - d.startX;
          const dy = e.clientY - d.startY;
          if (Math.abs(dx) < 4 && Math.abs(dy) < 4) return;
          const base = defaultIconPos(d.app);
          saveIconPositions({ ...iconPositions, [d.app]: { x: base.x + dx, y: base.y + dy } });
        }}
        onPointerUp={() => {
          iconDrag.current = null;
        }}
      >
        {DEFAULT_DESKTOP_ICONS.filter(() => settings.showDesktopIcons).map((app, i) => {
          const pos = iconPositions[app] ?? defaultIconPos(app, i);
          const meta = APPS.find((a) => a.id === app);
          return (
            <button
              key={app}
              className="desktop-icon"
              type="button"
              style={{ left: pos.x, top: pos.y }}
              onDoubleClick={() => openApp(app)}
              onClick={(e) => {
                if (e.detail === 2) return;
                if (window.matchMedia("(pointer: coarse)").matches) openApp(app);
              }}
              onPointerDown={(e) => {
                if (e.button !== 0) return;
                iconDrag.current = { app, startX: e.clientX, startY: e.clientY };
              }}
              title={meta?.description}
            >
              <span className="desktop-icon-art" aria-hidden="true"><AppIcon app={app} /></span>
              <span className="desktop-icon-label">{appName(app)}</span>
            </button>
          );
        })}
        {settings.showDesktopIcons ? (
          <button
            className="desktop-icon"
            type="button"
            style={{ left: iconPositions["__recycle"]?.x ?? defaultIconPos("files").x + 104, top: iconPositions["__recycle"]?.y ?? defaultIconPos("files").y }}
            onDoubleClick={() => shellOpenFile("Recycle Bin/")}
            onClick={(e) => { if (e.detail !== 2 && window.matchMedia("(pointer: coarse)").matches) shellOpenFile("Recycle Bin/"); }}
            title="Deleted files (File Explorer → Recycle Bin folder)"
          >
            <span className="desktop-icon-art" aria-hidden="true"><AppIcon app="recycle" /></span>
            <span className="desktop-icon-label">Recycle Bin</span>
          </button>
        ) : null}
      </div>

      {visible.map((w) => {
        const Component = APP_COMPONENTS[w.app];
        const meta = APPS.find((a) => a.id === w.app);
        return (
          <WindowFrame
            key={w.id}
            win={w}
            focused={w.id === focusedId}
            title={w.openPath ? `${appName(w.app)} — ${w.openPath.split("/").pop()}` : appName(w.app)}
            icon={w.app}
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
            <Suspense fallback={<AppLoading />}>
              {Component ? (
                <Component uid={uid} openPath={w.openPath} />
              ) : (
                <p className="muted">This application is not registered.</p>
              )}
            </Suspense>
            {/* meta used for size decisions only */}
            <span hidden aria-hidden="true">{meta?.id}</span>
          </WindowFrame>
        );
      })}

      {/* ---- Start menu ------------------------------------------------- */}
      {startOpen ? (
        <div className="start-menu" role="menu" aria-label="Start menu">
          <form
            className="start-search"
            onSubmit={(e) => {
              e.preventDefault();
              if (appResults.length) openApp(appResults[0].id);
              else if (fileHits.length) shellOpenFile(fileHits[0]);
            }}
          >
            <input
              autoFocus
              value={startQuery}
              onChange={(e) => setStartQuery(e.target.value)}
              placeholder="Search apps and files…"
              aria-label="Search apps and files"
            />
          </form>
          {startQuery.trim() ? (
            <div className="start-results">
              {appResults.map((a) => (
                <button key={a.id} type="button" role="menuitem" onClick={() => openApp(a.id)}>
                  <span aria-hidden="true"><AppIcon app={a.id} small /></span>
                  <span>
                    <strong>{a.name}</strong>
                    <span className="muted xsmall"> App · {a.category}</span>
                  </span>
                </button>
              ))}
              {fileHits.map((path) => (
                <button key={path} type="button" role="menuitem" onClick={() => shellOpenFile(path)}>
                  <span aria-hidden="true">📄</span>
                  <span>
                    <strong>{path.split("/").pop()}</strong>
                    <span className="muted xsmall"> File · {path}</span>
                  </span>
                </button>
              ))}
              {!appResults.length && !fileHits.length ? (
                <p className="muted small start-empty">No matches for “{startQuery}”.</p>
              ) : null}
            </div>
          ) : (
            <>
              <div className="start-menu-apps" aria-label="Pinned apps">
                {pinnedApps.map((id) => {
                  const meta = APPS.find((a) => a.id === id);
                  if (!meta) return null;
                  return (
                    <button key={id} type="button" role="menuitem" onClick={() => openApp(id)} title={meta.description}>
                      <span aria-hidden="true"><AppIcon app={id} small /></span>
                      <span className="start-pin-label">{meta.name}</span>
                    </button>
                  );
                })}
              </div>
              <div className="start-allapps">
                <h4 className="xsmall muted">All apps</h4>
                <div className="start-allapps-list">
                  {APPS.map((a) => (
                    <button key={a.id} type="button" role="menuitem" onClick={() => openApp(a.id)}>
                      <span aria-hidden="true"><AppIcon app={a.id} small /></span> {a.name}
                    </button>
                  ))}
                </div>
              </div>
              {recentFiles.length ? (
                <div className="start-recommended">
                  <h4 className="xsmall muted">Recommended — recent files</h4>
                  {recentFiles.slice(0, 5).map((path) => (
                    <button key={path} type="button" role="menuitem" onClick={() => shellOpenFile(path)}>
                      <span aria-hidden="true">📄</span>
                      <span>
                        <strong>{path.split("/").pop()}</strong>
                        <span className="muted xsmall"> {path}</span>
                      </span>
                    </button>
                  ))}
                </div>
              ) : null}
            </>
          )}
          <div className="start-menu-footer">
            <button type="button" className="start-user" role="menuitem" onClick={() => openApp("settings")} title={user?.email ?? "local account"}>
              <span aria-hidden="true">👤</span>
              <span className="ellipsis">{user?.email ?? "local account"}</span>
            </button>
            <button type="button" role="menuitem" onClick={() => setLocked(true)} title="Lock the desktop (this screen)">🔒</button>
            <button type="button" role="menuitem" onClick={switchOs} disabled={switching} title="Boot Center">⇄</button>
            {configured ? (
              <>
                <button type="button" role="menuitem" onClick={() => window.location.reload()} title="Restart Cloudex (reloads the app)">⟳</button>
                <button type="button" role="menuitem" onClick={() => void shutdown()} title="Sign out and return to the home page">⏻</button>
              </>
            ) : null}
          </div>
        </div>
      ) : null}

      {/* ---- Task view / virtual desktops -------------------------------- */}
      {taskViewOpen ? (
        <div className="taskview" role="dialog" aria-label="Task view">
          <div className="taskview-desktops">
            {desktops.map((d) => (
              <div key={d.id} className={`taskview-desktop ${d.id === activeDesktop ? "active" : ""}`}>
                <button
                  type="button"
                  className="taskview-desktop-thumb"
                  onClick={() => { setActiveDesktop(d.id); setTaskViewOpen(false); }}
                  onDoubleClick={() => {
                    const name = window.prompt("Rename desktop", d.name);
                    if (name?.trim()) setDesktops((prev) => prev.map((x) => (x.id === d.id ? { ...x, name: name.trim() } : x)));
                  }}
                  aria-label={`${d.name} — click to switch, double-click to rename`}
                >
                  {windows.filter((w) => w.desktopId === d.id).map((w) => (
                    <span key={w.id} className="taskview-window-chip">{appName(w.app)}</span>
                  ))}
                </button>
                <span className="xsmall muted">{d.name}</span>
                {desktops.length > 1 ? (
                  <button
                    type="button"
                    className="link xsmall"
                    onClick={() => {
                      setDesktops((prev) => prev.filter((x) => x.id !== d.id));
                      setWindows((prev) => prev.map((w) => (w.desktopId === d.id ? { ...w, desktopId: activeDesktop } : w)));
                      if (activeDesktop === d.id) setActiveDesktop(desktops.find((x) => x.id !== d.id)?.id ?? 1);
                    }}
                  >
                    close
                  </button>
                ) : null}
              </div>
            ))}
            <button
              type="button"
              className="taskview-add"
              onClick={() => {
                const id = Math.max(...desktops.map((d) => d.id)) + 1;
                setDesktops((prev) => [...prev, { id, name: `Desktop ${prev.length + 1}` }]);
                setActiveDesktop(id);
              }}
            >
              + New desktop
            </button>
          </div>
          <div className="taskview-windows">
            {desktopWindows.map((w) => (
              <div key={w.id} className={`taskview-window ${w.id === focusedId ? "active" : ""}`}>
                <button type="button" onClick={() => { focusWindow(w.id); setTaskViewOpen(false); }}>
                  <span aria-hidden="true"><AppIcon app={w.app} small /></span>
                  <span className="small">{appName(w.app)}</span>
                </button>
                <div className="taskview-window-actions xsmall">
                  <select
                    value={w.desktopId}
                    aria-label={`Move ${appName(w.app)} to desktop`}
                    onChange={(e) => {
                      const target = Number(e.target.value);
                      setWindows((prev) => prev.map((x) => (x.id === w.id ? { ...x, desktopId: target } : x)));
                    }}
                  >
                    {desktops.map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}
                  </select>
                  <button type="button" className="link" onClick={() => closeWindow(w.id)}>close</button>
                </div>
              </div>
            ))}
            {!desktopWindows.length ? <p className="muted small">No windows on this desktop.</p> : null}
          </div>
        </div>
      ) : null}

      {/* ---- Quick settings ---------------------------------------------- */}
      {quickOpen ? (
        <div className="quicksettings" role="dialog" aria-label="Quick settings">
          <div className="quicksettings-toggles">
            <button type="button" className={`qs-tile ${settings.theme === "dark" ? "on" : ""}`} onClick={() => import("./desktopSettings").then((m) => m.setTheme(settings.theme === "dark" ? "light" : "dark"))}>
              <span aria-hidden="true">{settings.theme === "dark" ? "🌙" : "☀"}</span> Dark mode
            </button>
            <button type="button" className={`qs-tile ${document.fullscreenElement ? "on" : ""}`} onClick={() => { if (document.fullscreenElement) void document.exitFullscreen(); else void document.documentElement.requestFullscreen(); }}>
              <span aria-hidden="true">⛶</span> Fullscreen
            </button>
            <button type="button" className={`qs-tile ${settings.taskbarAlign === "left" ? "on" : ""}`} onClick={() => import("./desktopSettings").then((m) => m.setTaskbarAlign(settings.taskbarAlign === "left" ? "center" : "left"))}>
              <span aria-hidden="true">▤</span> Taskbar left
            </button>
            <button type="button" className="qs-tile" onClick={() => openApp("settings")}>
              <span aria-hidden="true">⚙</span> All settings
            </button>
          </div>
          <div className="quicksettings-note muted xsmall">
            Cloudex controls Cloudex (theme, layout, app settings). It cannot control physical hardware — Wi-Fi,
            Bluetooth and device brightness belong to your computer, not the web page.
          </div>
        </div>
      ) : null}

      {/* ---- Notification center ----------------------------------------- */}
      {notifOpen ? (
        <div className="notifcenter" role="dialog" aria-label="Notifications and calendar">
          <div className="notifcenter-list">
            <div className="notifcenter-head">
              <h4 className="small">Notifications</h4>
              <button type="button" className="link xsmall" onClick={clearNotifications}>Clear all</button>
            </div>
            {notifications.map((n) => (
              <div key={n.id} className="notifcenter-item">
                <strong className="small">{n.title}</strong>
                {n.body ? <p className="muted xsmall">{n.body}</p> : null}
                <span className="muted xsmall">{new Date(n.at).toLocaleTimeString()}</span>
                <button type="button" className="link xsmall" onClick={() => dismissNotification(n.id)} aria-label="Dismiss">✕</button>
              </div>
            ))}
            {!notifications.length ? <p className="muted small">No notifications.</p> : null}
          </div>
          <div className="notifcenter-calendar">
            <MiniCalendar now={clock} />
          </div>
        </div>
      ) : null}

      {/* ---- Toasts ------------------------------------------------------ */}
      {notifications[0] ? <Toast key={notifications[0].id} title={notifications[0].title} body={notifications[0].body} /> : null}

      {/* ---- Desktop context menu --------------------------------------- */}
      {desktopMenu ? (
        <div
          className="ctxmenu-backdrop"
          onPointerDown={() => setDesktopMenu(null)}
          onContextMenu={(e) => { e.preventDefault(); setDesktopMenu(null); }}
        >
          <div
            className="ctxmenu panel"
            style={{ left: Math.min(desktopMenu.x, window.innerWidth - 240), top: Math.min(desktopMenu.y, window.innerHeight - 320) }}
            role="menu"
            aria-label="Desktop menu"
            onPointerDown={(e) => e.stopPropagation()}
          >
            <button className="ctxmenu-item" type="button" role="menuitem" onClick={() => {
              const name = window.prompt("New folder name", "New folder");
              setDesktopMenu(null);
              if (name?.trim()) {
                void createSharedFolder(uid, name.trim()).then(() => notify("Cloudex Desktop", `Created ${name.trim()} in Cloudex Shared`)).catch((err: unknown) => notify("Cloudex Desktop", `${err instanceof Error ? err.message : String(err)}`));
              }
            }}>New folder (in Cloudex Shared)</button>
            <button className="ctxmenu-item" type="button" role="menuitem" onClick={() => { saveIconPositions({}); setDesktopMenu(null); }}>Sort icons (reset positions)</button>
            <div className="ctxmenu-sep" />
            <button className="ctxmenu-item" type="button" role="menuitem" onClick={() => { import("./desktopSettings").then((m) => m.setShowDesktopIcons(!settings.showDesktopIcons)); setDesktopMenu(null); }}>
              {settings.showDesktopIcons ? "Hide desktop icons" : "Show desktop icons"}
            </button>
            <div className="ctxmenu-sep" />
            <button className="ctxmenu-item" type="button" role="menuitem" onClick={() => { openApp("settings"); setDesktopMenu(null); }}>Display settings</button>
            <button className="ctxmenu-item" type="button" role="menuitem" onClick={() => { openApp("settings"); setDesktopMenu(null); }}>Personalise</button>
          </div>
        </div>
      ) : null}

      {/* ---- Taskbar ------------------------------------------------------ */}
      <div className="taskbar">
        <button
          className={`taskbar-start ${startOpen ? "open" : ""}`}
          type="button"
          aria-expanded={startOpen}
          aria-label="Start"
          onClick={() => { setStartOpen((o) => !o); setStartQuery(""); }}
        >
          <span className="brand-mark small" aria-hidden="true" />
        </button>
        <button className="taskbar-iconbtn" type="button" aria-label="Search" onClick={() => { setStartOpen(true); setStartQuery(""); }}>
          <span aria-hidden="true">🔍</span>
        </button>
        <button className={`taskbar-iconbtn ${taskViewOpen ? "on" : ""}`} type="button" aria-label="Task view" aria-pressed={taskViewOpen} onClick={() => { setTaskViewOpen((o) => !o); setStartOpen(false); }}>
          <span aria-hidden="true">▦</span>
        </button>
        <div className="taskbar-apps">
          {/* Pinned apps always visible; open windows get indicators. */}
          {Array.from(new Set([...pinnedApps, ...desktopWindows.map((w) => w.app)])).map((app) => {
            const appWindows = desktopWindows.filter((w) => w.app === app);
            const active = focused !== null && appWindows.some((w) => w.id === focused.id);
            const running = appWindows.length > 0;
            return (
              <button
                key={app}
                type="button"
                className={`taskbar-app ${active ? "active" : ""} ${running ? "running" : ""}`}
                onClick={() => {
                  if (!running) { openApp(app); return; }
                  const w = appWindows[0];
                  if (!w.minimized && active) minimizeWindow(w.id);
                  else focusWindow(w.id);
                }}
                onContextMenu={(e) => {
                  e.preventDefault();
                  if (running) setTaskbarMenu({ x: e.clientX, y: e.clientY, win: appWindows[0] });
                }}
                title={appName(app)}
                aria-pressed={active}
              >
                <span aria-hidden="true"><TaskbarAppIcon app={app} /></span>
                <span className="taskbar-indicator" aria-hidden="true" />
              </button>
            );
          })}
        </div>
        <button className="taskbar-iconbtn" type="button" aria-label="Quick settings" aria-expanded={quickOpen} onClick={() => { setQuickOpen((o) => !o); setNotifOpen(false); }}>
          <span aria-hidden="true">🎛</span>
        </button>
        <button className="taskbar-iconbtn notifbtn" type="button" aria-label="Notifications" aria-expanded={notifOpen} onClick={() => { setNotifOpen((o) => !o); setQuickOpen(false); }}>
          <span aria-hidden="true">🔔</span>
          {notifications.length ? <span className="notifbadge" aria-label={`${notifications.length} notifications`}>{notifications.length}</span> : null}
        </button>
        <button className="taskbar-clock" type="button" aria-label="Clock and calendar" onClick={() => { setNotifOpen((o) => !o); setQuickOpen(false); }}>
          <span>{clock.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}</span>
          <span className="muted xsmall">{clock.toLocaleDateString()}</span>
        </button>
      </div>

      {/* ---- Taskbar app context menu ------------------------------------ */}
      {taskbarMenu ? (
        <div
          className="ctxmenu-backdrop"
          onPointerDown={() => setTaskbarMenu(null)}
          onContextMenu={(e) => { e.preventDefault(); setTaskbarMenu(null); }}
        >
          <div
            className="ctxmenu panel"
            style={{ left: Math.min(taskbarMenu.x, window.innerWidth - 220), top: taskbarMenu.y - 130 }}
            role="menu"
            aria-label="App window menu"
            onPointerDown={(e) => e.stopPropagation()}
          >
            <button className="ctxmenu-item" type="button" role="menuitem" onClick={() => { focusWindow(taskbarMenu.win.id); setTaskbarMenu(null); }}>Open</button>
            <button className="ctxmenu-item" type="button" role="menuitem" onClick={() => { minimizeWindow(taskbarMenu.win.id); setTaskbarMenu(null); }}>Minimise</button>
            <button className="ctxmenu-item" type="button" role="menuitem" onClick={() => { closeWindow(taskbarMenu.win.id); setTaskbarMenu(null); }}>Close</button>
          </div>
        </div>
      ) : null}

      {/* ---- Lock screen --------------------------------------------------- */}
      {locked ? (
        <div className="lockscreen" role="dialog" aria-label="Lock screen">
          <div className="lockscreen-clock">
            <span className="lockscreen-time">{clock.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}</span>
            <span className="lockscreen-date">{clock.toLocaleDateString(undefined, { weekday: "long", day: "numeric", month: "long" })}</span>
          </div>
          <p className="muted small">Signed in as {user?.email ?? "local account"}</p>
          <button className="btn btn-primary" type="button" onClick={() => setLocked(false)}>Unlock</button>
          <p className="muted xsmall">
            The Cloudex lock screen hides the desktop until you unlock it. It is not operating-system
            security — your browser session is still signed in.
          </p>
        </div>
      ) : null}

      {/* ---- System file dialogs ------------------------------------------ */}
      <FileDialogHost />
    </div>
  );

  function defaultIconPos(app: DesktopAppId, index?: number): { x: number; y: number } {
    const i = index ?? DEFAULT_DESKTOP_ICONS.indexOf(app);
    const perColumn = Math.max(4, Math.floor((window.innerHeight - TASKBAR_SPACE - 16) / 96));
    return { x: 14 + Math.floor(i / perColumn) * 100, y: 14 + (i % perColumn) * 96 };
  }
}

/** A transient toast for the newest notification. */
function Toast({ title, body }: { title: string; body: string }): JSX.Element | null {
  const [show, setShow] = useState(true);
  useEffect(() => {
    const t = window.setTimeout(() => setShow(false), 4200);
    return () => window.clearTimeout(t);
  }, []);
  if (!show) return null;
  return (
    <div className="toast" role="status">
      <strong className="small">{title}</strong>
      {body ? <p className="muted xsmall">{body}</p> : null}
    </div>
  );
}

/** Mini month calendar for the notification center. */
function MiniCalendar({ now }: { now: Date }): JSX.Element {
  const first = new Date(now.getFullYear(), now.getMonth(), 1);
  const startDay = (first.getDay() + 6) % 7;
  const total = new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate();
  const cells: number[] = [];
  for (let i = 0; i < startDay; i++) cells.push(0);
  for (let d = 1; d <= total; d++) cells.push(d);
  return (
    <div>
      <h4 className="small">{now.toLocaleDateString(undefined, { month: "long", year: "numeric" })}</h4>
      <div className="minical-grid">
        {["M", "T", "W", "T", "F", "S", "S"].map((d, i) => <span key={i} className="muted xsmall">{d}</span>)}
        {cells.map((d, i) => (
          <span key={i} className={`minical-day ${d === now.getDate() ? "today" : ""}`}>{d || ""}</span>
        ))}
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
  icon,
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
  icon: DesktopAppId;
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
        <span className="window-title-icon" aria-hidden="true"><AppIcon app={icon} tiny /></span>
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
