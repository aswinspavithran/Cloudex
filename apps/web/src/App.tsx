import { lazy, Suspense } from "react";
import { Link, NavLink, Route, Routes, useLocation } from "react-router-dom";
import { signOut, useAuth } from "./lib/firebase";
import { HomePage } from "./pages/HomePage";
import { SignInPage } from "./pages/SignInPage";

// Heavy routes load on demand: the Boot Center pulls the FAT32 shared-disk
// bridge + Firestore client, the Windows 7 pages pull the ISO validator +
// install pipeline, and the desktop pulls its apps. The sign-in / landing
// page (the true first paint) stays fully static.
const Windows7Page = lazy(() => import("./pages/Windows7Page").then((m) => ({ default: m.Windows7Page })));
const BootCenterPage = lazy(() => import("./pages/BootCenterPage").then((m) => ({ default: m.BootCenterPage })));
const Win7SetupPage = lazy(() => import("./pages/Win7SetupPage").then((m) => ({ default: m.Win7SetupPage })));
const CloudexDesktop = lazy(() => import("./cloudexos/CloudexDesktop").then((m) => ({ default: m.CloudexDesktop })));

function RouteLoading(): JSX.Element {
  return (
    <div className="route-loading" role="status" aria-label="Loading">
      <span className="route-loading-spinner" aria-hidden="true" />
    </div>
  );
}

export default function App(): JSX.Element {
  const { user, ready, configured } = useAuth();
  const location = useLocation();

  // The Cloudex OS desktop is a full-viewport environment: it renders without
  // the marketing shell (nav/footer) — the start menu owns navigation.
  if (location.pathname === "/os") {
    return (
      <Suspense fallback={<RouteLoading />}>
        <CloudexDesktop />
      </Suspense>
    );
  }

  return (
    <div className="app-shell">
      <header className="top-nav">
        <Link to="/" className="brand">
          <span className="brand-mark" aria-hidden="true" />
          Cloudex-OS
        </Link>
        <nav aria-label="Primary">
          <NavLink to="/" end>
            Home
          </NavLink>
          {user || !configured ? (
            <NavLink to="/boot-center">Boot Center</NavLink>
          ) : null}
          <NavLink to="/windows7">Windows 7</NavLink>
        </nav>
        <div className="spacer" />
        {!configured ? (
          <span className="mode-chip" title="No Firebase project configured on this deployment">
            local mode
          </span>
        ) : !ready ? (
          <span className="muted small">…</span>
        ) : user ? (
          <>
            <span className="muted small who">{user.email ?? user.displayName ?? "signed in"}</span>
            <button className="btn btn-sm" type="button" onClick={() => void signOut()}>
              Sign out
            </button>
          </>
        ) : (
          <Link className="btn btn-sm btn-primary" to="/login">
            Sign in
          </Link>
        )}
      </header>

      <main className="page">
        <Suspense fallback={<RouteLoading />}>
          <Routes location={location}>
            <Route path="/" element={<HomePage />} />
            <Route path="/login" element={<SignInPage />} />
            <Route path="/boot-center" element={<BootCenterPage />} />
            <Route path="/win7-setup" element={<Win7SetupPage />} />
            <Route path="/windows7" element={<Windows7Page />} />
            <Route path="*" element={<HomePage />} />
          </Routes>
        </Suspense>
      </main>

      <footer className="footer">
        <span>
          Cloudex-OS · browser-native Windows 7 via the Aero emulator ·{" "}
          <a
            href="https://github.com/aswinspavithran/Cloudex"
            target="_blank"
            rel="noreferrer"
          >
            source ↗
          </a>
        </span>
        <span className="muted small">
          Windows is a trademark of Microsoft. Cloudex-OS ships no Microsoft software.
        </span>
      </footer>
    </div>
  );
}
