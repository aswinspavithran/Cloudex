import { Link, NavLink, Route, Routes, useLocation } from "react-router-dom";
import { signOut, useAuth } from "./lib/firebase";
import { HomePage } from "./pages/HomePage";
import { SignInPage } from "./pages/SignInPage";
import { Windows7Page } from "./pages/Windows7Page";
import { BootCenterPage } from "./pages/BootCenterPage";
import { Win7SetupPage } from "./pages/Win7SetupPage";
import { CloudexDesktop } from "./cloudexos/CloudexDesktop";

export default function App(): JSX.Element {
  const { user, ready, configured } = useAuth();
  const location = useLocation();

  // The Cloudex OS desktop is a full-viewport environment: it renders without
  // the marketing shell (nav/footer) — the start menu owns navigation.
  if (location.pathname === "/os") {
    return <CloudexDesktop />;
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
        <Routes location={location}>
          <Route path="/" element={<HomePage />} />
          <Route path="/login" element={<SignInPage />} />
          <Route path="/boot-center" element={<BootCenterPage />} />
          <Route path="/win7-setup" element={<Win7SetupPage />} />
          <Route path="/windows7" element={<Windows7Page />} />
          <Route path="*" element={<HomePage />} />
        </Routes>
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
