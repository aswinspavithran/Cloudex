/**
 * Live Windows 7 setup status, shared across routes within the SPA.
 *
 * The Boot Center card can honestly show "Validating ISO" only while a
 * validation is actually running: the setup page publishes its live phase
 * here (and clears it on unmount — an aborted validation stops counting),
 * and the Boot Center subscribes. A per-uid marker (`setupStarted`) records
 * that the account began setup at all, which distinguishes "Not installed"
 * from "ISO required" on the card.
 */

/** The live phase of the setup screen (not persisted — real-time only). */
export type SetupLivePhase = "idle" | "validating" | "importing";

interface Listener {
  (phase: SetupLivePhase): void;
}

let livePhase: SetupLivePhase = "idle";
const listeners = new Set<Listener>();

export function getSetupLivePhase(): SetupLivePhase {
  return livePhase;
}

export function setSetupLivePhase(phase: SetupLivePhase): void {
  livePhase = phase;
  for (const l of listeners) l(phase);
}

export function subscribeSetupLivePhase(listener: Listener): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Marker: this account opened the Windows 7 setup screen at least once. */
export function markSetupStarted(uid: string): void {
  try {
    localStorage.setItem(`cloudex.win7.setup.${uid}.v1`, JSON.stringify({ startedAtMs: Date.now() }));
  } catch {
    // ignore
  }
}

export function hasSetupStarted(uid: string): boolean {
  try {
    return localStorage.getItem(`cloudex.win7.setup.${uid}.v1`) !== null;
  } catch {
    return false;
  }
}

export function clearSetupStarted(uid: string): void {
  try {
    localStorage.removeItem(`cloudex.win7.setup.${uid}.v1`);
  } catch {
    // ignore
  }
}
