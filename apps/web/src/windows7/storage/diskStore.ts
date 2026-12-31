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
  /**
   * Positional write (the File System Access API's
   * `write({ type: "write", position, data })` form). Used to extend a file
   * logically without allocating the skipped range — the basis of sparse
   * blank-disk creation. Implementations that do not support positional
   * writes throw, and callers fall back to sequential zero-fill.
   */
  writeAt?(position: number, data: ArrayBuffer | Uint8Array): Promise<void>;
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
  opts?: { asName?: string },
): Promise<DiskImageInfo> {
  // `asName` lets the caller namespace the stored image per account (e.g.
  // `win7iso-<uid>.iso`) so two accounts importing the same file never
  // overwrite each other's media. The extension is preserved.
  const name = safeDiskName(opts?.asName ?? file.name);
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

/**
 * Create a blank raw disk image in OPFS as `images/<name>.img`.
 *
 * The file extension matters: the Aero host's disk manager classifies legacy
 * OPFS images by extension (`.img` → format `raw`, kind `hdd`), and the
 * machine runtime only accepts HDDs with an explicit raw format — a `.raw`
 * extension would adopt as `format: "unknown"` and be refused.
 *
 * The disk is created **sparse** by default: a single zero byte is written at
 * the last logical offset, which extends the file to its full size without
 * allocating (or transferring) the zero-filled middle. Reads of the unwritten
 * range return zeros, which is exactly a blank disk. Browsers that do not
 * support positional writes fall back to a chunked sequential zero-fill.
 *
 * `onProgress` reports logical completion; with sparse creation the call is
 * effectively instant regardless of disk size.
 */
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
  const handle = await dir.getFileHandle(`${safe}.img`, { create: true });
  const writable = await handle.createWritable();
  const total = sizeMib * 1024 * 1024;
  try {
    if (writable.writeAt) {
      // Sparse path: extend the file to `total` bytes by writing one zero at
      // the last offset. The unwritten middle reads back as zeros.
      await writable.writeAt(total - 1, new Uint8Array([0]));
    } else {
      // Fallback: sequential zero-fill (allocates the full size).
      const chunk = new Uint8Array(1024 * 1024); // 1 MiB of zeros
      let written = 0;
      while (written < total) {
        const n = Math.min(chunk.byteLength, total - written);
        await writable.write(n === chunk.byteLength ? chunk : chunk.subarray(0, n));
        written += n;
        onProgress?.(written, total);
      }
    }
    onProgress?.(total, total);
  } finally {
    await writable.close();
  }
  return { name: `${safe}.img`, sizeBytes: total, lastModified: Date.now() };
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

/** Read the first `byteCount` bytes of a disk image in `images/` (or null). */
export async function readDiskHead(
  name: string,
  byteCount: number,
  root?: DirHandleLike,
): Promise<Uint8Array | null> {
  try {
    const dir = await imagesDir(root);
    const handle = await dir.getFileHandle(name);
    const file = await handle.getFile();
    const buf = await file.slice(0, byteCount).arrayBuffer();
    return new Uint8Array(buf);
  } catch {
    return null;
  }
}

export interface OverlayBlock0 {
  /** OPFS file name of the matched overlay (e.g. `<disk-id>.overlay.aerospar`). */
  overlayFileName: string;
  /** Logical disk size declared by the overlay header. */
  diskSizeBytes: number;
  /**
   * First 512 bytes of disk block 0 as seen through the overlay, or `null`
   * when block 0 is a hole (never written — reads as zeros).
   */
  block0: Uint8Array | null;
}

/**
 * Read disk block 0 through a copy-on-write overlay (`.aerospar`) stored next
 * to its base image in `images/`.
 *
 * The Aero host opens mounted HDDs in COW mode: guest writes land in an
 * `images/<disk-id>.overlay.aerospar` file while the base image stays
 * immutable. During a Windows installation the base stays blank, so probing
 * the overlay is how the launcher observes the installation's progress (MBR
 * signature, partition table) without going through the emulator.
 *
 * Overlays are matched by the logical disk size recorded in their header —
 * the disk id inside the file name is a host-internal UUID the launcher does
 * not know. The first size-matching overlay wins.
 *
 * `AEROSPAR` layout (see Aero `opfs_sparse.ts`): 64-byte header, then
 * `tableEntries` × u64le physical block offsets (0 = hole), then data
 * blocks. Only header fields + `table[0]` are read here.
 */
export async function readOverlayBlock0(
  diskSizeBytes: number,
  root?: DirHandleLike,
): Promise<OverlayBlock0 | null> {
  const dir = await imagesDir(root);
  let names: string[] = [];
  try {
    for await (const entry of dir.values()) {
      if (entry.kind === "file" && entry.name.endsWith(".overlay.aerospar")) {
        names.push(entry.name);
      }
    }
  } catch {
    return null;
  }
  names = names.sort();

  for (const name of names) {
    let file: File;
    try {
      const handle = await dir.getFileHandle(name);
      file = await handle.getFile();
    } catch {
      continue;
    }
    if (file.size < 64 + 8) continue;

    let bytes: Uint8Array;
    try {
      bytes = new Uint8Array(await file.slice(0, 72).arrayBuffer());
    } catch {
      continue;
    }
    const magic = new TextDecoder().decode(bytes.subarray(0, 8));
    if (magic !== "AEROSPAR") continue;
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const version = view.getUint32(8, true);
    if (version !== 1) continue;
    const overlayDiskSize = Number(view.getBigUint64(24, true));
    if (!Number.isSafeInteger(overlayDiskSize) || overlayDiskSize !== diskSizeBytes) continue;

    const block0Phys = Number(view.getBigUint64(64, true));
    if (!Number.isSafeInteger(block0Phys)) continue;
    if (block0Phys === 0) {
      // Block 0 was never written: reads as zeros.
      return { overlayFileName: name, diskSizeBytes: overlayDiskSize, block0: null };
    }
    if (file.size < block0Phys + 512) continue;
    try {
      const block0 = new Uint8Array(await file.slice(block0Phys, block0Phys + 512).arrayBuffer());
      return { overlayFileName: name, diskSizeBytes: overlayDiskSize, block0 };
    } catch {
      continue;
    }
  }
  return null;
}
