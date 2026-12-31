/**
 * StorageManagerApp — the Cloudex Storage Manager.
 *
 * The honest control room: real connection states (asked, never assumed),
 * real usage numbers, backups the user starts (never automatic uploads),
 * and the full transfer history with sources, destinations and failures.
 * Provider cards expose exactly what is possible: a Telegram/GDrive card on
 * an unconfigured deployment says so and links to the setup guide.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  type FileMeta,
  type ProviderId,
  type StorageUsage,
  type TransferRecord,
  formatStorageBytes,
} from "../../storage/types";
import { createRegistry } from "../../storage/registry";
import { transferFile } from "../../storage/transferEngine";
import { listTransfers } from "../../storage/history";
import { GDriveProvider } from "../../storage/gdriveAdapter";
import { TelegramVaultProvider } from "../../storage/telegramAdapter";

type Health = { telegram: boolean; gdrive: boolean; firebaseAdmin: boolean } | null;

export function StorageManagerApp({ uid }: { uid: string }): JSX.Element {
  const registry = useMemo(() => createRegistry(uid), [uid]);
  const telegram = useMemo(() => new TelegramVaultProvider(), []);
  const gdrive = useMemo(() => new GDriveProvider(), []);
  const [health, setHealth] = useState<Health>(null);
  const [usages, setUsages] = useState<Partial<Record<ProviderId, StorageUsage | "unavailable">>>({});
  const [telegramState, setTelegramState] = useState<"checking" | "none" | "pending" | "connected" | "unconfigured">("checking");
  const [telegramLink, setTelegramLink] = useState<{ botUrl: string; expiresAtMs: number } | null>(null);
  const [gdriveState, setGdriveState] = useState<"checking" | "connected" | "none" | "unconfigured">("checking");
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const [history, setHistory] = useState<TransferRecord[]>([]);

  const refresh = useCallback(async () => {
    setHistory(listTransfers(uid));
    // Deployment capabilities (never values, just booleans).
    try {
      const res = await fetch("/api/health");
      if (res.ok) setHealth((await res.json()) as Health);
      else setHealth({ telegram: false, gdrive: false, firebaseAdmin: false });
    } catch {
      setHealth({ telegram: false, gdrive: false, firebaseAdmin: false });
    }
    // Real connection states.
    try {
      const status = await telegram.connectionStatus();
      setTelegramState(
        status === "connected" ? "connected" : status === "pending" ? "pending" : "none",
      );
    } catch (err) {
      if ((err as { setup?: boolean }).setup === true) setTelegramState("unconfigured");
      else setTelegramState("unconfigured");
    }
    try {
      const status = await gdrive.checkConnection();
      setGdriveState(status.status === "connected" ? "connected" : "none");
    } catch {
      setGdriveState("none");
    }
    // Usages (local is always readable; providers only when connected).
    const local = await registry.getProvider("local").getStorageUsage();
    const next: Partial<Record<ProviderId, StorageUsage | "unavailable">> = { local };
    if (telegramStateRef.current === "connected") {
      next.telegram = await telegram.getStorageUsage().catch(() => "unavailable" as const);
    }
    if (gdriveStateRef.current === "connected") {
      next.gdrive = await gdrive.getStorageUsage().catch(() => "unavailable" as const);
    }
    setUsages(next);
  }, [registry, telegram, gdrive, uid]);

  // Refs so refresh() sees the latest states for usage probing.
  const telegramStateRef = useRefState(telegramState);
  const gdriveStateRef = useRefState(gdriveState);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const connectTelegram = async () => {
    setBusy("Generating your Telegram connection code…");
    setError(null);
    try {
      const link = await telegram.connect();
      setTelegramLink(link);
      setTelegramState("pending");
      // Poll for the webhook to redeem the code.
      const started = Date.now();
      const timer = window.setInterval(async () => {
        const status = await telegram.connectionStatus().catch(() => "none");
        if (status === "connected") {
          window.clearInterval(timer);
          setTelegramLink(null);
          setTelegramState("connected");
          setToast("Telegram Vault connected.");
          void refresh();
        } else if (Date.now() - started > 10 * 60_000) {
          window.clearInterval(timer);
        }
      }, 3000);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  };

  const connectGdrive = async () => {
    setBusy("Opening Google…");
    setError(null);
    try {
      const url = await gdrive.connectUrl();
      window.location.assign(url);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setBusy(null);
    }
  };

  const disconnectGdrive = async () => {
    if (!window.confirm("Disconnect Google Drive? Files already on Drive stay there; Cloudex forgets its tokens.")) return;
    try {
      await gdrive.disconnect();
      setGdriveState("none");
      setToast("Google Drive disconnected.");
      void refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const backupShared = async (dest: ProviderId) => {
    setBusy(`Backing up Cloudex Shared to ${dest === "telegram" ? "Telegram Vault" : "Google Drive"}…`);
    setError(null);
    try {
      const files = await collectFiles(registry, "local", "");
      let done = 0;
      const failed: string[] = [];
      for (const file of files) {
        try {
          await transferFile({ getProvider: (id) => registry.getProvider(id) }, file, dest, "Backups/Cloudex Shared", { kind: "backup" });
          done += 1;
        } catch (err) {
          failed.push(`${file.name}: ${err instanceof Error ? err.message : String(err)}`);
        }
        setBusy(`Backing up… ${done + failed.length}/${files.length} files`);
      }
      setBusy(null);
      setToast(
        failed.length === 0
          ? `Backup complete: ${done} files.`
          : `Backup finished with ${failed.length} failure(s): ${failed.slice(0, 3).join("; ")}${failed.length > 3 ? "…" : ""}`,
      );
      void refresh();
    } catch (err) {
      setBusy(null);
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const restoreBackup = async (source: ProviderId) => {
    setBusy(`Restoring from ${source === "telegram" ? "Telegram Vault" : "Google Drive"}…`);
    setError(null);
    try {
      const files = await collectFiles(registry, source, "Backups/Cloudex Shared");
      let done = 0;
      const failed: string[] = [];
      for (const file of files) {
        try {
          await transferFile({ getProvider: (id) => registry.getProvider(id) }, file, "local", "", { kind: "restore" });
          done += 1;
        } catch (err) {
          failed.push(file.name);
        }
        setBusy(`Restoring… ${done + failed.length}/${files.length} files`);
      }
      setBusy(null);
      setToast(
        failed.length === 0
          ? `Restored ${done} files into Cloudex Shared.`
          : `Restored ${done}; ${failed.length} failed (${failed.slice(0, 3).join(", ")}${failed.length > 3 ? "…" : ""}).`,
      );
      void refresh();
    } catch (err) {
      setBusy(null);
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const sharedUsage: StorageUsage | undefined =
    usages.local !== undefined && usages.local !== "unavailable" ? usages.local : undefined;
  const sharedPercent = sharedUsage && sharedUsage.totalBytes
    ? Math.min(100, (100 * sharedUsage.usedBytes) / sharedUsage.totalBytes)
    : 0;
  const telegramUsage: StorageUsage | undefined =
    usages.telegram !== undefined && usages.telegram !== "unavailable" ? usages.telegram : undefined;
  const gdriveUsage: StorageUsage | undefined =
    usages.gdrive !== undefined && usages.gdrive !== "unavailable" ? usages.gdrive : undefined;

  return (
    <div className="storagemanager">
      {busy ? <div className="alert alert-info xsmall" role="status">{busy}</div> : null}
      {toast ? <div className="alert alert-info xsmall" role="status">{toast}</div> : null}
      {error ? <div className="alert alert-error xsmall" role="alert">{error}</div> : null}

      <section className="settings-section">
        <h3>Dashboard</h3>
        <div className="sm-cards">
          <div className="sm-stat">
            <span className="sm-stat-value">{1 + (telegramState === "connected" ? 1 : 0) + (gdriveState === "connected" ? 1 : 0)}</span>
            <span className="sm-stat-label">connected providers</span>
          </div>
          <div className="sm-stat">
            <span className="sm-stat-value">{formatStorageBytes(sharedUsage?.usedBytes ?? 0)}</span>
            <span className="sm-stat-label">Cloudex Shared (this device)</span>
          </div>
          <div className="sm-stat">
            <span className="sm-stat-value">{history.filter((t) => t.status === "done").length}</span>
            <span className="sm-stat-label">successful transfers</span>
          </div>
          <div className="sm-stat">
            <span className="sm-stat-value">{history.filter((t) => t.status === "failed").length}</span>
            <span className="sm-stat-label">failed transfers</span>
          </div>
        </div>
      </section>

      <section className="settings-section">
        <h3>Providers</h3>

        <ProviderCard
          title="Local Storage"
          icon="💾"
          statusLabel={sharedUsage ? "Available" : "Checking…"}
          connected
          note="Cloudex Shared — OPFS on this device, and the folder Windows 7 sees on its shared disk. Device-specific; never uploaded."
        >
          <div className="provider-usage">
            {sharedUsage ? (
              <>
                <div className="meter">
                  <span className="meter-fill" style={{ width: `${sharedPercent.toFixed(1)}%` }} />
                </div>
                <p className="muted xsmall">
                  {formatStorageBytes(sharedUsage.usedBytes)} of {sharedUsage.totalBytes ? formatStorageBytes(sharedUsage.totalBytes) : "—"} on the
                  Windows-shared FAT32 volume
                  {sharedPercent >= 90 ? " — nearly full! Files beyond the volume cannot enter Windows 7." : sharedPercent >= 75 ? " — filling up." : ""}
                </p>
              </>
            ) : null}
          </div>
        </ProviderCard>

        <ProviderCard
          title="Telegram Vault"
          icon="✈"
          statusLabel={
            telegramState === "connected"
              ? "Connected"
              : telegramState === "pending"
                ? "Waiting for you to press Start in the bot"
                : telegramState === "unconfigured"
                  ? "Not configured on this deployment"
                  : "Not connected"
          }
          connected={telegramState === "connected"}
          note={
            telegramState === "unconfigured" || health?.telegram === false
              ? "The owner must set TELEGRAM_BOT_TOKEN, TELEGRAM_WEBHOOK_SECRET and FIREBASE_SERVICE_ACCOUNT_JSON (see docs/STORAGE_PLATFORM.md)."
              : "Files are stored in your private chat with the Cloudex bot — a vault, not your Telegram account's folders. Uploads ≤ ~4.5 MB (serverless limit); downloads ≤ 20 MB (Telegram bot API)."
          }
        >
          {telegramState !== "connected" && telegramState !== "unconfigured" ? (
            <button className="btn btn-sm btn-primary" type="button" onClick={() => void connectTelegram()}>
              Connect Telegram
            </button>
          ) : null}
          {telegramState === "connected" ? (
            <div className="form-actions">
              <span className="muted xsmall">
                {telegramUsage ? `${formatStorageBytes(telegramUsage.usedBytes)} in the vault` : ""}
              </span>
            </div>
          ) : null}
          {telegramLink ? (
            <div className="alert alert-info xsmall">
              <p>
                Open this link and press <strong>Start</strong> — the code is included and expires in{" "}
                {Math.max(0, Math.round((telegramLink.expiresAtMs - Date.now()) / 60000))} min:
              </p>
              <p>
                <a className="mono small" href={telegramLink.botUrl} target="_blank" rel="noreferrer">
                  {telegramLink.botUrl}
                </a>
              </p>
            </div>
          ) : null}
        </ProviderCard>

        <ProviderCard
          title="Google Drive"
          icon="🌐"
          statusLabel={
            gdriveState === "connected"
              ? "Connected"
              : gdriveState === "unconfigured" || health?.gdrive === false
                ? "Not configured on this deployment"
                : "Not connected"
          }
          connected={gdriveState === "connected"}
          note={
            gdriveState === "unconfigured" || health?.gdrive === false
              ? "The owner must set GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET and FIREBASE_SERVICE_ACCOUNT_JSON, and register the redirect URI in Google Cloud Console (see docs/STORAGE_PLATFORM.md)."
              : "Cloudex browses the folder it created in your Drive (minimal scope: it never sees the rest). Uploads ≤ ~4.5 MB via this deployment's serverless functions."
          }
        >
          {gdriveState !== "connected" ? (
            <button
              className="btn btn-sm btn-primary"
              type="button"
              onClick={() => void connectGdrive()}
              disabled={health?.gdrive === false}
            >
              Connect Google Drive
            </button>
          ) : (
            <div className="form-actions">
              <span className="muted xsmall">
                {gdriveUsage
                  ? `${formatStorageBytes(gdriveUsage.usedBytes)} used${gdriveUsage.totalBytes ? ` of ${formatStorageBytes(gdriveUsage.totalBytes)}` : ""}`
                  : ""}
              </span>
              <button className="btn btn-sm" type="button" onClick={() => void disconnectGdrive()}>
                Disconnect
              </button>
            </div>
          )}
        </ProviderCard>

        <ProviderCard
          title="More providers"
          icon="⧉"
          statusLabel="Architecture ready"
          connected={false}
          note="Any service implementing the Cloudex StorageProvider interface (list/upload/download/delete/rename/…) plugs into the same File Manager. Nothing is faked in the meantime."
        />
      </section>

      <section className="settings-section">
        <h3>Backup &amp; Sync</h3>
        <p className="muted xsmall">
          Backups run only when you start them — nothing uploads automatically. Restores never
          overwrite: a conflicting name in Cloudex Shared becomes a copy like "report (2).txt".
        </p>
        <div className="form-actions">
          <button
            className="btn btn-sm"
            type="button"
            onClick={() => void backupShared("telegram")}
            disabled={telegramState !== "connected"}
            title={telegramState === "connected" ? "" : "Connect the Telegram Vault first"}
          >
            Back up Cloudex Shared → Telegram
          </button>
          <button
            className="btn btn-sm"
            type="button"
            onClick={() => void backupShared("gdrive")}
            disabled={gdriveState !== "connected"}
            title={gdriveState === "connected" ? "" : "Connect Google Drive first"}
          >
            Back up Cloudex Shared → Google Drive
          </button>
          <button
            className="btn btn-sm"
            type="button"
            onClick={() => void restoreBackup("telegram")}
            disabled={telegramState !== "connected"}
          >
            Restore from Telegram backup
          </button>
          <button
            className="btn btn-sm"
            type="button"
            onClick={() => void restoreBackup("gdrive")}
            disabled={gdriveState !== "connected"}
          >
            Restore from Google Drive backup
          </button>
        </div>
      </section>

      <section className="settings-section">
        <h3>Transfer history</h3>
        {history.length === 0 ? (
          <p className="muted small">No transfers yet.</p>
        ) : (
          <div className="transfer-table" role="table">
            <div className="transfer-row transfer-head" role="row">
              <span>When</span>
              <span>File</span>
              <span>From → To</span>
              <span>Size</span>
              <span>Status</span>
            </div>
            {history.slice(0, 50).map((t) => (
              <div key={t.id} className="transfer-row" role="row">
                <span className="muted xsmall">{new Date(t.startedAtMs).toLocaleTimeString()}</span>
                <span className="mono xsmall">{t.source.name}{t.renamedTo ? ` → ${t.renamedTo}` : ""}</span>
                <span className="xsmall">
                  {t.source.provider} → {t.destination.provider}
                </span>
                <span className="xsmall">{formatStorageBytes(t.bytes)}</span>
                <span className={`state ${t.status === "done" ? "state-ok" : t.status === "failed" ? "state-warn" : "state-info"}`}>
                  {t.status}
                  {t.error ? ` — ${t.error.slice(0, 60)}` : ""}
                </span>
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}

function ProviderCard({
  title,
  icon,
  statusLabel,
  connected,
  note,
  children,
}: {
  title: string;
  icon: string;
  statusLabel: string;
  connected: boolean;
  note: string;
  children?: React.ReactNode;
}): JSX.Element {
  return (
    <div className={`provider-card ${connected ? "connected" : ""}`}>
      <div className="provider-card-head">
        <span className="provider-icon" aria-hidden="true">{icon}</span>
        <strong>{title}</strong>
        <span className={`provider-status ${connected ? "ok" : ""}`}>{statusLabel}</span>
      </div>
      <p className="muted xsmall">{note}</p>
      {children}
    </div>
  );
}

/** Collect all files under a provider path (for backup/restore). */
async function collectFiles(
  registry: ReturnType<typeof createRegistry>,
  provider: ProviderId,
  path: string,
): Promise<FileMeta[]> {
  const out: FileMeta[] = [];
  const walk = async (dir: string): Promise<void> => {
    const listing = await registry.getProvider(provider).listFiles(dir);
    for (const entry of listing) {
      if (entry.kind === "file") out.push(entry);
      else await walk(entry.path);
    }
  };
  await walk(path);
  return out;
}

/** A state ref that stays current across renders (for callbacks). */
function useRefState<T>(value: T): { current: T } {
  const ref = useRef(value);
  ref.current = value;
  return ref;
}
