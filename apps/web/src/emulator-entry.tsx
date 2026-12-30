/**
 * Entry for /emulator.html — the dedicated, cross-origin isolated Windows 7
 * emulator page. Deliberately free of Firebase and other cross-origin
 * dependencies (see docs/BROWSER_COMPATIBILITY.md).
 */
import { StrictMode, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { EmulatorControls } from "./windows7/EmulatorControls";
import { EmulatorViewport } from "./windows7/EmulatorViewport";
import { loadSettings, hostUrl } from "./windows7/settings";
import "./styles.css";

function EmulatorPage(): JSX.Element {
  const settings = loadSettings();
  const url = hostUrl(settings);
  const [frameKey, setFrameKey] = useState(0);
  const [frameState, setFrameState] = useState<{ loaded: boolean; isolated: boolean | null }>({
    loaded: false,
    isolated: null,
  });
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const iframeRef = useRef<HTMLIFrameElement>(null);

  const reload = () => {
    setFrameState({ loaded: false, isolated: null });
    setFrameKey((k) => k + 1);
  };

  return (
    <div className="emulator-shell">
      <EmulatorControls url={url} onReload={reload} viewportRef={viewportRef} iframeRef={iframeRef} />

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
