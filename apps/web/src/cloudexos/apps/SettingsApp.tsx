/**
 * SettingsApp — Cloudex OS settings.
 *
 * Theme and wallpaper (applied immediately, persisted with the session),
 * default OS preference (applies at the next sign-in), account info, and an
 * honest storage report (browser quota estimate + real Cloudex Shared
 * usage). The storage view never deletes anything by itself.
 */
import { useEffect, useState } from "react";
import { signOut, useAuth } from "../../lib/firebase";
import { accountLabel, isLocalAccount } from "../../lib/account";
import { formatBytes } from "../../lib/format";
import { storageEstimate } from "../../windows7/storage/diskStore";
import { sharedUsageBytes } from "../../shared/storage/sharedStore";
import {
  type DefaultOsPref,
  loadDefaultOs,
  loadLastUsedOs,
  saveDefaultOs,
} from "../prefs";
import { WALLPAPERS } from "../session";
import { setTaskbarAlign, setTheme, setWallpaper, useDesktopSettings } from "../desktopSettings";
import { launchApp } from "../shellApi";
import type { AppProps } from "../shellApi";

export function SettingsApp({ uid }: AppProps): JSX.Element {
  const settings = useDesktopSettings();
  const theme = settings.theme;
  const wallpaper = settings.wallpaper;
  const { configured, user } = useAuth();
  const [defaultOs, setDefaultOs] = useState<DefaultOsPref>("boot-center");
  const [quota, setQuota] = useState<{ usage: number; quota: number } | null>(null);
  const [shared, setShared] = useState<number | null>(null);

  useEffect(() => {
    setDefaultOs(loadDefaultOs(uid));
    void storageEstimate().then(setQuota);
    void sharedUsageBytes(uid)
      .then(setShared)
      .catch(() => setShared(null));
  }, [uid]);

  const lastUsed = loadLastUsedOs(uid);

  return (
    <div className="settingsapp">
      <section className="settings-section">
        <h3>Appearance</h3>
        <div className="settings-row">
          <span>Theme</span>
          <div className="segmented">
            <button
              type="button"
              className={theme === "light" ? "active" : ""}
              onClick={() => setTheme("light")}
            >
              Light
            </button>
            <button
              type="button"
              className={theme === "dark" ? "active" : ""}
              onClick={() => setTheme("dark")}
            >
              Dark
            </button>
          </div>
        </div>
        <div className="settings-row">
          <span>Wallpaper</span>
          <div className="segmented">
            {WALLPAPERS.map((w) => (
              <button
                key={w}
                type="button"
                className={`wallpaper-chip wallpaper-${w} ${wallpaper === w ? "active" : ""}`}
                onClick={() => setWallpaper(w)}
                title={w}
              />
            ))}
          </div>
        </div>
      </section>

      <section className="settings-section">
        <h3>Taskbar</h3>
        <div className="settings-row">
          <span>Alignment</span>
          <div className="segmented">
            <button
              type="button"
              className={settings.taskbarAlign === "center" ? "active" : ""}
              onClick={() => setTaskbarAlign("center")}
            >
              Centre
            </button>
            <button
              type="button"
              className={settings.taskbarAlign === "left" ? "active" : ""}
              onClick={() => setTaskbarAlign("left")}
            >
              Left
            </button>
          </div>
        </div>
        <p className="muted small">
          Choose whether taskbar apps sit in the middle (Windows 11 style) or on the left.
        </p>
      </section>
      <section className="settings-section">
        <h3>Storage</h3>
        <p className="muted small">
          Local storage, Telegram Vault, Google Drive, backups and transfer history.
        </p>
        <button className="btn btn-sm" type="button" onClick={() => launchApp("storage")}>
          Open Storage Manager
        </button>
      </section>

      <section className="settings-section">
        <h3>Operating system</h3>
        <div className="settings-row">
          <span>Default at sign-in</span>
          <select
            value={defaultOs}
            onChange={(e) => {
              const pref = e.target.value as DefaultOsPref;
              setDefaultOs(pref);
              saveDefaultOs(uid, pref);
            }}
          >
            <option value="boot-center">Always show the Boot Center</option>
            <option value="cloudex-os">Go straight to Cloudex OS</option>
            <option value="windows7">Go straight to Windows 7 (once installed)</option>
          </select>
        </div>
        <p className="muted xsmall">
          Last used: {lastUsed ? `${lastUsed.os === "cloudex-os" ? "Cloudex OS" : "Windows 7"}` : "—"}
          {lastUsed ? ` · ${new Date(lastUsed.atMs).toLocaleString()}` : ""}
        </p>
      </section>

      <section className="settings-section">
        <h3>Account</h3>
        <p>
          <strong>{accountLabel(user)}</strong>
          {isLocalAccount(uid) ? " · local mode (this browser profile)" : ""}
        </p>
        {configured ? (
          <button className="btn btn-sm" type="button" onClick={() => void signOut()}>
            Sign out
          </button>
        ) : (
          <p className="muted xsmall">
            No Firebase project is configured on this deployment, so accounts live on this device
            only.
          </p>
        )}
      </section>

      <section className="settings-section">
        <h3>Storage</h3>
        {quota ? (
          <div className="meter" role="img" aria-label={`Storage ${formatBytes(quota.usage)} of ${formatBytes(quota.quota)} used`}>
            <span
              className="meter-fill"
              style={{ width: `${Math.min(100, (100 * quota.usage) / quota.quota).toFixed(1)}%` }}
            />
          </div>
        ) : null}
        <p className="muted xsmall">
          Browser storage: {quota ? `${formatBytes(quota.usage)} of ${formatBytes(quota.quota)} estimated` : "estimate unavailable"}
          {shared !== null ? ` · Cloudex Shared: ${formatBytes(shared)}` : ""}
        </p>
        <p className="muted xsmall">
          Everything (files, virtual disks, the Windows system) is stored on this device in your
          browser's private storage. It is never uploaded. Cross-device sync is not part of the free
          tier — signing in on another device starts a fresh Cloudex Shared folder there.
        </p>
      </section>
    </div>
  );
}
