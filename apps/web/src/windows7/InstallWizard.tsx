/**
 * InstallWizard — the automatic Windows 7 installation flow.
 *
 * Everything here is real storage work in the browser:
 *   1. The user picks a Windows 7 SP1 ISO they legally obtained. It is
 *      validated locally (ISO 9660 + El Torito + installer payload) and
 *      imported into OPFS `images/`.
 *   2. A blank raw virtual hard disk (`<name>.img`) is created — sparse, so
 *      a 64 GiB disk does not allocate 64 GiB.
 *   3. "Start installation" opens the isolated emulator page with the
 *      machine runtime locked, both disks mounted (blank HDD + install ISO)
 *      and a CD-first boot policy. The genuine Windows setup runs in the
 *      emulator; nothing about it is simulated by Cloudex-OS.
 *   4. Progress is observable through an MBR probe on the disk (through the
 *      COW overlay), and the session record survives refreshes — resuming
 *      never restarts the installation.
 *   5. "Boot Windows 7" reopens the emulator with only the HDD mounted.
 */
import { useCallback, useEffect, useState } from "react";
import { useAuth } from "../lib/firebase";
import { uidOf } from "../lib/account";
import { formatBytes } from "../lib/format";
import { createBlankDisk, deleteDiskImage, importDiskFile } from "./storage/diskStore";
import {
  type DiskProbe,
  type Windows7InstallRecord,
  clearInstallRecord,
  describeDiskProbe,
  loadInstallRecord,
  probeInstallDisk,
  saveInstallRecord,
} from "./storage/installStore";
import { type IsoValidationReport, validateWindows7Iso } from "./iso/iso";
import { type Windows7Settings, RAM_PRESETS_MIB } from "./settings";

const DISK_SIZE_PRESETS_MIB = [16384, 32768, 65536, 131072];

type WizardStep = "pick-iso" | "pick-disk" | "working" | "session";

function phaseLabel(phase: Windows7InstallRecord["phase"]): string {
  switch (phase) {
    case "prepared":
      return "Prepared — not started yet";
    case "installing":
      return "Installation running";
    case "installed":
      return "Windows 7 installed";
  }
}

export function InstallWizard({
  settings,
  emulatorAvailable,
}: {
  settings: Windows7Settings;
  emulatorAvailable: boolean | null;
}): JSX.Element {
  const { user, ready, configured } = useAuth();
  const uid = uidOf(user);
  const [record, setRecord] = useState<Windows7InstallRecord | null>(null);
  const [step, setStep] = useState<WizardStep>("pick-iso");

  useEffect(() => {
    // Load only once the account is known: while Firebase auth is still
    // restoring the session, uid would be "local" and the legacy-record
    // migration would adopt it under the wrong account.
    if (configured && !ready) return;
    const rec = loadInstallRecord(uid);
    setRecord(rec);
    setStep(rec ? "session" : "pick-iso");
  }, [uid, ready, configured]);
  const [isoFile, setIsoFile] = useState<File | null>(null);
  const [isoReport, setIsoReport] = useState<IsoValidationReport | null>(null);
  const [diskName, setDiskName] = useState("win7");
  const [diskSizeMib, setDiskSizeMib] = useState(32768);
  const [ramMib, setRamMib] = useState(settings.ramMib);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [probe, setProbe] = useState<DiskProbe | null>(null);

  const runProbe = useCallback(async (rec: Windows7InstallRecord | null) => {
    if (!rec) {
      setProbe(null);
      return;
    }
    const result = await probeInstallDisk(rec);
    setProbe(result);
    return result;
  }, []);

  useEffect(() => {
    if (record) void runProbe(record);
  }, [record, runProbe]);

  const onPickIso = async (file: File | undefined) => {
    if (!file) return;
    setError(null);
    setBusy(`Validating ${file.name}…`);
    setIsoReport(null);
    try {
      const report = await validateWindows7Iso(file);
      setIsoReport(report);
      if (report.isWindows7Media) {
        setIsoFile(file);
        setStep("pick-disk");
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  };

  const onStart = async () => {
    if (!isoFile) {
      setError("Select a validated Windows 7 ISO first.");
      return;
    }
    const safeName = diskName.trim().replace(/[^A-Za-z0-9._-]/g, "");
    if (!safeName) {
      setError("Enter a disk name (letters, digits, '.', '-', '_').");
      return;
    }
    setError(null);
    setStep("working");

    try {
      // 1. Import the ISO into OPFS (chunked, with progress).
      setBusy(`Importing ${isoFile.name}… 0%`);
      const iso = await importDiskFile(isoFile, (written, total) => {
        setBusy(`Importing ${isoFile.name}… ${(100 * (written / total)).toFixed(0)}%`);
      }, undefined, { asName: `win7iso-${uid}.iso` });

      // 2. Create the blank HDD — sparse, so this is instant even for 128 GiB.
      setBusy("Creating the blank virtual hard disk (sparse)…");
      const disk = await createBlankDisk(`${safeName}-${uid}`, diskSizeMib);

      // 3. Persist the install session so a refresh resumes instead of
      //    restarting, then open the emulator with both disks mounted.
      const rec: Windows7InstallRecord = {
        diskFileName: disk.name,
        diskName: safeName,
        sizeMib: diskSizeMib,
        isoFileName: iso.name,
        ramMib,
        phase: "installing",
        createdAtMs: Date.now(),
        updatedAtMs: Date.now(),
      };
      saveInstallRecord(rec, uid);
      setRecord(rec);
      setBusy(null);
      setStep("session");
      window.location.assign(`/emulator.html?mode=install&uid=${encodeURIComponent(uid)}&t=${Date.now()}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setBusy(null);
      setStep("pick-disk");
    }
  };

  const onResume = () => {
    if (!record) return;
    window.location.assign(`/emulator.html?mode=install&uid=${encodeURIComponent(uid)}&t=${Date.now()}`);
  };

  const onBootWindows = () => {
    if (!record) return;
    window.location.assign(`/emulator.html?mode=boot&uid=${encodeURIComponent(uid)}&t=${Date.now()}`);
  };

  const onMarkInstalled = () => {
    if (!record) return;
    const next: Windows7InstallRecord = {
      ...record,
      phase: "installed",
      completedAtMs: Date.now(),
    };
    saveInstallRecord(next, uid);
    setRecord(next);
  };

  const onDeleteInstall = async () => {
    if (!record) return;
    setError(null);
    try {
      await deleteDiskImage(record.diskFileName);
    } catch {
      // The base disk may already be gone; the record is cleared regardless.
    }
    clearInstallRecord(uid);
    setRecord(null);
    setProbe(null);
    setIsoFile(null);
    setIsoReport(null);
    setStep("pick-iso");
  };

  // ------------------------------------------------------------------
  // Existing session view
  // ------------------------------------------------------------------
  if (record && step === "session") {
    return (
      <section className="panel" aria-label="Windows 7 installation">
        <h2>Windows 7 installation</h2>
        <div className="install-session">
          <p>
            <strong>{phaseLabel(record.phase)}</strong> · disk{" "}
            <code className="mono">{record.diskFileName}</code> (
            {formatBytes(record.sizeMib * 1024 * 1024)}, sparse) · media{" "}
            <code className="mono">{record.isoFileName}</code> · RAM {record.ramMib} MiB
          </p>
          <p className={`probe ${probe ? probe.status : ""}`}>
            {probe ? describeDiskProbe(probe) : "Probing the disk…"}
          </p>
          <div className="form-actions">
            <button
              className="btn"
              type="button"
              onClick={() => void runProbe(record)}
              disabled={!probe && false}
            >
              Check disk
            </button>
            {record.phase !== "installed" ? (
              <>
                <button className="btn" type="button" onClick={onResume}>
                  Resume installation
                </button>
                <button
                  className="btn btn-primary"
                  type="button"
                  onClick={onMarkInstalled}
                  disabled={probe?.status !== "bootable"}
                  title={
                    probe?.status === "bootable"
                      ? "Mark this installation complete"
                      : "Enabled once the disk probe finds an active partition — Windows setup marks the disk bootable late in the installation."
                  }
                >
                  Installation finished
                </button>
              </>
            ) : null}
            <button
              className="btn btn-primary"
              type="button"
              onClick={onBootWindows}
              disabled={emulatorAvailable === false}
            >
              Boot Windows 7
            </button>
            <button className="btn btn-danger" type="button" onClick={() => void onDeleteInstall()}>
              Delete install data
            </button>
          </div>
          <p className="muted small">
            The machine is booted from the CD (El Torito) with the blank disk attached on the first
            start; Windows setup's own reboots are handled by the host coordinator, which switches
            to the hard disk automatically. Everything runs in this browser tab — no cloud VM, no
            host agent. The disk probe reads the first sector of the virtual disk through the
            copy-on-write overlay, so it shows real guest progress, not an estimate.
          </p>
        </div>
      </section>
    );
  }

  // ------------------------------------------------------------------
  // New-install flow
  // ------------------------------------------------------------------
  return (
    <section className="panel" aria-label="Install Windows 7">
      <h2>Install Windows 7 automatically</h2>
      <p className="muted small">
        Creates a blank virtual hard disk in your browser storage, imports your validated Windows 7
        ISO, and boots the genuine Windows setup inside the emulator. Bring your own ISO and your
        own Windows license — no Microsoft files are shipped or uploaded.
      </p>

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

      <div className="form-grid">
        <label>
          Step 1 — Windows 7 SP1 ISO (legally obtained)
          <input
            type="file"
            accept=".iso"
            onChange={(e) => void onPickIso(e.target.files?.[0])}
          />
        </label>
      </div>

      {isoReport ? (
        <div className={`iso-report ${isoReport.isWindows7Media ? "ok" : "bad"}`}>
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
        </div>
      ) : null}

      {step === "pick-disk" && isoFile ? (
        <div className="form-grid install-disk-form">
          <label>
            Step 2 — disk name
            <input
              type="text"
              value={diskName}
              onChange={(e) => setDiskName(e.target.value)}
              placeholder="win7"
            />
          </label>
          <label>
            Disk size (sparse — stored size grows only as Windows writes)
            <select
              value={diskSizeMib}
              onChange={(e) => setDiskSizeMib(Number(e.target.value))}
            >
              {DISK_SIZE_PRESETS_MIB.map((mib) => (
                <option key={mib} value={mib}>
                  {(mib / 1024).toFixed(0)} GiB
                </option>
              ))}
            </select>
          </label>
          <label>
            Guest RAM
            <select value={ramMib} onChange={(e) => setRamMib(Number(e.target.value))}>
              {RAM_PRESETS_MIB.map((mib) => (
                <option key={mib} value={mib}>
                  {mib} MiB
                </option>
              ))}
            </select>
          </label>
          <div className="form-actions">
            <button
              className="btn btn-primary btn-lg"
              type="button"
              onClick={() => void onStart()}
              disabled={emulatorAvailable === false}
            >
              Create disk and start installing Windows 7
            </button>
          </div>
          <p className="muted small">
            The disk is created blank and sparse (a 32 GiB disk starts at ~0 bytes of real
            storage). The ISO is copied into your browser's private file system first — nothing
            is uploaded anywhere. Installation runs entirely inside this browser tab and takes a
            long time (hours at interpreter speed); you can close the tab and resume later —
            the disk keeps every write.
          </p>
        </div>
      ) : null}
    </section>
  );
}
