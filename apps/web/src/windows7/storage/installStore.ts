/**
 * Persistent state for the automatic Windows 7 installation flow.
 *
 * One install session is tracked at a time. The record survives browser
 * refreshes (localStorage) and the disk files it references live in OPFS
 * `images/` — so a refresh during the hours-long guest installation never
 * restarts it or corrupts the disk: the COW overlay keeps every guest write,
 * and on resume the machine boots the install media again (Windows setup
 * continues an in-progress installation it finds on disk).
 *
 * Completion detection is deliberately honest: the launcher probes the
 * installation disk's first sector (through the COW overlay) for a valid MBR
 * signature and an active partition — "blank" → "partitioned" → "bootable"
 * are observable facts. No step of this pipeline fakes Windows; the final
 * "installed" confirmation is the user's ("Windows booted") or the probe's
 * "bootable" state combined with a user confirmation, never a guess.
 */
import { type DirHandleLike, readDiskHead, readOverlayBlock0 } from "./diskStore";

export type InstallPhase =
  /** Disks created (blank HDD + imported ISO) but the machine has not started. */
  | "prepared"
  /** The emulator was launched into the install media; the guest is running setup. */
  | "installing"
  /** Installation confirmed complete — "Boot Windows 7" boots the HDD. */
  | "installed";

export interface Windows7InstallRecord {
  /** OPFS `images/` file name of the blank HDD (e.g. `win7.img`). */
  diskFileName: string;
  /** Display name of the HDD (no extension). */
  diskName: string;
  /** Logical HDD size in MiB. */
  sizeMib: number;
  /** OPFS `images/` file name of the validated Windows 7 ISO. */
  isoFileName: string;
  /** Guest RAM chosen for this install (MiB). */
  ramMib: number;
  phase: InstallPhase;
  createdAtMs: number;
  updatedAtMs: number;
  completedAtMs?: number;
}

const STORAGE_KEY = "cloudex.win7.install.v1";

export function loadInstallRecord(): Windows7InstallRecord | null {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<Windows7InstallRecord>;
    if (
      typeof parsed.diskFileName !== "string" ||
      typeof parsed.isoFileName !== "string" ||
      typeof parsed.sizeMib !== "number" ||
      typeof parsed.ramMib !== "number"
    ) {
      return null;
    }
    const phase: InstallPhase =
      parsed.phase === "prepared" || parsed.phase === "installing" || parsed.phase === "installed"
        ? parsed.phase
        : "prepared";
    return {
      diskFileName: parsed.diskFileName,
      diskName: typeof parsed.diskName === "string" ? parsed.diskName : parsed.diskFileName,
      sizeMib: parsed.sizeMib,
      isoFileName: parsed.isoFileName,
      ramMib: parsed.ramMib,
      phase,
      createdAtMs: typeof parsed.createdAtMs === "number" ? parsed.createdAtMs : Date.now(),
      updatedAtMs: typeof parsed.updatedAtMs === "number" ? parsed.updatedAtMs : Date.now(),
      completedAtMs: typeof parsed.completedAtMs === "number" ? parsed.completedAtMs : undefined,
    };
  } catch {
    return null;
  }
}

export function saveInstallRecord(record: Windows7InstallRecord): void {
  const clean: Windows7InstallRecord = { ...record, updatedAtMs: Date.now() };
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(clean));
  } catch {
    // Private mode / storage disabled: the session lives in memory only.
  }
}

export function clearInstallRecord(): void {
  try {
    localStorage.removeItem(STORAGE_KEY);
  } catch {
    // ignore
  }
}

export type DiskProbeStatus =
  /** The disk (or its overlay) cannot be read — OPFS error or missing files. */
  | "missing"
  /** No MBR signature: the disk is still blank (installation has not partitioned it). */
  | "blank"
  /** Valid MBR with partition entries, but none marked active (early setup). */
  | "partitioned"
  /** Valid MBR with an active partition — Windows setup marked the disk bootable. */
  | "bootable";

export interface DiskProbe {
  status: DiskProbeStatus;
  /** Where block 0 was read from: the COW overlay (normal) or the base image. */
  source: "overlay" | "base" | null;
  /** True when the MBR has at least one partition marked active (0x80). */
  activePartition: boolean;
  /** True when an NTFS/HPFS (type 0x07) partition entry exists. */
  ntfsPartition: boolean;
  /** True when the overlay has data for block 0 (any guest write happened). */
  overlayHasData: boolean;
}

/** Pure MBR analysis over the first 512 bytes of a disk. */
export function analyzeMbr(block0: Uint8Array | null): DiskProbe {
  const none: DiskProbe = {
    status: "blank",
    source: null,
    activePartition: false,
    ntfsPartition: false,
    overlayHasData: false,
  };
  if (!block0 || block0.byteLength < 512) {
    return { ...none, status: "blank" };
  }
  const signatureOk = block0[510] === 0x55 && block0[511] === 0xaa;
  let active = false;
  let ntfs = false;
  for (let i = 0; i < 4; i++) {
    const base = 446 + i * 16;
    const status = block0[base];
    const type = block0[base + 4];
    if (status === 0x80) active = true;
    if (type === 0x07) ntfs = true;
  }
  if (!signatureOk) {
    return { ...none, status: "blank" };
  }
  return {
    status: active ? "bootable" : "partitioned",
    source: null,
    activePartition: active,
    ntfsPartition: ntfs,
    overlayHasData: true,
  };
}

/**
 * Probe the installation disk's first sector as the guest sees it.
 *
 * Order: (1) the COW overlay — where all guest writes of an install live;
 * (2) the base image — for disks written directly. Returns `missing` when
 * neither can be read.
 */
export async function probeInstallDisk(
  record: Windows7InstallRecord,
  root?: DirHandleLike,
): Promise<DiskProbe> {
  const sizeBytes = record.sizeMib * 1024 * 1024;
  try {
    const overlay = await readOverlayBlock0(sizeBytes, root);
    if (overlay) {
      const probe = analyzeMbr(overlay.block0);
      return { ...probe, source: "overlay", overlayHasData: overlay.block0 !== null };
    }
  } catch {
    // fall through to the base image
  }
  const baseHead = await readDiskHead(record.diskFileName, 512, root);
  if (baseHead === null) {
    return {
      status: "missing",
      source: null,
      activePartition: false,
      ntfsPartition: false,
      overlayHasData: false,
    };
  }
  const probe = analyzeMbr(baseHead);
  return { ...probe, source: "base" };
}

/** Human-readable summary of a probe, for the wizard UI. */
export function describeDiskProbe(probe: DiskProbe): string {
  switch (probe.status) {
    case "missing":
      return "Disk not found (was it deleted?)";
    case "blank":
      return "Disk still blank — Windows setup has not partitioned it yet";
    case "partitioned":
      return `Disk partitioned (MBR present${probe.ntfsPartition ? ", NTFS partition" : ""}) — setup is early in the installation`;
    case "bootable":
      return `Active partition present${probe.ntfsPartition ? " (NTFS)" : ""} — Windows setup marked the disk bootable`;
  }
}
