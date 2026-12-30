/**
 * Virtual disk management for the Cloudex-OS Windows 7 launcher.
 *
 * Guest disks live in the browser's Origin Private File System (OPFS) under
 * the `images/` directory — the same location the embedded Aero host's Disk
 * Manager reads (it "adopts" images it finds there). This module gives the
 * Cloudex launcher the same abilities natively: list, create blank, import,
 * export and delete.
 *
 * All disk data stays in the browser. Nothing is uploaded to Firestore or any
 * other backend — the emulator's virtual disks are yours and live on your
 * device, so back up anything you care about with the export button.
 */
import { safeDiskName } from "../../lib/format";

export interface WritableLike {
  write(data: ArrayBuffer | Uint8Array): Promise<void>;
  close(): Promise<void>;
}

export interface FileHandleLike {
  kind: "file";
  name: string;
  getFile(): Promise<File>;
  createWritable(options?: { keepExistingData?: boolean }): Promise<WritableLike>;
}

export interface DirHandleLike {
  kind: "directory";
  name: string;
  getDirectoryHandle(name: string, options?: { create?: boolean }): Promise<DirHandleLike>;
  getFileHandle(name: string, options?: { create?: boolean }): Promise<FileHandleLike>;
  removeEntry(name: string): Promise<void>;
  values(): AsyncIterableIterator<FileHandleLike | DirHandleLike>;
}

export interface DiskImageInfo {
  name: string;
  sizeBytes: number;
  lastModified: number;
}

export class OpfsUnavailableError extends Error {
  constructor() {
    super(
      "OPFS is not available in this browser. Chrome/Edge 102+ (desktop) or Firefox 111+ is required for virtual disk storage.",
    );
    this.name = "OpfsUnavailableError";
  }
}

async function opfsRoot(): Promise<DirHandleLike> {
  const nav = navigator as Navigator & {
    storage?: { getDirectory?: () => Promise<FileSystemDirectoryHandle> };
  };
  if (typeof nav.storage?.getDirectory !== "function") {
    throw new OpfsUnavailableError();
  }
  return (await nav.storage.getDirectory()) as unknown as DirHandleLike;
}

async function imagesDir(root?: DirHandleLike): Promise<DirHandleLike> {
  const dir = root ?? (await opfsRoot());
  return dir.getDirectoryHandle("images", { create: true });
}

/** List every disk image in the shared OPFS `images/` directory. */
export async function listDiskImages(root?: DirHandleLike): Promise<DiskImageInfo[]> {
  const dir = await imagesDir(root);
  const out: DiskImageInfo[] = [];
  for await (const entry of dir.values()) {
    if (entry.kind !== "file") continue;
    try {
      const file = await entry.getFile();
      out.push({
        name: entry.name,
        sizeBytes: file.size,
        lastModified: file.lastModified,
      });
    } catch {
      // A file that cannot be read (locked mid-import etc.) is skipped.
    }
  }
  out.sort((a, b) => b.lastModified - a.lastModified);
  return out;
}

/** Import a raw disk image file from the user's computer into OPFS. */
export async function importDiskFile(
  file: File,
  onProgress?: (writtenBytes: number, totalBytes: number) => void,
  root?: DirHandleLike,
): Promise<DiskImageInfo> {
  const name = safeDiskName(file.name);
  if (!name) {
    throw new Error(`"${file.name}" is not a valid disk image name (letters, digits, ".", "-", "_" only).`);
  }
  const dir = await imagesDir(root);
  const handle = await dir.getFileHandle(name, { create: true });
  const writable = await handle.createWritable();
  const chunkSize = 4 * 1024 * 1024;
  let offset = 0;
  try {
    while (offset < file.size) {
      const slice = file.slice(offset, Math.min(offset + chunkSize, file.size));
      const buffer = await slice.arrayBuffer();
      await writable.write(buffer);
      offset += buffer.byteLength;
      onProgress?.(offset, file.size);
    }
    if (file.size === 0) {
      await writable.write(new ArrayBuffer(0));
    }
  } finally {
    await writable.close();
  }
  return { name, sizeBytes: file.size, lastModified: Date.now() };
}

/** Create a blank (all-zero) raw disk image in OPFS. */
export async function createBlankDisk(
  name: string,
  sizeMib: number,
  onProgress?: (writtenBytes: number, totalBytes: number) => void,
  root?: DirHandleLike,
): Promise<DiskImageInfo> {
  const safe = safeDiskName(name);
  if (!safe) {
    throw new Error(`"${name}" is not a valid disk image name.`);
  }
  if (!Number.isInteger(sizeMib) || sizeMib < 1 || sizeMib > 131_072) {
    throw new Error("Disk size must be between 1 MiB and 128 GiB.");
  }
  const dir = await imagesDir(root);
  const handle = await dir.getFileHandle(`${safe}.raw`, { create: true });
  const writable = await handle.createWritable();
  const chunk = new Uint8Array(1024 * 1024); // 1 MiB of zeros
  const total = sizeMib * 1024 * 1024;
  let written = 0;
  try {
    while (written < total) {
      const n = Math.min(chunk.byteLength, total - written);
      await writable.write(n === chunk.byteLength ? chunk : chunk.subarray(0, n));
      written += n;
      onProgress?.(written, total);
    }
  } finally {
    await writable.close();
  }
  return { name: `${safe}.raw`, sizeBytes: total, lastModified: Date.now() };
}

/** Read a disk image back out of OPFS as a Blob (for download/backup). */
export async function exportDiskImage(name: string, root?: DirHandleLike): Promise<Blob> {
  const dir = await imagesDir(root);
  const handle = await dir.getFileHandle(name);
  return handle.getFile();
}

/** Delete a disk image from OPFS. This is permanent — export first if needed. */
export async function deleteDiskImage(name: string, root?: DirHandleLike): Promise<void> {
  const dir = await imagesDir(root);
  await dir.removeEntry(name);
}

/** Storage quota as reported by the browser. */
export async function storageEstimate(): Promise<{ usage: number; quota: number } | null> {
  try {
    const est = await navigator.storage?.estimate?.();
    if (!est) return null;
    return { usage: est.usage ?? 0, quota: est.quota ?? 0 };
  } catch {
    return null;
  }
}

/** Ask the browser to keep this origin's storage (disables auto-eviction). */
export async function requestPersistentStorage(): Promise<boolean> {
  try {
    return (await navigator.storage?.persist?.()) ?? false;
  } catch {
    return false;
  }
}
