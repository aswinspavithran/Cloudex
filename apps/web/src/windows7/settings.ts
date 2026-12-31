/**
 * Windows 7 launcher settings, persisted in localStorage.
 *
 * These settings are translated into the Aero browser host's locked URL
 * parameter overrides (the host reads `?mem=`, `?vram=`, `?vm=`, `?webgpu=`,
 * `?log=` and `?disk=` from apps/web/src/config/aero_config.ts upstream).
 * The mapping is 1:1 and validated on both sides.
 */
export type VmRuntime = "machine" | "legacy";
export type LogLevel = "trace" | "debug" | "info" | "warn" | "error";

export interface Windows7Settings {
  /** Guest RAM in MiB. Aero browser presets: 256/512/1024/2048/3072. */
  ramMib: number;
  /** VRAM aperture in MiB (AeroGPU BAR1 backing). */
  vramMib: number;
  /** `machine` = canonical full-system machine runtime (required for the Win7 storage topology). */
  vmRuntime: VmRuntime;
  enableWebGPU: boolean;
  logLevel: LogLevel;
  /** Initial mount hint for the host's Disk Manager (an OPFS `images/` entry). */
  diskName: string | null;
}

export const RAM_PRESETS_MIB = [256, 512, 1024, 2048, 3072] as const;
export const VRAM_PRESETS_MIB = [16, 32, 64, 128] as const;

export const DEFAULT_SETTINGS: Windows7Settings = {
  ramMib: 2048,
  vramMib: 64,
  vmRuntime: "machine",
  enableWebGPU: true,
  logLevel: "info",
  diskName: null,
};

const STORAGE_KEY = "cloudex.win7.settings.v1";

export function loadSettings(): Windows7Settings {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return { ...DEFAULT_SETTINGS };
    const parsed = JSON.parse(raw) as Partial<Windows7Settings>;
    const merged: Windows7Settings = {
      ...DEFAULT_SETTINGS,
      ...parsed,
    };
    return sanitizeSettings(merged);
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

export function saveSettings(settings: Windows7Settings): void {
  const clean = sanitizeSettings(settings);
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(clean));
  } catch {
    // Private mode / storage disabled: settings stay for this session only.
  }
}

export function sanitizeSettings(s: Windows7Settings): Windows7Settings {
  const ram = RAM_PRESETS_MIB.includes(s.ramMib as (typeof RAM_PRESETS_MIB)[number])
    ? s.ramMib
    : DEFAULT_SETTINGS.ramMib;
  const vram = VRAM_PRESETS_MIB.includes(s.vramMib as (typeof VRAM_PRESETS_MIB)[number])
    ? s.vramMib
    : DEFAULT_SETTINGS.vramMib;
  return {
    ramMib: ram,
    vramMib: vram,
    vmRuntime: s.vmRuntime === "legacy" ? "legacy" : "machine",
    enableWebGPU: typeof s.enableWebGPU === "boolean" ? s.enableWebGPU : true,
    logLevel: (["trace", "debug", "info", "warn", "error"] as const).includes(s.logLevel)
      ? s.logLevel
      : "info",
    diskName: typeof s.diskName === "string" ? s.diskName : null,
  };
}

/**
 * Build the query string the embedded Aero host understands (its own
 * "locked query overrides", parsed by apps/web/src/config/aero_config.ts).
 */
export function buildHostQuery(settings: Windows7Settings): string {
  const params = new URLSearchParams();
  params.set("vm", settings.vmRuntime);
  params.set("mem", String(settings.ramMib));
  params.set("vram", String(settings.vramMib));
  params.set("webgpu", settings.enableWebGPU ? "1" : "0");
  params.set("log", settings.logLevel);
  if (settings.diskName) {
    params.set("disk", settings.diskName);
  }
  return params.toString();
}

/** Full URL of the embedded host page for the given settings. */
export function hostUrl(settings: Windows7Settings): string {
  return `/win7/bringup.html?${buildHostQuery(settings)}`;
}

/**
 * URL of the embedded host page for the automatic Windows 7 installation
 * flow.
 *
 * Locks the machine runtime (the install storage topology — HDD + IDE
 * install media — only exists there) and mounts disks explicitly via the
 * host's `?hddDisk=` / `?cdDisk=` hints (patch 0002):
 *
 *  - With both `hddName` and `cdName`, the host boots CD-first (El Torito).
 *    Windows setup's internal reboots are handled by the host's coordinator,
 *    which auto-switches CD → HDD on the first guest reset.
 *  - With only `hddName`, the machine boots the installed Windows disk.
 *  - `sharedDiskName` additionally attaches the account's Cloudex Shared
 *    FAT32 volume as the IDE primary master (patch 0004) — Windows sees the
 *    shared files on a real secondary hard disk.
 *  - `autoStart` adds `?autoStart=1` (patch 0005) so the launched machine
 *    actually starts without a second click in the host panel.
 */
export function installHostUrl(
  settings: Windows7Settings,
  disks: {
    hddName?: string | null;
    cdName?: string | null;
    sharedDiskName?: string | null;
    autoStart?: boolean;
  },
): string {
  const params = new URLSearchParams();
  params.set("vm", "machine");
  params.set("mem", String(settings.ramMib));
  params.set("vram", String(settings.vramMib));
  params.set("webgpu", settings.enableWebGPU ? "1" : "0");
  params.set("log", settings.logLevel);
  if (disks.hddName) params.set("hddDisk", disks.hddName);
  if (disks.cdName) params.set("cdDisk", disks.cdName);
  if (disks.sharedDiskName) params.set("sharedDisk", disks.sharedDiskName);
  if (disks.autoStart) params.set("autoStart", "1");
  return `/win7/bringup.html?${params.toString()}`;
}
