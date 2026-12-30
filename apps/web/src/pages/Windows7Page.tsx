/**
 * Windows7Page — the Windows 7 section.
 *
 * Access control: when Firebase is configured, the section requires a signed-in
 * user. In local mode (no Firebase project) it stays open for development and
 * preview, with the mode clearly labelled.
 */
import { Navigate } from "react-router-dom";
import { useAuth } from "../lib/firebase";
import { Windows7Launcher } from "../windows7/Windows7Launcher";

export function Windows7Page(): JSX.Element {
  const { user, ready, configured } = useAuth();

  if (configured && !ready) {
    return (
      <div className="page-loading" role="status">
        Loading…
      </div>
    );
  }
  if (configured && !user) {
    return <Navigate to="/login" replace />;
  }
  return <Windows7Launcher />;
}
