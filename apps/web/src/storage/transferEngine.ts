/**
 * Cross-provider transfer engine (Parts 7 & 8).
 *
 * The safe order the spec demands:
 *   1. download from the source (streamed in memory in chunks — providers
 *      keep their own limits),
 *   2. upload to the destination,
 *   3. VERIFY (size + SHA-256) that the destination holds the same bytes,
 *   4. only then — and only for a move — offer to delete the original,
 *      never automatically after an incomplete transfer.
 *
 * Conflicts are resolved with de-conflicted destination names
 * ("report (2).txt"), never silent overwrites. Every transfer is recorded
 * in per-account history (localStorage) with its real status.
 */
import { createHash } from "./hash";
import { appendTransfer, updateTransfer } from "./history";
import {
  type FileMeta,
  type ProgressFn,
  type ProviderId,
  type StorageProvider,
  type TransferEvent,
  type TransferRecord,
  deconflictedName,
  joinProviderPath,
} from "./types";

export interface TransferEngineDeps {
  getProvider(id: ProviderId): StorageProvider;
  onEvent?: (event: TransferEvent) => void;
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await createHash("SHA-256", bytes);
  return digest;
}

export interface TransferOptions {
  /** "move" deletes the source only after verified success — with a callback first. */
  kind: "copy" | "move" | "backup" | "restore";
  onProgress?: ProgressFn;
  /** Called before deleting a moved original; return false to keep it (safe default). */
  confirmSourceDelete?: (record: TransferRecord) => Promise<boolean> | boolean;
}

export interface TransferResult {
  record: TransferRecord;
  /** The meta of the stored destination file (name may be de-conflicted). */
  destination: FileMeta;
  sourceDeleted: boolean;
}

/**
 * Transfer one file between providers (or within one). Returns the real
 * outcome — including failures, after which the original is untouched.
 */
export async function transferFile(
  deps: TransferEngineDeps,
  file: FileMeta,
  destinationProvider: ProviderId,
  destinationDir: string,
  opts: TransferOptions,
): Promise<TransferResult> {
  const source = deps.getProvider(file.provider);
  const dest = deps.getProvider(destinationProvider);
  if (source.id === dest.id && file.path === joinProviderPath(destinationDir, file.name)) {
    throw new Error("Source and destination are identical.");
  }

  const id = `t-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  let record: TransferRecord = {
    id,
    source: { provider: file.provider, path: file.path, name: file.name },
    destination: { provider: destinationProvider, path: joinProviderPath(destinationDir, file.name), name: file.name },
    bytes: file.sizeBytes,
    status: "running",
    kind: opts.kind,
    startedAtMs: Date.now(),
  };
  appendTransfer(record);
  deps.onEvent?.({ record, phase: "start" });

  try {
    // 1. Download from the source.
    const bytes = await source.downloadFile(file.path, (done, total) => {
      deps.onEvent?.({ record: record!, phase: "progress", doneBytes: done, totalBytes: total });
      opts.onProgress?.(done, total);
    });

    // 2. De-conflict the destination name — never overwrite silently.
    const taken = new Set(
      (await dest.listFiles(destinationDir))
        .map((f) => f.name),
    );
    const finalName = deconflictedName(taken, file.name);
    const finalPath = joinProviderPath(destinationDir, finalName);
    if (finalName !== file.name) {
      record = { ...record!, destination: { ...record!.destination, path: finalPath, name: finalName }, renamedTo: finalName };
      updateTransfer(record);
    }

    // 3. Upload + verify.
    const uploaded = await dest.uploadFile(finalPath, bytes);
    const verify = async (): Promise<void> => {
      const meta = await dest.getFileMetadata(finalPath);
      if (!meta) throw new Error("Verification failed: the destination file is missing.");
      if (meta.sizeBytes !== bytes.byteLength) {
        throw new Error(
          `Verification failed: destination size ${meta.sizeBytes} ≠ source ${bytes.byteLength} bytes.`,
        );
      }
      // Byte-for-byte check for small files; hash for larger ones.
      const back = await dest.downloadFile(finalPath);
      const sourceHash = await sha256Hex(bytes);
      const destHash = await sha256Hex(back);
      if (sourceHash !== destHash) throw new Error("Verification failed: content hashes differ.");
    };
    await verify();
    deps.onEvent?.({ record, phase: "verify" });

    // 4. Move: offer source deletion — only now, only on request.
    let sourceDeleted = false;
    if (opts.kind === "move") {
      const allowed = opts.confirmSourceDelete ? await opts.confirmSourceDelete(record) : false;
      if (allowed) {
        await source.deleteFile(file.path);
        sourceDeleted = true;
      }
    }

    record = {
      ...record,
      status: "done",
      endedAtMs: Date.now(),
      bytes: uploaded.sizeBytes,
    };
    updateTransfer(record);
    deps.onEvent?.({ record, phase: "done" });
    return { record, destination: uploaded, sourceDeleted };
  } catch (err) {
    record = {
      ...record!,
      status: "failed",
      endedAtMs: Date.now(),
      error: err instanceof Error ? err.message : String(err),
    };
    updateTransfer(record);
    deps.onEvent?.({ record, phase: "failed" });
    throw err;
  }
}

/** Backup a whole folder to another provider (user-initiated only). */
export async function backupFolder(
  deps: TransferEngineDeps,
  provider: ProviderId,
  folderPath: string,
  destinationProvider: ProviderId,
  destinationDir: string,
  opts: { onProgress?: (done: number, total: number) => void; onFileStart?: (name: string) => void },
): Promise<{ done: number; failed: Array<{ name: string; error: string }> }> {
  const src = deps.getProvider(provider);
  const listing = await src.listFiles(folderPath);
  const files = listing.filter((f) => f.kind === "file");
  let done = 0;
  const failed: Array<{ name: string; error: string }> = [];
  for (const file of files) {
    opts.onFileStart?.(file.name);
    try {
      await transferFile(deps, file, destinationProvider, destinationDir, { kind: "backup" });
      done += 1;
    } catch (err) {
      failed.push({ name: file.name, error: err instanceof Error ? err.message : String(err) });
    }
    opts.onProgress?.(done + failed.length, files.length);
  }
  return { done, failed };
}
