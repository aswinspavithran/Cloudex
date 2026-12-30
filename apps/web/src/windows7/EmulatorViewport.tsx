/**
 * EmulatorViewport — the full-size browser viewport that hosts the genuine
 * Aero Windows 7 emulator.
 *
 * The embedded page is the Aero bring-up host (/win7/bringup.html), built
 * from the pinned submodule and served from the same origin. It is the real
 * emulator: Rust→WASM machine core, Web Workers, VGA/WebGPU scanout. There
 * are no screenshots or mock desktops anywhere in this pipeline.
 *
 * This page (emulator.html) and the embedded host are both served with
 * COOP/COEP so the host can use SharedArrayBuffer. Same-origin iframes
 * share the top-level document's browsing-context group, so the host's
 * workers are properly cross-origin isolated here.
 */
import { useEffect, useState } from "react";

export interface EmulatorViewportProps {
  url: string;
  frameKey: number;
  iframeRef: React.RefObject<HTMLIFrameElement>;
  onFrameState: (state: { loaded: boolean; isolated: boolean | null }) => void;
}

export function EmulatorViewport({
  url,
  frameKey,
  iframeRef,
  onFrameState,
}: EmulatorViewportProps): JSX.Element {
  const [buildPresent, setBuildPresent] = useState<boolean | null>(null);

  // Detect an unbuilt emulator bundle so the user gets instructions instead
  // of an empty frame.
  useEffect(() => {
    let alive = true;
    fetch("/win7/bringup.html", { method: "HEAD" })
      .then((res) => {
        if (alive) setBuildPresent(res.ok);
      })
      .catch(() => {
        if (alive) setBuildPresent(false);
      });
    return () => {
      alive = false;
    };
  }, []);

  const handleLoad = () => {
    let isolated: boolean | null = null;
    try {
      const win = iframeRef.current?.contentWindow;
      isolated = win ? (win as Window & { crossOriginIsolated?: boolean }).crossOriginIsolated ?? null : null;
    } catch {
      isolated = null;
    }
    onFrameState({ loaded: true, isolated });
  };

  if (buildPresent === false) {
    return (
      <div className="viewport-error">
        <h2>The emulator build is not present</h2>
        <p>
          <code>/win7/bringup.html</code> was not found. The Aero host app and its WebAssembly
          machine core are built from the pinned submodule at build time — nothing is committed to
          git.
        </p>
        <p>Build it locally with:</p>
        <pre>
          <code>pnpm build</code>
        </pre>
        <p className="muted">
          Requires Rust 1.92.0 and ~2 GB of free disk. See <code>docs/EMULATOR_SETUP.md</code>.
        </p>
      </div>
    );
  }

  return (
    <iframe
      key={frameKey}
      ref={iframeRef}
      className="emulator-frame"
      title="Windows 7 emulator (Aero host)"
      src={url}
      onLoad={handleLoad}
      allow="fullscreen"
    />
  );
}
