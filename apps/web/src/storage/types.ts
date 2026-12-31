/**
 * The unified storage interface.
 *
 * Every Cloudex storage provider (local browser storage, Telegram Vault,
 * Google Drive, future adapters) implements `StorageProvider`. Operations an
 * underlying API genuinely cannot support throw `UnsupportedOperationError`
 * — the UI states this plainly instead of pretending the operation worked.
 *
 * A file's `FileMeta` always identifies its provider and owner, so listings
 * from different providers can be shown together while preserving the
 * original location.
 */

export type ProviderId = "local" | "telegram" | "gdrive";

/** Capability flags — surfaces what each provider really supports. */
export interface ProviderCapabilities {
  /** Copy/move INTO this provider (incoming transfers). */
  upload: boolean;
  /** Raw download of file bytes. */
  download: boolean;
  /** Server- or API-side rename (otherwise Cloudex metadata rename). */
  renameInPlace: boolean;
  delete: boolean;
  createFolders: boolean;
  search: boolean;
  /** Reports free/total storage from the service itself. */
  usageReport: boolean;
}

export interface FileMeta {
  /** Provider this file lives on. */
  provider: ProviderId;
  /** Path inside the provider's tree ("/" separated, "" = root). */
  path: string;
  /** Display name. */
  name: string;
  kind: "file" | "dir";
  sizeBytes: number;
  modifiedMs: number;
  /** Provider-native identifier (OPFS name, Telegram file_id, Drive fileId). */
  id?: string;
  /** True when the entry is stored via Cloudex metadata only (virtual). */
  virtual?: boolean;
}

export interface ProviderConnectionState {
  provider: ProviderId;
  status: "connected" | "not-connected" | "unavailable";
  /** Human-readable detail — never a fake success. */
  detail: string;
  /** Account label shown in the UI (email / Telegram name / "this device"). */
  account?: string;
}

export interface StorageUsage {
  /** Bytes used by the provider (or by the part Cloudex manages). */
  usedBytes: number;
  /** Total capacity when known; null when the service does not report it. */
  totalBytes: number | null;
  /** True when `totalBytes` comes from the service, not a fixed cap. */
  totalFromService: boolean;
}

/** Progress reporting for transfers and uploads. */
export type ProgressFn = (doneBytes: number, totalBytes: number) => void;

export class UnsupportedOperationError extends Error {
  readonly provider: ProviderId;
  readonly operation: string;
  constructor(provider: ProviderId, operation: string) {
    super(
      `${provider} does not support "${operation}" — this is a limitation of the provider, not a Cloudex error.`,
    );
    this.provider = provider;
    this.operation = operation;
    this.name = "UnsupportedOperationError";
  }
}

/** Thrown by adapters when the provider's server side is not configured. */
export class ProviderUnavailableError extends Error {
  readonly provider: ProviderId;
  constructor(provider: ProviderId, detail: string) {
    super(detail);
    this.provider = provider;
    this.name = "ProviderUnavailableError";
  }
}

export interface StorageProvider {
  readonly id: ProviderId;
  readonly label: string;
  readonly capabilities: ProviderCapabilities;

  /** Live connection state (never assume; ask). */
  checkConnection(): Promise<ProviderConnectionState>;
  /** List a directory (path "" = provider root). */
  listFiles(path: string): Promise<FileMeta[]>;
  /** Read a file. Small files resolve in memory; large files stream to OPFS. */
  downloadFile(path: string, onProgress?: ProgressFn): Promise<Uint8Array>;
  /** Upload bytes at a path (provider rules on naming apply). */
  uploadFile(path: string, data: Uint8Array | Blob, onProgress?: ProgressFn): Promise<FileMeta>;
  deleteFile(path: string): Promise<void>;
  /**
   * Rename in place when supported; adapters without server-side rename
   * implement it as a metadata change and say so via `capabilities`.
   */
  renameFile(path: string, newName: string): Promise<FileMeta>;
  createFolder(path: string): Promise<FileMeta>;
  /** Metadata for one entry, or null when absent. */
  getFileMetadata(path: string): Promise<FileMeta | null>;
  getStorageUsage(): Promise<StorageUsage>;
  /** Provider-side search when supported; otherwise throw and let the app search listings. */
  searchFiles(query: string): Promise<FileMeta[]>;
  /**
   * Providers may keep local metadata caches in sync (e.g. Telegram vault
   * listings). Default: no-op.
   */
  syncFiles?(): Promise<void>;
}

/** Common shape for cross-provider transfer records (Part 8). */
export type TransferStatus = "pending" | "running" | "done" | "failed" | "conflict";

export interface TransferRecord {
  id: string;
  /** Provider + path at transfer start. */
  source: { provider: ProviderId; path: string; name: string };
  destination: { provider: ProviderId; path: string; name: string };
  bytes: number;
  status: TransferStatus;
  kind: "copy" | "move" | "backup" | "restore";
  startedAtMs: number;
  endedAtMs?: number;
  error?: string;
  /** Set when the destination name had to be de-conflicted. */
  renamedTo?: string;
}

/** A transfer/backup engine event for UI toasts. */
export interface TransferEvent {
  record: TransferRecord;
  phase: "start" | "progress" | "verify" | "done" | "failed";
  doneBytes?: number;
  totalBytes?: number;
}

/** Deterministic de-conflicted name: "report.txt" -> "report (2).txt". */
export function deconflictedName(taken: Set<string>, name: string): string {
  if (!taken.has(name)) return name;
  const dot = name.lastIndexOf(".");
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot) : "";
  for (let i = 2; i < 1000; i++) {
    const candidate = `${stem} (${i})${ext}`;
    if (!taken.has(candidate)) return candidate;
  }
  return `${stem} (${Date.now()})${ext}`;
}

/** Format bytes for UI. */
export function formatStorageBytes(n: number): string {
  if (!Number.isFinite(n) || n < 0) return "—";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let value = n;
  let i = 0;
  while (value >= 1024 && i < units.length - 1) {
    value /= 1024;
    i += 1;
  }
  return `${value >= 100 || i === 0 ? Math.round(value) : value.toFixed(1)} ${units[i]}`;
}

/** Sanitize a single provider path segment (defensive; adapters re-check). */
export function safeSegment(segment: string): string {
  const clean = segment.replace(/[\u0000-\u001f\\/:*?"<>|]/g, "_").trim();
  return clean.length ? clean.slice(0, 120) : "_";
}

/** Split a provider path into validated segments. Throws on traversal. */
export function splitProviderPath(path: string): string[] {
  const segments = path.split("/").filter((s) => s.length > 0);
  for (const seg of segments) {
    if (seg === "." || seg === "..") throw new Error(`Invalid path segment "${seg}" (traversal).`);
    if (/[\u0000-\u001f\\:*?"<>|]/.test(seg)) {
      throw new Error(`Invalid characters in path segment "${seg}".`);
    }
  }
  return segments;
}

export function joinProviderPath(dir: string, name: string): string {
  return dir ? `${dir}/${name}` : name;
}
