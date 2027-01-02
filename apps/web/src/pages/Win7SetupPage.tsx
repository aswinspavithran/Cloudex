/**
 * Win7SetupPage — "Install Windows 7".
 *
 * The spec screen: upload a valid Windows 7 SP1 installation ISO. The
 * validation is real (ISO 9660 + El Torito + installer payload checks via
 * validateWindows7Iso), the import is chunked (the file is streamed into
 * OPFS — never fully loaded into memory, never uploaded anywhere), and the
 * created install session is per-account (disk + ISO names carry the uid).
 *
 * Returning users with an install in progress never re-upload: the session
 * view resumes the running installation directly.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { useAuth } from "../lib/firebase";
import { uidOf } from "../lib/account";
import { formatBytes } from "../lib/format";
import { isEmulatorBuildPresent } from "../lib/compat";
import { createBlankDisk, deleteDiskImage, importDiskFile } from "../windows7/storage/diskStore";
import {
  type DiskProbe,
  type Windows7InstallRecord,
  clearInstallRecord,
  describeDiskProbe,
  loadInstallRecord,
  probeInstallDisk,
  saveInstallRecord,
} from "../windows7/storage/installStore";
import { type IsoValidationReport, validateWindows7Iso } from "../windows7/iso/iso";
import { markSetupStarted, setSetupLivePhase } from "../windows7/storage/setupStatus";
import { type Windows7Settings, RAM_PRESETS_MIB, loadSettings } from "../windows7/settings";
import { applyTheme, loadSession } from "../cloudexos/session";

/**
 * Microsoft's Windows 7 support ended in January 2020 and the official
 * download pages no longer provide ISO files. This is the honest link: the
 * end-of-support page, which explains the options. Cloudex-OS never
 * distributes Microsoft software.
 */
const MICROSOFT_WIN7_PAGE = "https://www.microsoft.com/en-us/windows/windows-7-end-of-support";

const DISK_SIZE_PRESETS_MIB = [16384, 32768, 65536, 131072];

type Step = "upload" | "options" | "working" | "session";

export function Win7SetupPage(): JSX.Element {
  const { user, ready, configured } = useAuth();
  const uid = uidOf(user);

  const [settings] = useState<Windows7Settings>(() => loadSettings());
  const [record, setRecord] = useState<Windows7InstallRecord | null>(null);
  const [step, setStep] = useState<Step>("upload");
  const [isoFile, setIsoFile] = useState<File | null>(null);
  const [isoReport, setIsoReport] = useState<IsoValidationReport | null>(null);
  const [validating, setValidating] = useState<string | null>(null);
  const [diskSizeMib, setDiskSizeMib] = useState(32768);
  const [ramMib, setRamMib] = useState(settings.ramMib);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [probe, setProbe] = useState<DiskProbe | null>(null);
  const [emulatorAvailable, setEmulatorAvailable] = useState<boolean | null>(null);
  const fileInput = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    // Wait for the account: while Firebase auth is still restoring the
    // session, uid would be "local" and the legacy-record migration would
    // adopt it under the wrong account.
    if (configured && !ready) return;
    applyTheme(loadSession(uid).theme);
    const rec = loadInstallRecord(uid);
    setRecord(rec);
    setStep(rec ? "session" : "upload");
    if (!rec) markSetupStarted(uid);
    void Promise.resolve(isEmulatorBuildPresent()).then(setEmulatorAvailable);
  }, [uid, ready, configured]);

  useEffect(() => {
    if (!record) return;
    let alive = true;
    void probeInstallDisk(record).then((result) => {
      if (alive) setProbe(result);
    });
    return () => {
      alive = false;
    };
  }, [record]);

  // The live "Validating ISO" phase feeds the Boot Center card. Cleared on
  // unmount — navigating away aborts the validation, so it stops counting.
  useEffect(() => () => setSetupLivePhase("idle"), []);

  const onPickIso = useCallback(
    async (file: File | undefined) => {
      if (!file) return;
      setError(null);
      setIsoReport(null);
      // Keep the picked file regardless of the outcome: the user can retry
      // validation on the same selection without re-browsing.
      setIsoFile(file);
      setStep("upload");
      setSetupLivePhase("validating");
      setValidating(`Validating ${file.name}…`);
      try {
        const report = await validateWindows7Iso(file);
        setIsoReport(report);
        if (report.isWindows7Media) {
          setStep("options");
        } else {
          setError(
            report.error ??
              "This file does not look like Windows 7 SP1 installation media — see the failed checks below.",
          );
        }
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setValidating(null);
        setSetupLivePhase("idle");
      }
    },
    [],
  );

  const onContinue = async () => {
    if (!isoFile) {
      setError("Choose a validated Windows 7 ISO first.");
      return;
    }
    setError(null);
    setStep("working");
    try {
      // Import the ISO into the account's own OPFS namespace, chunked.
      setBusy(`Importing ${isoFile.name}… 0%`);
      const isoName = `win7iso-${uid}`;
      const iso = await importDiskFile(isoFile, (written, total) => {
        setBusy(`Importing ${isoFile.name}… ${((100 * written) / total).toFixed(0)}%`);
      }, undefined, { asName: `${isoName}.iso` });

      // Blank sparse HDD under the account's namespace.
      setBusy("Creating the blank virtual hard disk (sparse)…");
      const disk = await createBlankDisk(`win7-${uid}`, diskSizeMib);

      const rec: Windows7InstallRecord = {
        diskFileName: disk.name,
        diskName: disk.name.replace(/\.img$/, ""),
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
      setStep("options");
    }
  };

  const onDeleteInstall = async () => {
    if (!record) return;
    setError(null);
    setBusy("Deleting install data…");
    try {
      await deleteDiskImage(record.diskFileName);
      clearInstallRecord(uid);
      setRecord(null);
      setProbe(null);
      setIsoFile(null);
      setIsoReport(null);
      setStep("upload");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  };

  const canContinue = isoFile !== null && isoReport?.isWindows7Media === true && emulatorAvailable !== false;

  return (
    <div className="win7-setup">
      <div className="win7-setup-shell panel">
        <div className="win7-setup-head">
          <h1>Install Windows 7</h1>
          <p className="muted">
            To start your Windows 7 environment, upload a valid Windows 7 SP1 installation ISO.
          </p>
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

        {step === "session" && record ? (
          <div className="install-session">
            <p>
              <strong>
                {record.phase === "installing"
                  ? "Installation in progress"
                  : record.phase === "installed"
                    ? "Windows 7 installed"
                    : "Installation ready"}
              </strong>{" "}
              · disk <code className="mono">{record.diskFileName}</code> (
              {formatBytes(record.sizeMib * 1024 * 1024)}, sparse) · media{" "}
              <code className="mono">{record.isoFileName}</code> · RAM {record.ramMib} MiB
            </p>
            <p className={`probe ${probe ? probe.status : ""}`}>
              {probe ? describeDiskProbe(probe) : "Probing the disk…"}
            </p>
            <div className="form-actions">
              {record.phase !== "installed" ? (
                <button
                  className="btn btn-primary"
                  type="button"
                  onClick={() =>
                    window.location.assign(
                      `/emulator.html?mode=install&uid=${encodeURIComponent(uid)}&t=${Date.now()}`,
                    )
                  }
                  disabled={emulatorAvailable === false}
                >
                  {record.phase === "prepared" ? "Start installation" : "Resume installation"}
                </button>
              ) : (
                <button
                  className="btn btn-primary"
                  type="button"
                  onClick={() =>
                    window.location.assign(
                      `/emulator.html?mode=boot&uid=${encodeURIComponent(uid)}&t=${Date.now()}`,
                    )
                  }
                  disabled={emulatorAvailable === false}
                >
                  Boot Windows 7
                </button>
              )}
              <button className="btn btn-danger" type="button" onClick={() => void onDeleteInstall()}>
                Delete install data
              </button>
            </div>
            <p className="muted small">
              A returning user never re-uploads the ISO — the imported media and the virtual disk are
              kept in this browser's storage for your account, and the installation resumes where it
              stopped.
            </p>
          </div>
        ) : (
          <>
            <div className="win7-setup-grid">
              <div className="win7-preview" aria-hidden="true">
                <div className="win7-preview-art">
                  <span className="win7-flag" />
                </div>
                <p className="xsmall muted">Windows 7 SP1 · runs in the browser emulator</p>
              </div>

              <div className="win7-upload">
                <div
                  className={`dropzone ${validating ? "busy" : ""} ${isoReport ? (isoReport.isWindows7Media ? "ok" : "bad") : ""}`}
                  onClick={() => fileInput.current?.click()}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") fileInput.current?.click();
                  }}
                  role="button"
                  tabIndex={0}
                >
                  {isoFile ? (
                    <>
                      <strong className="mono">{isoFile.name}</strong>
                      <span className="muted small">{formatBytes(isoFile.size)}</span>
                    </>
                  ) : (
                    <>
                      <span className="dropzone-icon" aria-hidden="true">⬆</span>
                      <span>Drop the ISO here, or</span>
                    </>
                  )}
                </div>
                <input
                  ref={fileInput}
                  type="file"
                  accept=".iso"
                  className="visually-hidden"
                  onChange={(e) => void onPickIso(e.target.files?.[0])}
                />
                <div className="form-actions">
                  <button className="btn" type="button" onClick={() => fileInput.current?.click()}>
                    Browse files
                  </button>
                  <a className="btn" href={MICROSOFT_WIN7_PAGE} target="_blank" rel="noreferrer">
                    Find official Windows 7 ISO
                  </a>
                </div>
                {validating ? (
                  <div className="progress" role="status">
                    <span className="progress-bar" style={{ width: "60%" }} />
                    <span className="progress-label">{validating}</span>
                  </div>
                ) : isoFile && !isoReport?.isWindows7Media ? (
                  <div className="form-actions">
                    <button
                      className="btn"
                      type="button"
                      onClick={() => void onPickIso(isoFile)}
                      disabled={validating !== null}
                    >
                      Validate again
                    </button>
                  </div>
                ) : null}
                <p className="muted xsmall">
                  Microsoft no longer offers direct Windows 7 ISO downloads (support ended January
                  2020) — use installation media you legitimately own. The file is validated in your
                  browser and stored only in this browser's private storage; nothing is uploaded.
                </p>
              </div>
            </div>

            {isoReport ? (
              <div className={`iso-report ${isoReport.isWindows7Media ? "ok" : "bad"}`}>
                {isoReport.isWindows7Media ? (
                  <p className="iso-verdict ok" role="status">
                    ✓ Valid Windows 7 installation media — ISO 9660{isoReport.hasElTorito ? " + El Torito boot record" : ""}
                    {isoReport.fileLayer === "UDF" ? " + UDF file system" : ""},
                    bootable installer payload detected. Ready to continue.
                  </p>
                ) : isoReport.error ? (
                  <p className="iso-verdict bad" role="alert">
                    ✗ {isoReport.error}
                  </p>
                ) : null}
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
            ) : (
              <ul className="check-list requirements">
                <li><strong>Windows 7 SP1</strong> — install media with Service Pack 1 (x64 or x86).</li>
                <li><strong>Bootable ISO image</strong> — El Torito boot record; not a folder of copied files.</li>
                <li><strong>Valid structure</strong> — ISO 9660 or UDF file system with the Windows installer payload.</li>
                <li><strong>Enough free storage</strong> — the ISO is copied into browser storage first.</li>
                <li><strong>Your own Windows license</strong> — Cloudex-OS ships no Microsoft software.</li>
              </ul>
            )}

            {step === "options" ? (
              <div className="form-grid win7-options">
                <label>
                  Disk size (sparse — grows only as Windows writes)
                  <select value={diskSizeMib} onChange={(e) => setDiskSizeMib(Number(e.target.value))}>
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
              </div>
            ) : null}
          </>
        )}

        <div className="form-actions win7-setup-foot">
          <Link className="btn" to="/boot-center">
            Cancel
          </Link>
          {step === "options" || step === "upload" ? (
            <button
              className="btn btn-primary btn-lg"
              type="button"
              onClick={() => void onContinue()}
              disabled={!canContinue || busy !== null}
            >
              Continue
            </button>
          ) : null}
        </div>
      </div>
    </div>
  );
}
