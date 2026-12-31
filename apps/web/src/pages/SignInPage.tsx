/**
 * SignInPage — Firebase authentication (email/password + Google) with a
 * graceful local mode when the deployment has no Firebase project wired up.
 */
import { useState } from "react";
import { useNavigate } from "react-router-dom";
import {
  createAccountWithEmail,
  isFirebaseConfigured,
  requestPasswordReset,
  signInWithEmail,
  signInWithGoogle,
} from "../lib/firebase";

export function SignInPage(): JSX.Element {
  const navigate = useNavigate();
  const [mode, setMode] = useState<"signin" | "create">("signin");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    setError(null);
    setMessage(null);
    setBusy(true);
    try {
      if (mode === "signin") {
        await signInWithEmail(email, password);
      } else {
        await createAccountWithEmail(email, password);
      }
      navigate("/boot-center");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const google = async () => {
    setError(null);
    setBusy(true);
    try {
      await signInWithGoogle();
      navigate("/boot-center");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const reset = async () => {
    setError(null);
    setMessage(null);
    if (!email) {
      setError("Enter your email address first.");
      return;
    }
    try {
      await requestPasswordReset(email);
      setMessage(`Password reset email sent to ${email}.`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  if (!isFirebaseConfigured) {
    return (
      <div className="panel auth-panel">
        <h1>Sign in</h1>
        <div className="alert alert-info">
          <strong>Local mode.</strong> This deployment has no Firebase project configured, so
          accounts are disabled. You can still explore the Windows 7 section — everything runs in
          your browser anyway.
        </div>
        <p className="muted small">
          To enable accounts, copy <code>apps/web/.env.example</code> to <code>.env</code>, fill in
          your Firebase web app config and rebuild. See the README.
        </p>
        <div className="form-actions">
          <a className="btn btn-primary" href="/windows7">
            Continue to Windows 7
          </a>
        </div>
      </div>
    );
  }

  return (
    <div className="panel auth-panel">
      <h1>Sign in to Cloudex-OS</h1>
      {error ? (
        <div className="alert alert-error" role="alert">
          {error}
        </div>
      ) : null}
      {message ? (
        <div className="alert alert-info" role="status">
          {message}
        </div>
      ) : null}
      <form onSubmit={submit} className="auth-form">
        <label>
          Email
          <input
            type="email"
            autoComplete="email"
            required
            value={email}
            onChange={(e) => setEmail(e.target.value)}
          />
        </label>
        <label>
          Password
          <input
            type="password"
            autoComplete={mode === "signin" ? "current-password" : "new-password"}
            required
            minLength={6}
            value={password}
            onChange={(e) => setPassword(e.target.value)}
          />
        </label>
        <div className="form-actions">
          <button className="btn btn-primary" type="submit" disabled={busy}>
            {mode === "signin" ? "Sign in" : "Create account"}
          </button>
          <button
            className="btn"
            type="button"
            disabled={busy}
            onClick={() => setMode(mode === "signin" ? "create" : "signin")}
          >
            {mode === "signin" ? "Need an account?" : "Have an account?"}
          </button>
        </div>
      </form>
      <div className="auth-divider">
        <span>or</span>
      </div>
      <div className="form-actions">
        <button className="btn" type="button" disabled={busy} onClick={() => void google()}>
          Continue with Google
        </button>
        <button className="btn btn-ghost" type="button" onClick={() => void reset()}>
          Forgot password?
        </button>
      </div>
      <p className="muted small">
        Authentication runs on Firebase. Cross-origin isolation is intentionally NOT applied to
        this page, so popup sign-in keeps working — the isolated headers are scoped to the emulator
        page only (see docs/BROWSER_COMPATIBILITY.md).
      </p>
    </div>
  );
}
