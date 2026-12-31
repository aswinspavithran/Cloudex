/**
 * Entry for /emulator.html — the dedicated, cross-origin isolated Windows 7
 * emulator page. Deliberately free of Firebase and other cross-origin
 * dependencies (see docs/BROWSER_COMPATIBILITY.md).
 *
 * Modes:
 *   ?mode=install  — the automatic installation session: the blank HDD and
 *                    the install ISO are both mounted (CD-first boot policy).
 *                    The shared disk is deliberately NOT attached during
 *                    installation — Windows setup offers to format every
 *                    disk it sees, and the shared volume must stay safe.
 *   ?mode=boot     — boot the installed Windows 7 HDD (no install media).
 *                    Before booting: guest changes from the previous
 *                    Windows session are imported back into the Cloudex
 *                    Shared folder, then the folder is materialized into the
 *                    FAT32 shared image and attached as the IDE primary
 *                    master — Windows sees your shared files on a second
 *                    hard disk.
 *   ?uid=<id>      — the account id whose disks to use (the main app passes
 *                    it; default "local").
 *   (default)      — plain launcher settings (?disk= mount hint).
 */
import { StrictMode, useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { EmulatorControls } from "./windows7/EmulatorControls";
import { EmulatorViewport } from "./windows7/EmulatorViewport";
import { installHostUrl, loadSettings, hostUrl } from "./windows7/settings";
import {
  type DiskProbe,
  describeDiskProbe,
  loadInstallRecord,
  probeInstallDisk,
  saveInstallRecord,
} from "./windows7/storage/installStore";
import {
  exportSharedFolderToImage,
  importSharedImageToFolder,
} from "./shared/storage/sharedBridge";
import { sharedImageName } from "./shared/storage/sharedStore";
import { LOCAL_UID } from "./lib/account";
import "./styles.css";

type EmulatorMode = "install" | "boot" | null;
type SharedState = "skip" | "importing" | "exporting" | "ready" | "failed" | null;

function EmulatorPage(): JSX.Element {
  const settings = loadSettings();
  const params = new URLSearchParams(window.location.search);
  const modeParam = params.get("mode");
  const mode: EmulatorMode = modeParam === "install" || modeParam === "boot" ? modeParam : null;
  const uid = params.get("uid") ?? LOCAL_UID;

  const [installRecord, setInstallRecord] = useState(() => (mode ? loadInstallRecord(uid) : null));
  const [probe, setProbe] = useState<DiskProbe | null>(null);
  const [frameKey, setFrameKey] = useState(0);
  const [frameState, setFrameState] = useState<{ loaded: boolean; isolated: boolean | null }>({
    loaded: false,
    isolated: null,
  });
  const [url, setUrl] = useState<string | null>(null);
  const [sharedState, setSharedState] = useState<SharedState>(null);
  const [sharedNote, setSharedNote] = useState<string | null>(null);
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const iframeRef = useRef<HTMLIFrameElement>(null);

  // Boot mode: sync the shared folder (guest changes in, fresh image out),
  // then compute the host URL with the shared disk attached.
  useEffect(() => {
    if (!installRecord || !mode) {
      setUrl(hostUrl(settings));
      return;
    }
    let cancelled = false;
    void (async () => {
      let sharedDiskName: string | null = null;
      if (mode === "boot") {
        // 1. Import what Windows changed last time (no-op when unchanged).
        try {
          setSharedState("importing");
          const result = await importSharedImageToFolder(uid);
          if (result.skipped) {
            setSharedNote("No Windows-side changes to import.");
          } else {
            setSharedNote(
              `Imported from Windows: ${result.imported} new, ${result.updated} changed, ${result.deleted} deleted.`,
            );
          }
        } catch (err) {
          // Never block booting on an import failure — keep the folder as is.
          setSharedNote(
            `Could not import Windows-side changes (${err instanceof Error ? err.message : String(err)}). Your files here are untouched.`,
          );
        }
        // 2. Export the current folder into the shared FAT32 image.
        try {
          setSharedState("exporting");
          const result = await exportSharedFolderToImage(uid);
          sharedDiskName = result.fileName;
          setSharedState("ready");
          setSharedNote(
            `Cloudex Shared attached as a second hard disk (${result.fileCount} files). Inside Windows it appears as a drive labelled CLOUDEX.`,
          );
        } catch (err) {
          setSharedState("failed");
          setSharedNote(
            `Cloudex Shared could not be prepared for this session (${err instanceof Error ? err.message : String(err)}). Windows will start without the shared disk — your files are safe here.`,
          );
        }
      } else {
        setSharedState("skip");
        setSharedNote(
          "The shared disk is not attached during installation — Windows setup can format any disk it sees, and your shared files stay safe. It returns on your next normal boot.",
        );
      }
      if (cancelled) return;
      setUrl(
        installHostUrl(
          { ...settings, ramMib: installRecord.ramMib },
          {
            hddName: installRecord.diskFileName,
            cdName: mode === "install" ? installRecord.isoFileName : null,
            sharedDiskName,
            autoStart: true,
          },
        ),
      );
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [installRecord, mode, uid]);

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
    saveInstallRecord(next, uid);
    setInstallRecord(next);
  };

  return (
    <div className="emulator-shell">
      <EmulatorControls url={url ?? undefined} onReload={reload} viewportRef={viewportRef} iframeRef={iframeRef} />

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
          <a className="btn btn-sm" href="/boot-center">
            Return to Boot Center
          </a>
          <span className="muted xsmall">
            Leaving keeps every disk write (Windows resumes); the running machine itself stops.
          </span>
        </div>
      ) : (
        <a className="btn btn-sm emulator-back" href="/boot-center">
          Return to Boot Center
        </a>
      )}

      {sharedNote ? (
        <div className={`emulator-statusline shared-note ${sharedState === "failed" ? "warn" : ""}`} role="status">
          {sharedState === "importing" || sharedState === "exporting" ? (
            <span className="dot busy" aria-hidden="true" />
          ) : sharedState === "ready" ? (
            <span className="dot on" aria-hidden="true" />
          ) : null}
          {sharedNote}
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
          {sharedState === "ready" ? ` shared=${sharedImageName(uid)}` : ""}
        </span>
      </div>

      <div className="emulator-viewport" ref={viewportRef}>
        {url === null ? (
          <p className="muted shared-preparing" role="status">
            Preparing your shared files…
          </p>
        ) : (
          <EmulatorViewport url={url} frameKey={frameKey} iframeRef={iframeRef} onFrameState={setFrameState} />
        )}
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
