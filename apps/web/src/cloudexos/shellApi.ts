/**
 * Shell API — how applications talk to the desktop without prop drilling.
 *
 * Apps (App Store launch buttons, Terminal `open`, File Explorer
 * double-click, notifications) call these module functions; the desktop
 * registers the single real handler at mount. No window manager knowledge
 * leaks into the apps themselves.
 */
import type { DesktopAppId } from "./fileFormats";

export interface AppProps {
  uid: string;
  /** Shared-store path this window was opened with (file association). */
  openPath?: string | null;
}

type LaunchHandler = (app: DesktopAppId | null, openPath: string | null) => void;

let handler: LaunchHandler | null = null;

/** The desktop registers its window launcher; returns a cleanup. */
export function setLaunchHandler(fn: LaunchHandler | null): void {
  handler = fn;
}

/** Launch (or focus) an application. */
export function launchApp(app: DesktopAppId): void {
  handler?.(app, null);
}

/**
 * Open a file from the shared store in its default application (chosen by
 * the file-format registry) or a specific one. A trailing "/" marks a folder
 * destination and always opens the File Explorer.
 */
export function openFile(path: string, app?: DesktopAppId): void {
  handler?.(app ?? null, path);
}
