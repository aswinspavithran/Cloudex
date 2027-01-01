/**
 * BootCenterPage — the screen after sign-in.
 *
 * Windows 11-inspired hub: choose your operating system and continue where
 * you left off. Shows the account (picture, email, settings, sign out), one
 * card per OS with its real status, the last-used indicator, and the default
 * OS preference.
 *
 * Every status on the Windows 7 card is derived from real state — the
 * account's install record, a live probe of the virtual disk, and the setup
 * screen's live phase. Nothing is decorative: "Installing" means the record
 * says the emulator session is mid-install; "Ready to Launch" means the
 * installed disk has booted before.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { signOut, useAuth } from "../lib/firebase";
import { accountLabel, isLocalAccount, uidOf } from "../lib/account";
import { formatBytes } from "../lib/format";
import { isEmulatorBuildPresent } from "../lib/compat";
import { exportSharedFolderToImage } from "../shared/storage/sharedBridge";
import {
  type Windows7InstallRecord,
  clearInstallRecord,
  loadInstallRecord,
  probeInstallDisk,
} from "../windows7/storage/installStore";
import { deleteDiskImage } from "../windows7/storage/diskStore";
import {
  getSetupLivePhase,
  hasSetupStarted,
  subscribeSetupLivePhase,
} from "../windows7/storage/setupStatus";
import {
  loadDefaultOs,
  loadLastUsedOs,
  saveDefaultOs,
  saveLastUsedOs,
  type DefaultOsPref,
  type OsId,
} from "../cloudexos/prefs";
import { applyTheme, loadSession } from "../cloudexos/session";
import { mirrorDefaultOs, readUserProfile, upsertUserProfile } from "../lib/firestore";

export type Win7CardStatus =
  | "not-installed"
  | "iso-required"
  | "validating-iso"
  | "installation-ready"
  | "installing"
  | "installed"
  | "ready-to-launch"
  | "error";

function statusLabel(status: Win7CardStatus): string {
  switch (status) {
    case "not-installed":
      return "Not installed";
    case "iso-required":
      return "ISO required";
    case "validating-iso":
      return "Validating ISO…";
    case "installation-ready":
      return "Installation ready";
    case "installing":
      return "Installing…";
    case "installed":
      return "Installed";
    case "ready-to-launch":
      return "Ready to launch";
    case "error":
      return "Error — disk missing";
  }
}

function describeLastUsed(uid: string, os: OsId): string | null {
  const last = loadLastUsedOs(uid);
  if (!last || last.os !== os) return null;
  const days = Math.floor((Date.now() - last.atMs) / 86_400_000);
  if (days <= 0) return "Last used today";
  if (days === 1) return "Last used yesterday";
  if (days < 30) return `Last used ${days} days ago`;
  return "Last used over a month ago";
}

export function BootCenterPage(): JSX.Element {
  const { user, ready, configured } = useAuth();
  const navigate = useNavigate();
  const uid = uidOf(user);

  const [record, setRecord] = useState<Windows7InstallRecord | null>(null);
  const [diskMissing, setDiskMissing] = useState(false);
  const [livePhase, setLivePhase] = useState(getSetupLivePhase());
  const [defaultOs, setDefaultOs] = useState<DefaultOsPref>("boot-center");
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [launchPrompt, setLaunchPrompt] = useState<string | null>(null);
  const [emulatorAvailable, setEmulatorAvailable] = useState<boolean | null>(null);
  const autoHandled = useRef(false);

  // Theme: the Boot Center follows the account's saved desktop theme.
  useEffect(() => {
    applyTheme(loadSession(uid).theme);
  }, [uid, user]);

  const refresh = useCallback(async () => {
    // Wait for the account: while Firebase auth is still restoring the
    // session, uid would be "local" and the legacy-record migration would
    // adopt it under the wrong account.
    if (configured && !ready) return;
    // Account profile (best-effort: works even before Firestore is created —
    // the error is swallowed, auth and local storage never depend on it).
    if (user) {
      void upsertUserProfile(uid, {
        email: user.email,
        displayName: user.displayName,
        photoURL: user.photoURL,
        lastLoginAtMs: Date.now(),
      }).catch(() => undefined);
      const profile = await readUserProfile(uid).catch(() => null);
      if (profile?.defaultOs === "cloudex-os" || profile?.defaultOs === "windows7" || profile?.defaultOs === "boot-center") {
        if (loadDefaultOs(uid) !== profile.defaultOs) {
          saveDefaultOs(uid, profile.defaultOs);
        }
      }
    }
    const rec = loadInstallRecord(uid);
    setRecord(rec);
    setDefaultOs(loadDefaultOs(uid));
    if (rec) {
      const probe = await probeInstallDisk(rec);
      setDiskMissing(probe.status === "missing");
    } else {
      setDiskMissing(false);
    }
  }, [uid, user, ready, configured]);

  useEffect(() => {
    void refresh();
    void Promise.resolve(isEmulatorBuildPresent()).then(setEmulatorAvailable);
    return subscribeSetupLivePhase(setLivePhase);
  }, [refresh]);

  const status: Win7CardStatus = useMemo(() => {
    if (record && diskMissing) return "error";
    if (livePhase === "validating") return "validating-iso";
    if (!record) return hasSetupStarted(uid) ? "iso-required" : "not-installed";
    switch (record.phase) {
      case "prepared":
        return "installation-ready";
      case "installing":
        return "installing";
      case "installed": {
        const last = loadLastUsedOs(uid);
        return last?.os === "windows7" ? "ready-to-launch" : "installed";
      }
    }
  }, [record, diskMissing, livePhase, uid]);

  /** Launch Windows: prepare the shared disk, then open the emulator. */
  const launchWindows = useCallback(
    async (mode: "install" | "boot") => {
      if (mode === "boot" && !record) return;
      setError(null);
      if (mode === "boot" && record) {
        setBusy("Preparing your Cloudex Shared disk…");
        try {
          await exportSharedFolderToImage(uid);
        } catch (err) {
          setBusy(null);
          setLaunchPrompt(
            `Your shared files could not be prepared for Windows (${err instanceof Error ? err.message : String(err)}). ` +
              "Launch Windows 7 without the shared disk?",
          );
          return;
        }
      }
      saveLastUsedOs(uid, "windows7");
      window.location.assign(`/emulator.html?mode=${mode}&uid=${encodeURIComponent(uid)}&t=${Date.now()}`); // emulator page passes autoStart to the host
    },
    [record, uid],
  );

  // Default-OS auto-launch: only for confirmed-available targets.
  useEffect(() => {
    if (!ready || autoHandled.current) return;
    autoHandled.current = true;
    const pref = loadDefaultOs(uid);
    if (pref === "cloudex-os") {
      saveLastUsedOs(uid, "cloudex-os");
      navigate("/os");
    } else if (pref === "windows7") {
      const rec = loadInstallRecord(uid);
      if (rec?.phase === "installed") void launchWindows("boot");
      // Not installed → the Boot Center stays (the preference still applies
      // once the install exists).
    }
  }, [ready, uid, navigate, launchWindows]);

  const openCloudexOs = (app?: string) => {
    saveLastUsedOs(uid, "cloudex-os");
    navigate(app ? `/os?app=${app}` : "/os");
  };

  const resetInstall = async () => {
    if (!record) return;
    if (
      !window.confirm(
        `Delete this Windows 7 install?\n\nThe virtual disk (${record.diskFileName}) and the imported ISO media will be erased from this browser's storage. Files in Cloudex Shared are NOT affected. This cannot be undone.`,
      )
    ) {
      return;
    }
    setBusy("Deleting the install data…");
    try {
      await deleteDiskImage(record.diskFileName);
      clearInstallRecord(uid);
      setLaunchPrompt(null);
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  };

  const photoUrl = user?.photoURL ?? null;
  const initial = (accountLabel(user)[0] ?? "?").toUpperCase();

  if (configured && !ready) {
    return (
      <div className="boot-center shell" aria-busy="true">
        <p className="muted">Loading your account…</p>
      </div>
    );
  }
  if (configured && !user) {
    return (
      <div className="boot-center shell">
        <h1>Welcome to Cloudex</h1>
        <p className="muted">You need to sign in to reach your operating systems.</p>
        <button className="btn btn-primary" type="button" onClick={() => navigate("/login")}>
          Sign in
        </button>
      </div>
    );
  }

  return (
    <div className="boot-center">
      <div className="boot-hero">
        <div className="boot-brand">
          <span className="brand-mark large" aria-hidden="true" />
          <span className="boot-brand-name">Cloudex</span>
        </div>
        <h1>Welcome to Cloudex</h1>
        <p className="boot-subtitle">Choose your operating system and continue where you left off.</p>
      </div>

      <div className="boot-account">
        {photoUrl ? (
          <img className="boot-avatar" src={photoUrl} alt="" referrerPolicy="no-referrer" />
        ) : (
          <span className="boot-avatar boot-avatar-initial" aria-hidden="true">
            {initial}
          </span>
        )}
        <div className="boot-account-meta">
          <span className="boot-account-email">{accountLabel(user)}</span>
          {isLocalAccount(uid) ? (
            <span className="mode-chip" title="No Firebase project configured — this browser profile is your account">
              local mode
            </span>
          ) : null}
        </div>
        <div className="boot-account-actions">
          <button className="btn btn-sm" type="button" onClick={() => openCloudexOs("settings")}>
            Settings
          </button>
          {configured ? (
            <button className="btn btn-sm" type="button" onClick={() => void signOut()}>
              Sign out
            </button>
          ) : null}
        </div>
      </div>

      {error ? (
        <div className="alert alert-error" role="alert">
          {error}
        </div>
      ) : null}
      {busy ? (
        <div className="alert alert-info" role="status">
          {busy}
        </div>
      ) : null}
      {launchPrompt ? (
        <div className="alert alert-warn" role="alert">
          <p>{launchPrompt}</p>
          <div className="form-actions">
            <button className="btn btn-sm" type="button" onClick={() => setLaunchPrompt(null)}>
              Cancel
            </button>
            <button
              className="btn btn-sm btn-primary"
              type="button"
              onClick={() => {
                setLaunchPrompt(null);
                saveLastUsedOs(uid, "windows7");
                window.location.assign(
                  `/emulator.html?mode=boot&uid=${encodeURIComponent(uid)}&t=${Date.now()}`,
                );
              }}
            >
              Launch without shared files
            </button>
          </div>
        </div>
      ) : null}

      <div className="boot-cards">
        <section className="os-card os-card-cloudex" aria-label="Cloudex OS">
          <div className="os-card-art cloudex" aria-hidden="true" />
          <h2>Cloudex OS</h2>
          <p className="os-card-desc">
            Your fast, browser-native desktop with the Cloudex Shared folder — files you keep here are
            the same files you see inside Windows 7.
          </p>
          <p className="os-card-status ok">Ready</p>
          <p className="os-card-lastused">{describeLastUsed(uid, "cloudex-os") ?? "No sessions yet"}</p>
          <div className="os-card-actions">
            <button className="btn btn-primary" type="button" onClick={() => openCloudexOs()}>
              Launch Cloudex OS
            </button>
          </div>
        </section>

        <section className="os-card os-card-win7" aria-label="Windows 7">
          <div className="os-card-art win7" aria-hidden="true" />
          <h2>Windows 7</h2>
          <p className="os-card-desc">
            The genuine operating system in the browser emulator — your disk, your Windows license,
            your shared files on a second hard disk.
          </p>
          <p className={`os-card-status ${status === "error" ? "bad" : status === "ready-to-launch" || status === "installed" ? "ok" : ""}`}>
            {statusLabel(status)}
          </p>
          <p className="os-card-lastused">{describeLastUsed(uid, "windows7") ?? "Never used"}</p>
          {record && status !== "error" && status !== "not-installed" && status !== "iso-required" ? (
            <p className="muted xsmall">
              disk {record.diskFileName} · {formatBytes(record.sizeMib * 1024 * 1024)} · media {record.isoFileName}
            </p>
          ) : null}
          <div className="os-card-actions">
            {status === "not-installed" || status === "iso-required" || status === "error" ? (
              <button
                className={status === "error" ? "btn" : "btn btn-primary"}
                type="button"
                onClick={() => navigate("/win7-setup")}
              >
                {status === "error" ? "Open setup to repair" : "Set up Windows 7"}
              </button>
            ) : null}
            {status === "validating-iso" ? (
              <button className="btn" type="button" onClick={() => navigate("/win7-setup")}>
                Watch validation
              </button>
            ) : null}
            {status === "installation-ready" ? (
              <button className="btn btn-primary" type="button" onClick={() => navigate("/win7-setup")}>
                Continue setup
              </button>
            ) : null}
            {status === "installing" ? (
              <button
                className="btn btn-primary"
                type="button"
                onClick={() => void launchWindows("install")}
                disabled={emulatorAvailable === false}
              >
                Open installation
              </button>
            ) : null}
            {status === "installed" || status === "ready-to-launch" ? (
              <button
                className="btn btn-primary"
                type="button"
                onClick={() => void launchWindows("boot")}
                disabled={emulatorAvailable === false || busy !== null}
              >
                Launch Windows 7
              </button>
            ) : null}
            {status === "error" && record ? (
              <button className="btn btn-danger" type="button" onClick={() => void resetInstall()}>
                Delete install data
              </button>
            ) : null}
          </div>
          {emulatorAvailable === false ? (
            <p className="alert alert-error xsmall">The emulator build is missing on this deployment.</p>
          ) : null}
        </section>
      </div>

      <div className="boot-default-os">
        <label>
          When I sign in
          <select
            value={defaultOs}
            onChange={(e) => {
              const pref = e.target.value as DefaultOsPref;
              setDefaultOs(pref);
              saveDefaultOs(uid, pref);
              void mirrorDefaultOs(uid, pref);
            }}
          >
            <option value="boot-center">Always show this Boot Center</option>
            <option value="cloudex-os">Go straight to Cloudex OS</option>
            <option value="windows7" disabled={record?.phase !== "installed"}>
              Go straight to Windows 7 {record?.phase === "installed" ? "" : "(once installed)"}
            </option>
          </select>
        </label>
        <p className="muted xsmall">
          You can change this later in Settings. Auto-launch only happens when the chosen system is
          actually available.
        </p>
      </div>
    </div>
  );
}
