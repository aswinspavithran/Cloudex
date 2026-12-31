/**
 * Local storage provider — the per-account OPFS Cloudex Shared tree.
 *
 * This is the same store the File Manager and Windows 7 shared-disk bridge
 * use (see sharedStore.ts / sharedBridge.ts), not a new one: "local files"
 * and "Cloudex Shared" are one tree, which is exactly why Windows 7 sees
 * them. Large operations stream through OPFS handles; downloads beyond
 * MAX_FILE_BYTES are refused honestly.
 */
import type { DirHandleLike } from "../windows7/storage/diskStore";
import {
  joinPath,
  ensureSharedTree,
  listSharedDir,
  readSharedFile,
  writeSharedFile,
  deleteSharedEntry,
  renameSharedEntry,
  createSharedFolder,
  sharedUsageBytes,
} from "../shared/storage/sharedStore";
import {
  type FileMeta,
  type ProgressFn,
  type ProviderCapabilities,
  type ProviderConnectionState,
  type ProviderId,
  type StorageProvider,
  type StorageUsage,
  UnsupportedOperationError,
  joinProviderPath,
  splitProviderPath,
} from "./types";

export const SHARED_VOLUME_BYTES = 260 * 1024 * 1024;

export class LocalStorageProvider implements StorageProvider {
  readonly id: ProviderId = "local";
  readonly label = "Cloudex Shared (this device)";
  readonly capabilities: ProviderCapabilities = {
    upload: true,
    download: true,
    renameInPlace: true,
    delete: true,
    createFolders: true,
    search: false, // listing-side search in the app
    usageReport: false, // fixed 260 MiB volume, not a service quota
  };

  /** `root` injects an OPFS-like handle (tests); the real browser uses OPFS. */
  constructor(
    private uid: string,
    private root?: DirHandleLike,
  ) {}

  async checkConnection(): Promise<ProviderConnectionState> {
    if (typeof navigator !== "undefined" && typeof navigator.storage?.getDirectory === "function") {
      return {
        provider: "local",
        status: "connected",
        detail: "Browser private storage (OPFS) — device-specific, never uploaded.",
        account: "this device",
      };
    }
    return {
      provider: "local",
      status: "unavailable",
      detail: "This browser does not expose OPFS — a modern desktop browser is required.",
    };
  }

  async listFiles(path: string): Promise<FileMeta[]> {
    await ensureSharedTree(this.uid, this.root);
    splitProviderPath(path);
    const entries = await listSharedDir(this.uid, path, this.root);
    return entries.map((e) => ({
      provider: "local" as const,
      path: joinPath(path, e.name),
      name: e.name,
      kind: e.kind,
      sizeBytes: e.sizeBytes,
      modifiedMs: e.lastModified,
    }));
  }

  async downloadFile(path: string, onProgress?: ProgressFn): Promise<Uint8Array> {
    const bytes = await readSharedFile(this.uid, path, this.root);
    onProgress?.(bytes.byteLength, bytes.byteLength);
    return bytes;
  }

  async uploadFile(path: string, data: Uint8Array | Blob): Promise<FileMeta> {
    const bytes = data instanceof Uint8Array ? data : new Uint8Array(await data.arrayBuffer());
    const size = await writeSharedFile(this.uid, path, bytes, this.root);
    return {
      provider: "local",
      path,
      name: path.split("/").pop() ?? path,
      kind: "file",
      sizeBytes: size,
      modifiedMs: Date.now(),
    };
  }

  async deleteFile(path: string): Promise<void> {
    await deleteSharedEntry(this.uid, path, { recursive: true }, this.root);
  }

  async renameFile(path: string, newName: string): Promise<FileMeta> {
    await renameSharedEntry(this.uid, path, newName, this.root);
    const parent = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";
    return {
      provider: "local",
      path: joinProviderPath(parent, newName),
      name: newName,
      kind: "file",
      sizeBytes: 0,
      modifiedMs: Date.now(),
    };
  }

  async createFolder(path: string): Promise<FileMeta> {
    await createSharedFolder(this.uid, path, this.root);
    return {
      provider: "local",
      path,
      name: path.split("/").pop() ?? path,
      kind: "dir",
      sizeBytes: 0,
      modifiedMs: Date.now(),
    };
  }

  async getFileMetadata(path: string): Promise<FileMeta | null> {
    const parent = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";
    const name = path.split("/").pop() ?? path;
    const listing = await this.listFiles(parent);
    return listing.find((f) => f.name === name) ?? null;
  }

  async getStorageUsage(): Promise<StorageUsage> {
    await ensureSharedTree(this.uid, this.root);
    const used = await sharedUsageBytes(this.uid, this.root);
    return {
      usedBytes: used,
      totalBytes: SHARED_VOLUME_BYTES,
      totalFromService: false,
    };
  }

  async searchFiles(): Promise<FileMeta[]> {
    // Listing-side search in the app — the OPFS API has no query surface.
    throw new UnsupportedOperationError("local", "searchFiles");
  }
}
