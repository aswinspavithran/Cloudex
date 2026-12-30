/**
 * Windows7Launcher — the Windows 7 section of Cloudex-OS.
 *
 * Brings together the four launcher surfaces:
 *   • EmulatorSettings — machine configuration (RAM, VRAM, runtime, disk)
 *   • EmulatorStatus   — browser capability report
 *   • Disk manager     — create / import / export / delete OPFS virtual disks
 *   • ISO validation    — verify a legally obtained Windows 7 SP1 ISO before use
 *
 * "Start Windows 7" opens the dedicated isolated emulator page with the
 * settings applied as locked URL overrides on the embedded Aero host.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { formatBytes, safeDiskName } from "../lib/format";
import { isEmulatorBuildPresent } from "../lib/compat";
import {
  type DiskImageInfo,
  createBlankDisk,
  deleteDiskImage,
  exportDiskImage,
  importDiskFile,
  listDiskImages,
  storageEstimate,
} from "./storage/diskStore";
import { type IsoValidationReport, validateWindows7Iso } from "./iso/iso";
import { EmulatorSettings } from "./EmulatorSettings";
import { EmulatorStatus } from "./EmulatorStatus";
import { InstallWizard } from "./InstallWizard";
import { type Windows7Settings, loadSettings, saveSettings } from "./settings";

const DISK_SIZE_PRESETS_MIB = [2048, 4096, 8192, 16384, 32768, 65536];

export function Windows7Launcher(): JSX.Element {
  const [settings, setSettings] = useState<Windows7Settings>(() => loadSettings());
  const [disks, setDisks] = useState<DiskImageInfo[]>([]);
  const [quota, setQuota] = useState<{ usage: number; quota: number } | null>(null);
  const [emulatorAvailable, setEmulatorAvailable] = useState<boolean | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [isoReport, setIsoReport] = useState<IsoValidationReport | null>(null);
  const [diskAction, setDiskAction] = useState<string | null>(null);

  const newDiskNameRef = useRef<HTMLInputElement | null>(null);
  const newDiskSizeRef = useRef<HTMLSelectElement | null>(null);
  const importInputRef = useRef<HTMLInputElement | null>(null);
  const isoInputRef = useRef<HTMLInputElement | null>(null);

  const refreshDisks = useCallback(async () => {
    try {
      const [list, est] = await Promise.all([listDiskImages(), storageEstimate()]);
      setDisks(list);
      setQuota(est);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, []);

  useEffect(() => {
    void refreshDisks();
    let alive = true;
    isEmulatorBuildPresent().then((present) => {
      if (alive) setEmulatorAvailable(present);
    });
    return () => {
      alive = false;
    };
  }, [refreshDisks]);

  const patchSettings = (next: Windows7Settings) => {
    setSettings(next);
    saveSettings(next);
  };

  const startEmulator = () => {
    patchSettings(settings);
    window.location.assign("/emulator.html");
  };

  const onCreateBlank = async () => {
    const name = safeDiskName(newDiskNameRef.current?.value ?? "");
    const sizeMib = Number(newDiskSizeRef.current?.value ?? 0);
    if (!name) {
      setError("Enter a disk name (letters, digits, '.', '-', '_').");
      return;
    }
    setError(null);
    setBusy("Creating disk…");
    setDiskAction(null);
    try {
      await createBlankDisk(name, sizeMib, (written, total) => {
        setBusy(`Creating disk… ${(100 * (written / total)).toFixed(0)}%`);
      });
      await refreshDisks();
      if (newDiskNameRef.current) newDiskNameRef.current.value = "";
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  };

  const onImportDisk = async (file: File | undefined) => {
    if (!file) return;
    setError(null);
    setBusy(`Importing ${file.name}…`);
    setDiskAction(null);
    try {
      await importDiskFile(file, (written, total) => {
        setBusy(`Importing ${file.name}… ${(100 * (written / total)).toFixed(0)}%`);
      });
      await refreshDisks();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  };

  const onExportDisk = async (name: string) => {
    setError(null);
    setBusy(`Exporting ${name}… (the download starts once the file is read)`);
    setDiskAction(null);
    try {
      const blob = await exportDiskImage(name);
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = name;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 60_000);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  };

  const onDeleteDisk = async (name: string) => {
    setError(null);
    try {
      await deleteDiskImage(name);
      await refreshDisks();
      setDiskAction(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const onPickIso = async (file: File | undefined) => {
    if (!file) return;
    setError(null);
    setBusy(`Validating ${file.name}…`);
    setIsoReport(null);
    try {
      const report = await validateWindows7Iso(file);
      setIsoReport(report);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  };

  const quotaPercent =
    quota && quota.quota > 0 ? Math.min(100, (100 * quota.usage) / quota.quota) : null;

  return (
    <div className="launcher">
      <header className="launcher-header">
        <div>
          <h1>Windows 7</h1>
          <p className="muted">
            A genuine PC emulator (Aero — Rust→WASM CPU, full system devices) running in this
            browser tab. Bring your own disk image and your own Windows license.
          </p>
        </div>
        <div className="launch-button-wrap">
          <button
            className="btn btn-primary btn-lg"
            type="button"
            onClick={startEmulator}
            disabled={emulatorAvailable === false}
          >
            Start Windows 7
          </button>
          <p className="muted small">
            {emulatorAvailable === null
              ? "Checking the emulator build…"
              : emulatorAvailable
                ? "Opens the isolated emulator page."
                : "Emulator not built — run `pnpm build` first (docs/EMULATOR_SETUP.md)."}
          </p>
        </div>
      </header>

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

      <div className="launcher-grid">
        <InstallWizard settings={settings} emulatorAvailable={emulatorAvailable} />

        <EmulatorSettings settings={settings} onChange={patchSettings} disks={disks} />

        <section className="panel" aria-label="Virtual disks">
          <h2>Virtual disks</h2>
          <p className="muted small">
            Stored in your browser's private file system (OPFS, <code>images/</code>) — the same
            place the embedded Aero host reads. Nothing is uploaded anywhere; export to back up.
          </p>

          <table className="disk-table">
            <thead>
              <tr>
                <th>Name</th>
                <th>Size</th>
                <th>Actions</th>
              </tr>
            </thead>
            <tbody>
              {disks.length === 0 ? (
                <tr>
                  <td colSpan={3} className="muted">
                    No disks yet. Create a blank disk or import a raw image below.
                  </td>
                </tr>
              ) : (
                disks.map((disk) => (
                  <tr key={disk.name}>
                    <td className="mono">{disk.name}</td>
                    <td>{formatBytes(disk.sizeBytes)}</td>
                    <td>
                      <button className="btn btn-sm" type="button" onClick={() => void onExportDisk(disk.name)}>
                        Export
                      </button>{" "}
                      <button
                        className="btn btn-sm btn-danger"
                        type="button"
                        onClick={() => setDiskAction(diskAction === disk.name ? null : disk.name)}
                      >
                        Delete
                      </button>
                      {diskAction === disk.name ? (
                        <span className="confirm-inline">
                          delete permanently?
                          <button
                            className="btn btn-sm btn-danger"
                            type="button"
                            onClick={() => void onDeleteDisk(disk.name)}
                          >
                            yes
                          </button>
                          <button
                            className="btn btn-sm"
                            type="button"
                            onClick={() => setDiskAction(null)}
                          >
                            no
                          </button>
                        </span>
                      ) : null}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>

          <div className="form-grid">
            <label>
              New blank disk name
              <input ref={newDiskNameRef} type="text" placeholder="win7-disk" />
            </label>
            <label>
              Size
              <select ref={newDiskSizeRef} defaultValue="32768">
                {DISK_SIZE_PRESETS_MIB.map((mib) => (
                  <option key={mib} value={mib}>
                    {mib >= 1024 ? `${(mib / 1024).toFixed(0)} GiB` : `${mib} MiB`}
                  </option>
                ))}
              </select>
            </label>
            <div className="form-actions">
              <button className="btn" type="button" onClick={() => void onCreateBlank()}>
                Create blank disk
              </button>
              <button
                className="btn"
                type="button"
                onClick={() => importInputRef.current?.click()}
              >
                Import raw image…
              </button>
              <input
                ref={importInputRef}
                type="file"
                accept=".img,.vhd,.qcow2"
                hidden
                onChange={(e) => void onImportDisk(e.target.files?.[0])}
              />
            </div>
          </div>

          {quota ? (
            <div className="quota">
              <div
                className="quota-bar"
                role="progressbar"
                aria-valuenow={Math.round(quotaPercent ?? 0)}
                aria-valuemin={0}
                aria-valuemax={100}
              >
                <span
                  style={{
                    width: `${Math.max(2, quotaPercent ?? 0)}%`,
                    background:
                      (quotaPercent ?? 0) > 85 ? "var(--danger)" : "var(--accent-gradient)",
                  }}
                />
              </div>
              <span className="muted small">
                {formatBytes(quota.usage)} used of ~{formatBytes(quota.quota)} browser storage
              </span>
            </div>
          ) : null}
        </section>

        <EmulatorStatus />

        <section className="panel" aria-label="Installation media">
          <h2>Installation media (ISO)</h2>
          <p className="muted small">
            Cloudex-OS ships <strong>no Microsoft files</strong>. Select a Windows 7 SP1 ISO you
            legally obtained — it is validated locally in your browser and never uploaded. The
            Rust→WASM validator (cloudex-browser-bridge) checks the ISO 9660 structure, the El
            Torito boot record, and the Windows 7 installer payload entries.
          </p>
          <div className="form-actions">
            <button className="btn" type="button" onClick={() => isoInputRef.current?.click()}>
              Select Windows 7 ISO…
            </button>
            <input
              ref={isoInputRef}
              type="file"
              accept=".iso"
              hidden
              onChange={(e) => void onPickIso(e.target.files?.[0])}
            />
          </div>

          {isoReport ? (
            <div className={`iso-report ${isoReport.isWindows7Media ? "ok" : "bad"}`}>
              <h3>
                {isoReport.isWindows7Media
                  ? "✓ Valid Windows 7 SP1 installation media"
                  : "✗ Not recognized as Windows 7 SP1 installation media"}
              </h3>
              <p className="muted small">
                {isoReport.fileName} · {formatBytes(isoReport.fileSizeBytes)} · validator:{" "}
                {isoReport.engine}
                {isoReport.volumeLabel ? ` · volume "${isoReport.volumeLabel}"` : ""}
              </p>
              <ul className="check-list">
                {isoReport.checks.map((check) => (
                  <li key={check.id} className={check.pass ? "pass" : "fail"}>
                    <span className="check-mark" aria-hidden="true">
                      {check.pass ? "✓" : "✗"}
                    </span>
                    <span>
                      <strong>{check.label}</strong> — {check.detail}
                    </span>
                  </li>
                ))}
              </ul>
              <p className="muted small">
                {isoReport.isWindows7Media
                  ? "This media passed validation. Use the automatic installation wizard at the top of this page to install it onto a new virtual disk — or mount it yourself in the emulator host."
                  : "This file does not carry the Windows 7 boot manager and installer payload (BOOTMGR, SOURCES/BOOT.WIM, SOURCES/INSTALL.WIM). The emulator cannot install from it."}
              </p>
            </div>
          ) : null}
        </section>

        <section className="panel status-panel" aria-label="Current status">
          <h2>Current status — read this first</h2>
          <ul className="status-facts">
            <li>
              <strong>Genuine emulation:</strong> the machine core is a real x86-64 emulator
              (Rust→WASM) executing real firmware and boot sectors — verified by automated tests in
              this repository, in a real browser.
            </li>
            <li>
              <strong>Windows 7 desktop in the browser: not yet achieved.</strong> Aero's authors
              have proven the same core boots a real Windows 7 SP1 x64 guest to a full desktop
              <em> natively</em> (36 processes, near-full-screen scanout, ~19 billion instructions
              to the logon screen). The browser path still has open work: compiled guest drivers
              (AeroGPU WDDM) and browser boot verification. See docs/WINDOWS7_ARCHITECTURE.md for
              the exact blockers.
            </li>
            <li>
              <strong>What you can do today:</strong> boot the machine (BIOS → boot sector → VGA
              scanout) in your browser, manage virtual disks, validate Windows 7 media, and follow
              the bring-up path in the docs.
            </li>
            <li>
              <strong>Your computer is never a host.</strong> No agent, no remote VM, no rented
              server. Everything runs inside this tab.
            </li>
          </ul>
        </section>
      </div>
    </div>
  );
}
