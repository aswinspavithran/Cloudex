/**
 * EmulatorControls — the control bar of the dedicated emulator page.
 *
 * Fullscreen, reload, focus capture and "open standalone" operate on the
 * EmulatorViewport that lives next to this component. Pause/resume and
 * start/stop of the *guest* itself live inside the embedded Aero host (its
 * machine panel owns the run loop); this bar scopes itself to page-level
 * controls, which is stated plainly rather than faked.
 */
import { useRef } from "react";

export interface EmulatorControlsProps {
  url: string | null | undefined;
  onReload: () => void;
  viewportRef: React.RefObject<HTMLDivElement | null>;
  iframeRef: React.RefObject<HTMLIFrameElement>;
}

export function EmulatorControls({
  url,
  onReload,
  viewportRef,
  iframeRef,
}: EmulatorControlsProps): JSX.Element {
  const fullscreenBusy = useRef(false);

  const enterFullscreen = async () => {
    const node = viewportRef.current;
    if (!node || fullscreenBusy.current) return;
    fullscreenBusy.current = true;
    try {
      if (document.fullscreenElement) {
        await document.exitFullscreen();
      } else {
        await node.requestFullscreen();
      }
    } catch {
      // Fullscreen can be rejected (iframe permissions, user gesture rules).
    } finally {
      fullscreenBusy.current = false;
    }
  };

  const focusEmulator = () => {
    iframeRef.current?.focus();
  };

  return (
    <div className="emulator-controls" role="toolbar" aria-label="Emulator controls">
      <a className="btn btn-ghost" href="/">
        ← Cloudex-OS
      </a>
      <div className="spacer" />
      <button className="btn" type="button" onClick={focusEmulator} title="Give the emulator keyboard focus (Esc returns focus here)">
        Capture keyboard
      </button>
      <button className="btn" type="button" onClick={onReload}>
        Restart machine
      </button>
      <button className="btn" type="button" onClick={() => void enterFullscreen()}>
        Fullscreen
      </button>
      <a
        className="btn btn-ghost"
        href={url ?? undefined}
        target="_blank"
        rel="noreferrer"
        aria-disabled={!url}
        onClick={(e) => {
          if (!url) e.preventDefault();
        }}
      >
        Open standalone ↗
      </a>
    </div>
  );
}
