/**
 * The shared-folder bridge between Cloudex OS and the Windows 7 guest.
 *
 * Mechanism (real disk attachment, no guest drivers):
 *   - The user's Cloudex Shared folder tree (OPFS, per-account) is
 *     materialized into a FAT32 raw disk image (`images/cloudex-shared-<uid>.img`).
 *   - The emulator attaches that image as the IDE primary master disk
 *     (host patch 0004), so Windows 7 sees a second hard disk with a
 *     "CLOUDEX" volume and assigns it a drive letter — every file is a real
 *     read/write file inside the guest.
 *   - After a guest session, changes made in Windows are imported back into
 *     the folder (the image's newer mtime triggers the import).
 *
 * Conflict policy (documented honestly): per file path, last writer wins.
 *   - Launching Windows exports the current folder state into the image.
 *   - Guest-created/modified files are imported back into the folder.
 *   - Files deleted in the guest disappear from the folder; files deleted in
 *     Cloudex OS disappear from the image on the next export.
 *   - A file changed in BOTH places since the last sync keeps the guest
 *     version (the guest cannot re-read mid-session, so Cloudex OS edits
 *     are re-exported next launch anyway).
 */
import {
  type DirHandleLike,
  type FileHandleLike,
} from "../../windows7/storage/diskStore";
import { Fat32Volume } from "./fat32";
import {
  ensureSharedTree,
  listSharedDir,
  readSharedFile,
  sharedImageName,
  walkSharedTree,
  writeSharedFile,
  deleteSharedEntry,
  createSharedFolder,
} from "./sharedStore";

/** FAT32's minimum usable size with 4 KiB clusters (~256.5 MiB). */
export const SHARED_IMAGE_SIZE_BYTES = 260 * 1024 * 1024;

interface ExportedSnapshot {
  exportedAtMs: number;
  files: Array<{ path: string; sizeBytes: number; lastModified: number }>;
}

function snapshotKey(uid: string): string {
  return `cloudex.shared.export.${uid}`;
}

function loadSnapshot(uid: string): ExportedSnapshot | null {
  try {
    const raw = localStorage.getItem(snapshotKey(uid));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as ExportedSnapshot;
    if (typeof parsed.exportedAtMs !== "number" || !Array.isArray(parsed.files)) return null;
    return parsed;
  } catch {
    return null;
  }
}

function saveSnapshot(uid: string, snapshot: ExportedSnapshot): void {
  try {
    localStorage.setItem(snapshotKey(uid), JSON.stringify(snapshot));
  } catch {
    // Storage full/unavailable: sync still works, only guest-deletion
    // detection for the *next* import is degraded (documented in the UI).
  }
}

async function imagesDir(root?: DirHandleLike): Promise<DirHandleLike> {
  if (root) return root.getDirectoryHandle("images", { create: true });
  const nav = navigator as Navigator & {
    storage?: { getDirectory?: () => Promise<FileSystemDirectoryHandle> };
  };
  if (typeof nav.storage?.getDirectory !== "function") {
    throw new Error("OPFS is not available in this browser.");
  }
  const opfs = (await nav.storage.getDirectory()) as unknown as DirHandleLike;
  return opfs.getDirectoryHandle("images", { create: true });
}

export interface ExportResult {
  fileName: string;
  sizeBytes: number;
  fileCount: number;
}

/**
 * Materialize the user's shared folder into the FAT32 disk image, creating
 * or replacing the image. Called right before launching Windows 7.
 */
export async function exportSharedFolderToImage(uid: string, root?: DirHandleLike): Promise<ExportResult> {
  await ensureSharedTree(uid, root);

  const vol = Fat32Volume.create(SHARED_IMAGE_SIZE_BYTES, "CLOUDEX");
  const files: ExportedSnapshot["files"] = [];

  // Folders first (parents before children).
  const dirs = new Set<string>();
  const collectDirs = async (path: string): Promise<void> => {
    for (const entry of await listSharedDir(uid, path, root)) {
      if (entry.kind !== "dir") continue;
      const child = path ? `${path}/${entry.name}` : entry.name;
      dirs.add(child);
      await collectDirs(child);
    }
  };
  await collectDirs("");
  for (const dir of [...dirs].sort((a, b) => a.length - b.length)) {
    vol.createDir(dir);
  }

  // Then files.
  await walkSharedTree(uid, "", async (relPath, entry) => {
    const data = await readSharedFile(uid, relPath, root);
    vol.writeFile(relPath, data, new Date(entry.lastModified || Date.now()));
    files.push({ path: relPath, sizeBytes: entry.sizeBytes, lastModified: entry.lastModified });
  }, root);

  const dir = await imagesDir(root);
  const handle = await dir.getFileHandle(sharedImageName(uid), { create: true });
  const writable = await handle.createWritable();
  await writable.write(vol.bytes);
  await writable.close();

  saveSnapshot(uid, { exportedAtMs: Date.now(), files });
  return {
    fileName: sharedImageName(uid),
    sizeBytes: vol.bytes.byteLength,
    fileCount: files.length,
  };
}

/** True when the shared image has guest-side changes not yet imported. */
export async function sharedImageHasGuestChanges(uid: string, root?: DirHandleLike): Promise<boolean> {
  try {
    const dir = await imagesDir(root);
    const handle = await dir.getFileHandle(sharedImageName(uid), { create: false });
    const file = await handle.getFile();
    const snapshot = loadSnapshot(uid);
    if (!snapshot) return file.size > 0;
    return file.lastModified > snapshot.exportedAtMs;
  } catch {
    return false;
  }
}

export interface ImportResult {
  imported: number;
  updated: number;
  deleted: number;
  skipped: boolean;
}

/**
 * Import guest-side changes from the shared image back into the folder.
 * No-op when the image was not guest-modified since the last export.
 */
export async function importSharedImageToFolder(
  uid: string,
  root?: DirHandleLike,
): Promise<ImportResult> {
  const result: ImportResult = { imported: 0, updated: 0, deleted: 0, skipped: true };
  if (!(await sharedImageHasGuestChanges(uid, root))) return result;
  result.skipped = false;

  let bytes: ArrayBuffer;
  try {
    const dir = await imagesDir(root);
    const handle = await dir.getFileHandle(sharedImageName(uid), { create: false });
    bytes = await (await handle.getFile()).arrayBuffer();
  } catch {
    return result; // no image yet — nothing to import
  }

  const vol: Fat32Volume = Fat32Volume.open(bytes);

  // Current folder state.
  const folderFiles = new Map<string, { sizeBytes: number; lastModified: number }>();
  await walkSharedTree(uid, "", (path, entry) => {
    folderFiles.set(path, { sizeBytes: entry.sizeBytes, lastModified: entry.lastModified });
  }, root);

  const snapshot = loadSnapshot(uid);
  const snapshotFiles = new Map((snapshot?.files ?? []).map((f) => [f.path, f]));
  const exportedAt = snapshot?.exportedAtMs ?? 0;

  // Guest files: new or changed relative to the snapshot.
  const imageFiles = new Set<string>();
  const walkImage = async (path: string): Promise<void> => {
    for (const entry of vol.listDir(path)) {
      const child = path ? `${path}/${entry.name}` : entry.name;
      if (entry.kind === "dir") {
        await walkImage(child);
        continue;
      }
      imageFiles.add(child);
      const known = snapshotFiles.get(child);
      const folder = folderFiles.get(child);
      const guestChanged = !known || known.sizeBytes !== entry.sizeBytes;
      const folderChangedSinceExport = folder !== undefined && folder.lastModified > exportedAt;
      if (guestChanged || !folder) {
        const data = vol.readFile(child);
        if (data) {
          // Ensure parent folders exist on the Cloudex OS side.
          const segments = child.split("/");
          segments.pop();
          let acc = "";
          for (const seg of segments) {
            acc = acc ? `${acc}/${seg}` : seg;
            try {
              await createSharedFolder(uid, acc, root);
            } catch {
              // exists — fine
            }
          }
          await writeSharedFile(uid, child, data, root);
          if (!folder) result.imported++;
          else result.updated++;
        }
      } else if (folderChangedSinceExport) {
        // Folder version wins for now; the next export overwrites the image.
      }
    }
  };
  await walkImage("");

  // Guest deletions: files that were in the export snapshot, are absent from
  // the image, and were not modified in the folder since the export.
  for (const [path] of snapshotFiles) {
    if (imageFiles.has(path)) continue;
    const folder = folderFiles.get(path);
    if (!folder) continue;
    if (folder.lastModified > exportedAt) continue; // edited meanwhile — keep
    try {
      await deleteSharedEntry(uid, path, { recursive: true }, root);
      result.deleted++;
    } catch {
      // keep on failure — never silently lose data
    }
  }

  // Mark the import complete by advancing the snapshot time to now (the
  // folder now reflects the image; the next export rebuilds cleanly).
  const next: ExportedSnapshot = {
    exportedAtMs: Date.now(),
    files: [...imageFiles].sort().map((path) => {
      const folder = folderFiles.get(path);
      return {
        path,
        sizeBytes: folder?.sizeBytes ?? 0,
        lastModified: folder?.lastModified ?? 0,
      };
    }),
  };
  saveSnapshot(uid, next);
  return result;
}

/** Read a shared image's file without loading the whole volume (name only). */
export function getSharedImageFileName(uid: string): string {
  return sharedImageName(uid);
}

export type { DirHandleLike, FileHandleLike };
