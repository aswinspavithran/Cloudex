/**
 * Browser capability detection for the Windows 7 emulator.
 *
 * The emulator needs:
 *   - a secure context (HTTPS),
 *   - OPFS for virtual disks (IndexedDB fallback exists inside the host),
 *   - WebGPU for the accelerated graphics path (optional — VGA fallback),
 *   - cross-origin isolation (COOP/COEP) on the EMULATOR PAGE ONLY, which is
 *     what enables SharedArrayBuffer for its Web Workers.
 *
 * Note on `crossOriginIsolated` here: the launcher page itself is
 * deliberately NOT isolated (see docs/BROWSER_COMPATIBILITY.md — isolation
 * would break Firebase auth popups). The isolation check that matters is
 * performed on /emulator.html; this report captures what the current page
 * can observe, plus the features the emulator page will use.
 */
export interface CompatReport {
  secureContext: boolean;
  sharedArrayBuffer: boolean;
  crossOriginIsolated: boolean;
  webgpu: boolean;
  opfs: boolean;
  offscreenCanvas: boolean;
  hardwareConcurrency: number;
  deviceMemoryGb: number | null;
  storageUsageBytes: number | null;
  storageQuotaBytes: number | null;
}

export async function detectCompat(): Promise<CompatReport> {
  const nav = navigator as Navigator & {
    deviceMemory?: number;
    storage?: StorageManager & { getDirectory?: () => Promise<unknown> };
  };
  let storageUsageBytes: number | null = null;
  let storageQuotaBytes: number | null = null;
  try {
    const est = await navigator.storage?.estimate?.();
    if (est) {
      storageUsageBytes = est.usage ?? null;
      storageQuotaBytes = est.quota ?? null;
    }
  } catch {
    // estimate() can throw in private windows; leave the numbers null.
  }

  return {
    secureContext: typeof isSecureContext !== "undefined" ? isSecureContext : false,
    sharedArrayBuffer: typeof SharedArrayBuffer !== "undefined",
    crossOriginIsolated: typeof crossOriginIsolated !== "undefined" ? crossOriginIsolated : false,
    webgpu: "gpu" in navigator,
    opfs: typeof nav.storage?.getDirectory === "function",
    offscreenCanvas: typeof OffscreenCanvas !== "undefined",
    hardwareConcurrency: nav.hardwareConcurrency ?? 1,
    deviceMemoryGb: nav.deviceMemory ?? null,
    storageUsageBytes,
    storageQuotaBytes,
  };
}

/** Quick check used before opening the emulator page: is the built host present? */
export async function isEmulatorBuildPresent(): Promise<boolean> {
  try {
    const res = await fetch("/win7/bringup.html", { method: "HEAD" });
    return res.ok;
  } catch {
    return false;
  }
}
