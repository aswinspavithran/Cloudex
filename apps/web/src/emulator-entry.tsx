/**
 * Entry for /emulator.html — the dedicated, cross-origin isolated Windows 7
 * emulator page. Deliberately free of Firebase and other cross-origin
 * dependencies (see docs/BROWSER_COMPATIBILITY.md).
 *
 * Modes:
 *   ?mode=install  — the automatic installation session: the blank HDD and
 *                    the install ISO are both mounted (CD-first boot policy).
 *   ?mode=boot     — boot the installed Windows 7 HDD (no install media).
 *   (default)      — plain launcher settings (?disk= mount hint).
 */
import { StrictMode, useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { EmulatorControls } from "./windows7/EmulatorControls";
import { EmulatorViewport } from "./windows7/EmulatorViewport";
import { installHostUrl, loadSettings, hostUrl } from "./windows7/settings";
import { type DiskProbe, describeDiskProbe, loadInstallRecord, probeInstallDisk, saveInstallRecord } from "./windows7/storage/installStore";
import "./styles.css";

type EmulatorMode = "install" | "boot" | null;

function EmulatorPage(): JSX.Element {
  const settings = loadSettings();
  const modeParam = new URLSearchParams(window.location.search).get("mode");
  const mode: EmulatorMode =
    modeParam === "install" || modeParam === "boot" ? modeParam : null;
  const [installRecord, setInstallRecord] = useState(() =>
    mode ? loadInstallRecord() : null,
  );
  const [probe, setProbe] = useState<DiskProbe | null>(null);
  const [frameKey, setFrameKey] = useState(0);
  const [frameState, setFrameState] = useState<{ loaded: boolean; isolated: boolean | null }>({
    loaded: false,
    isolated: null,
  });
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const iframeRef = useRef<HTMLIFrameElement>(null);

  // Install/boot modes derive the host URL from the persisted install
  // session; anything else falls back to the plain launcher settings.
  const installUrl =
    installRecord && mode
      ? installHostUrl(
          { ...settings, ramMib: installRecord.ramMib },
          {
            hddName: installRecord.diskFileName,
            cdName: mode === "install" ? installRecord.isoFileName : null,
          },
        )
      : null;
  const url = installUrl ?? hostUrl(settings);

  useEffect(() => {
    if (!installRecord) return;
    let alive = true;
    void probeInstallDisk(installRecord).then((result) => {
      if (alive) setProbe(result);
    });
    return () => {
      alive = false;
    };
  }, [installRecord]);

  const reload = () => {
    setFrameState({ loaded: false, isolated: null });
    setFrameKey((k) => k + 1);
  };

  const markInstalled = () => {
    if (!installRecord) return;
    const next = { ...installRecord, phase: "installed" as const, completedAtMs: Date.now() };
    saveInstallRecord(next);
    setInstallRecord(next);
  };

  return (
    <div className="emulator-shell">
      <EmulatorControls url={url} onReload={reload} viewportRef={viewportRef} iframeRef={iframeRef} />

      {mode && installRecord ? (
        <div className="emulator-statusline install-bar" role="status">
          <strong>
            {mode === "install" ? "Windows 7 installation session" : "Booting installed Windows 7"}
          </strong>
          <span className="muted">
            disk <code className="mono">{installRecord.diskFileName}</code>
            {mode === "install" ? (
              <> · media <code className="mono">{installRecord.isoFileName}</code></>
            ) : null}
            {probe ? ` · ${describeDiskProbe(probe)}` : ""}
          </span>
          {mode === "install" && installRecord.phase !== "installed" ? (
            <button
              className="btn btn-sm"
              type="button"
              onClick={markInstalled}
              disabled={probe?.status !== "bootable"}
              title="Enabled once the disk has an active partition — then confirm here after Windows boots."
            >
              Installation finished
            </button>
          ) : null}
          <a className="btn btn-sm" href="/">
            Back to launcher
          </a>
        </div>
      ) : null}

      <div className="emulator-statusline" role="status">
        <span className={`dot ${frameState.loaded ? "on" : ""}`} aria-hidden="true" />
        {frameState.loaded ? "host loaded" : "loading host…"}
        {frameState.isolated !== null ? (
          <span className={frameState.isolated ? "ok" : "warn"}>
            {frameState.isolated
              ? "cross-origin isolated (SharedArrayBuffer enabled)"
              : "NOT isolated — SharedArrayBuffer unavailable; check the COOP/COEP headers"}
          </span>
        ) : null}
        <span className="muted mono small">
          vm={settings.vmRuntime} mem={settings.ramMib}MiB vram={settings.vramMib}MiB
          webgpu={settings.enableWebGPU ? "1" : "0"} log={settings.logLevel}
          {settings.diskName ? ` disk=${settings.diskName}` : ""}
        </span>
      </div>

      <div className="emulator-viewport" ref={viewportRef}>
        <EmulatorViewport url={url} frameKey={frameKey} iframeRef={iframeRef} onFrameState={setFrameState} />
      </div>

      <p className="emulator-footnote muted small">
        The embedded page is the Aero bring-up host — the genuine emulator (Rust→WASM machine,
        workers, VGA/WebGPU scanout). Configure the machine in its settings panel; the status line
        above shows the locked overrides Cloudex-OS applied.
      </p>
    </div>
  );
}

createRoot(document.getElementById("emulator-root")!).render(
  <StrictMode>
    <EmulatorPage />
  </StrictMode>,
);
