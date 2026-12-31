/**
 * Cloudex Shared — the per-user personal file space.
 *
 * One folder tree per account, rooted at `cloudex-shared/<uid>/` inside the
 * browser's Origin Private File System. The same tree is:
 *   - the "Cloudex Shared" location in the Cloudex OS file manager, and
 *   - the source of the FAT32 virtual disk that the Windows 7 emulator
 *     exposes inside the guest (see fat32.ts / sharedBridge.ts).
 *
 * Storage is same-device, browser-local (OPFS). Nothing is uploaded. Paths
 * are validated segment-by-segment — no `..`, no separators, no NUL — so a
 * hostile file name can never escape the user's tree.
 */
import type { DirHandleLike, FileHandleLike } from "../../windows7/storage/diskStore";

/** Default folders every account starts with. */
export const SHARED_DEFAULT_FOLDERS = [
  "Documents",
  "Pictures",
  "Videos",
  "Music",
  "Downloads",
  "Desktop",
  "Projects",
  "Other Files",
] as const;

/** The OPFS root directory that holds every account's shared tree. */
const SHARED_ROOT_DIR = "cloudex-shared";
const INIT_MARKER = ".cloudex-init";

const MAX_NAME = 120;
const MAX_FILE_BYTES = 256 * 1024 * 1024;

/** Validate a single path segment (folder or file name). */
export function validSharedName(name: string): boolean {
  if (!name || name.length > MAX_NAME) return false;
  if (name === "." || name === ".." || name === INIT_MARKER) return false;
  // Allow spaces and most printable characters, but nothing path-like or a
  // Windows-illegal character (the tree is mirrored into a FAT volume).
  return !/[\u0000-\u001f\\/:*?"<>|]/.test(name);
}

/** Parse and validate a `a/b/c` style path into segments. Throws on invalid. */
export function parseSharedPath(path: string): string[] {
  const segments = path.split("/").filter((s) => s.length > 0);
  if (segments.length === 0) return [];
  for (const seg of segments) {
    if (!validSharedName(seg)) {
      throw new Error(`Invalid path segment "${seg}" — letters, digits, spaces and ._- are allowed.`);
    }
  }
  return segments;
}

function opfsRootLike(root?: DirHandleLike): Promise<DirHandleLike> {
  if (root) return Promise.resolve(root);
  const nav = navigator as Navigator & {
    storage?: { getDirectory?: () => Promise<FileSystemDirectoryHandle> };
  };
  if (typeof nav.storage?.getDirectory !== "function") {
    throw new Error("OPFS is not available in this browser — shared storage requires a modern desktop browser.");
  }
  return nav.storage.getDirectory() as unknown as Promise<DirHandleLike>;
}

/** Resolve (and optionally create) the directory for a path inside a user's tree. */
async function userDir(
  uid: string,
  segments: string[],
  root?: DirHandleLike,
  create = true,
): Promise<DirHandleLike> {
  const base = await opfsRootLike(root);
  let dir = await base.getDirectoryHandle(SHARED_ROOT_DIR, { create });
  dir = await dir.getDirectoryHandle(uid, { create });
  for (const seg of segments) {
    dir = await dir.getDirectoryHandle(seg, { create });
  }
  return dir;
}

export interface SharedEntry {
  name: string;
  kind: "file" | "dir";
  sizeBytes: number;
  lastModified: number;
}

/** Ensure the account's tree exists and has the default folders. Idempotent. */
export async function ensureSharedTree(uid: string, root?: DirHandleLike): Promise<void> {
  const dir = await userDir(uid, [], root, true);
  try {
    await dir.getFileHandle(INIT_MARKER);
    return; // already initialized
  } catch {
    // fall through and initialize
  }
  for (const folder of SHARED_DEFAULT_FOLDERS) {
    await dir.getDirectoryHandle(folder, { create: true });
  }
  const handle = await dir.getFileHandle(INIT_MARKER, { create: true });
  const writable = await handle.createWritable();
  await writable.write(new TextEncoder().encode("initialized"));
  await writable.close();
}

/** List a directory inside the user's tree (`path = ""` is the root). */
export async function listSharedDir(uid: string, path = "", root?: DirHandleLike): Promise<SharedEntry[]> {
  const dir = await userDir(uid, parseSharedPath(path), root, false);
  const out: SharedEntry[] = [];
  for await (const entry of dir.values()) {
    if (entry.name === INIT_MARKER) continue;
    if (entry.kind === "directory") {
      out.push({ name: entry.name, kind: "dir", sizeBytes: 0, lastModified: 0 });
    } else {
      try {
        const file = await entry.getFile();
        out.push({
          name: entry.name,
          kind: "file",
          sizeBytes: file.size,
          lastModified: file.lastModified,
        });
      } catch {
        // skip unreadable entries
      }
    }
  }
  out.sort((a, b) => (a.kind === b.kind ? a.name.localeCompare(b.name) : a.kind === "dir" ? -1 : 1));
  return out;
}

async function fileHandleFor(
  uid: string,
  path: string,
  root: DirHandleLike | undefined,
  create: boolean,
): Promise<FileHandleLike> {
  const segments = parseSharedPath(path);
  if (segments.length === 0) throw new Error("A file name is required.");
  const name = segments.pop() as string;
  const dir = await userDir(uid, segments, root, create);
  return dir.getFileHandle(name, { create });
}

/** Read a file from the user's tree as bytes. */
export async function readSharedFile(
  uid: string,
  path: string,
  root?: DirHandleLike,
): Promise<Uint8Array> {
  const handle = await fileHandleFor(uid, path, root, false);
  const file = await handle.getFile();
  return new Uint8Array(await file.slice(0, MAX_FILE_BYTES + 1).arrayBuffer());
}

/** Read a shared file as text (for the Notepad app). */
export async function readSharedTextFile(uid: string, path: string, root?: DirHandleLike): Promise<string> {
  const bytes = await readSharedFile(uid, path, root);
  return new TextDecoder().decode(bytes);
}

/** Write bytes into a file (creates or replaces). Returns the final size. */
export async function writeSharedFile(
  uid: string,
  path: string,
  data: ArrayBuffer | Uint8Array,
  root?: DirHandleLike,
): Promise<number> {
  const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
  if (bytes.byteLength > MAX_FILE_BYTES) {
    throw new Error(`File too large for Cloudex Shared (${bytes.byteLength} bytes; limit ${MAX_FILE_BYTES}).`);
  }
  const handle = await fileHandleFor(uid, path, root, true);
  const writable = await handle.createWritable();
  await writable.write(bytes);
  await writable.close();
  return bytes.byteLength;
}

/** Create a folder. Fails if it already exists. */
export async function createSharedFolder(uid: string, path: string, root?: DirHandleLike): Promise<void> {
  const segments = parseSharedPath(path);
  if (segments.length === 0) throw new Error("A folder name is required.");
  const name = segments.pop() as string;
  const dir = await userDir(uid, segments, root, true);
  await dir.getDirectoryHandle(name, { create: false }).then(
    () => {
      throw new Error(`"${name}" already exists.`);
    },
    () => undefined,
  );
  await dir.getDirectoryHandle(name, { create: true });
}

/** Delete a file or folder (recursive). Returns the number of entries removed. */
export async function deleteSharedEntry(
  uid: string,
  path: string,
  opts: { recursive?: boolean } = {},
  root?: DirHandleLike,
): Promise<number> {
  const segments = parseSharedPath(path);
  if (segments.length === 0) throw new Error("The shared root cannot be deleted.");
  const name = segments.pop() as string;
  const dir = await userDir(uid, segments, root, false);
  // Count first (for the UI and for honest reporting).
  let count = 0;
  const handle = await dir.values();
  let isDirectory = false;
  let foundTarget = false;
  for await (const entry of handle) {
    if (entry.name !== name) continue;
    isDirectory = entry.kind === "directory";
    foundTarget = true;
    break;
  }
  if (!foundTarget) throw new Error(`"${path}" was not found.`);
  if (isDirectory) {
    const subtree = await listSharedDir(uid, path, root);
    if (subtree.length > 0 && !opts.recursive) {
      throw new Error(`"${name}" is not empty — delete it with its contents?`);
    }
    count = 1 + (await countEntries(uid, path, root));
  } else {
    count = 1;
  }
  await dir.removeEntry(name);
  return count;
}

async function countEntries(uid: string, path: string, root?: DirHandleLike): Promise<number> {
  let total = 0;
  for (const entry of await listSharedDir(uid, path, root)) {
    total += 1;
    if (entry.kind === "dir") total += await countEntries(uid, joinPath(path, entry.name), root);
  }
  return total;
}

/** Rename/move an entry within the same parent (simple rename). */
export async function renameSharedEntry(
  uid: string,
  path: string,
  newName: string,
  root?: DirHandleLike,
): Promise<void> {
  if (!validSharedName(newName)) throw new Error(`"${newName}" is not a valid name.`);
  const segments = parseSharedPath(path);
  if (segments.length === 0) throw new Error("The shared root cannot be renamed.");
  const oldName = segments.pop() as string;
  const dir = await userDir(uid, segments, root, false);
  if (oldName === newName) return;
  // Read-modify-write (OPFS has no atomic rename API).
  for await (const entry of dir.values()) {
    if (entry.name !== oldName) continue;
    if (entry.kind === "file") {
      const src = await entry.getFile();
      const data = new Uint8Array(await src.slice(0, MAX_FILE_BYTES + 1).arrayBuffer());
      await writeSharedFile(uid, joinPath(segments.join("/"), newName), data, root);
    } else {
      const dest = `${segments.join("/")}${segments.length ? "/" : ""}${newName}`;
      await createSharedFolder(uid, dest, root);
      await copyDirTree(uid, joinPath(segments.join("/"), oldName), dest, root);
    }
    await dir.removeEntry(oldName);
    return;
  }
  throw new Error(`"${path}" was not found.`);
}

async function copyDirTree(uid: string, from: string, to: string, root?: DirHandleLike): Promise<void> {
  for (const entry of await listSharedDir(uid, from, root)) {
    if (entry.kind === "file") {
      const data = await readSharedFile(uid, joinPath(from, entry.name), root);
      await writeSharedFile(uid, joinPath(to, entry.name), data, root);
    } else {
      const subTo = joinPath(to, entry.name);
      await createSharedFolder(uid, subTo, root);
      await copyDirTree(uid, joinPath(from, entry.name), subTo, root);
    }
  }
}

export function joinPath(parent: string, name: string): string {
  return parent ? `${parent}/${name}` : name;
}

/** Recursively walk the tree, invoking cb for every file. */
export async function walkSharedTree(
  uid: string,
  path: string,
  cb: (relPath: string, entry: SharedEntry) => Promise<void> | void,
  root?: DirHandleLike,
): Promise<void> {
  for (const entry of await listSharedDir(uid, path, root)) {
    const child = joinPath(path, entry.name);
    if (entry.kind === "file") {
      await cb(child, entry);
    } else {
      await walkSharedTree(uid, child, cb, root);
    }
  }
}

/** Total bytes used by the user's shared tree. */
export async function sharedUsageBytes(uid: string, root?: DirHandleLike): Promise<number> {
  let total = 0;
  await walkSharedTree(uid, "", (_relPath, entry) => {
    total += entry.sizeBytes;
  }, root);
  return total;
}

/** The OPFS file name of the user's shared FAT32 disk (under `images/`). */
export function sharedImageName(uid: string): string {
  return `cloudex-shared-${uid}.img`;
}
