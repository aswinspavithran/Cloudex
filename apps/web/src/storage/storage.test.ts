/**
 * Unified storage layer tests — interfaces, transfer engine, conflicts,
 * sorting/search. Providers are faked at the interface level; provider
 * integration with real Telegram/Google APIs is covered separately (and is
 * blocked without deployment credentials — see the final report).
 */
import { beforeEach, describe, expect, it } from "vitest";
import {
  type FileMeta,
  type ProgressFn,
  type ProviderCapabilities,
  type ProviderConnectionState,
  type ProviderId,
  type StorageProvider,
  type StorageUsage,
  UnsupportedOperationError,
  deconflictedName,
  joinProviderPath,
  splitProviderPath,
} from "./types";
import { backupFolder, transferFile } from "./transferEngine";
import { appendTransfer, clearTransfers, lastBackupAtMs, listTransfers, setCurrentUid } from "./history";
import { searchListing, sortFiles, createRegistry } from "./registry";
import { LocalStorageProvider, SHARED_VOLUME_BYTES } from "./localAdapter";
import type { DirHandleLike } from "../windows7/storage/diskStore";

const store = new Map<string, string>();
(globalThis as Record<string, unknown>).localStorage = {
  getItem: (key: string) => store.get(key) ?? null,
  setItem: (key: string, value: string) => void store.set(key, value),
  removeItem: (key: string) => void store.delete(key),
};

/** In-memory fake provider honouring the real interface contract. */
class FakeProvider implements StorageProvider {
  readonly id: ProviderId;
  readonly label: string;
  readonly capabilities: ProviderCapabilities = {
    upload: true,
    download: true,
    renameInPlace: true,
    delete: true,
    createFolders: true,
    search: false,
    usageReport: false,
  };
  files = new Map<string, Uint8Array>();
  failDownloads = false;

  constructor(id: ProviderId, seed: Record<string, string> = {}) {
    this.id = id;
    this.label = id;
    for (const [path, content] of Object.entries(seed)) {
      this.files.set(path, new TextEncoder().encode(content));
    }
  }
  async checkConnection(): Promise<ProviderConnectionState> {
    return { provider: this.id, status: "connected", detail: "fake" };
  }
  async listFiles(path: string): Promise<FileMeta[]> {
    const names = new Set<string>();
    for (const key of this.files.keys()) {
      if (!key.startsWith(path ? `${path}/` : "")) continue;
      const rest = path ? key.slice(path.length + 1) : key;
      const first = rest.split("/")[0];
      if (first) names.add(first);
    }
    return [...names].map((name) => {
      const full = joinProviderPath(path, name);
      const isDir = ![...this.files.keys()].includes(full);
      return {
        provider: this.id,
        path: full,
        name,
        kind: isDir ? ("dir" as const) : ("file" as const),
        sizeBytes: this.files.get(full)?.byteLength ?? 0,
        modifiedMs: 1000,
      };
    });
  }
  async downloadFile(path: string, _onProgress?: ProgressFn): Promise<Uint8Array> {
    if (this.failDownloads) throw new Error("simulated network failure");
    const data = this.files.get(path);
    if (!data) throw new Error(`"${path}" was not found.`);
    return data;
  }
  async uploadFile(path: string, data: Uint8Array | Blob): Promise<FileMeta> {
    const bytes = data instanceof Uint8Array ? data : new Uint8Array(await data.arrayBuffer());
    this.files.set(path, bytes);
    return { provider: this.id, path, name: path.split("/").pop() as string, kind: "file", sizeBytes: bytes.byteLength, modifiedMs: Date.now() };
  }
  async deleteFile(path: string): Promise<void> {
    this.files.delete(path);
  }
  async renameFile(path: string, newName: string): Promise<FileMeta> {
    const data = this.files.get(path);
    if (!data) throw new Error("not found");
    const parent = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";
    this.files.delete(path);
    this.files.set(joinProviderPath(parent, newName), data);
    return { provider: this.id, path: joinProviderPath(parent, newName), name: newName, kind: "file", sizeBytes: data.byteLength, modifiedMs: Date.now() };
  }
  async createFolder(path: string): Promise<FileMeta> {
    return { provider: this.id, path, name: path.split("/").pop() as string, kind: "dir", sizeBytes: 0, modifiedMs: Date.now() };
  }
  async getFileMetadata(path: string): Promise<FileMeta | null> {
    const data = this.files.get(path);
    return data
      ? { provider: this.id, path, name: path.split("/").pop() as string, kind: "file", sizeBytes: data.byteLength, modifiedMs: 1000 }
      : null;
  }
  async getStorageUsage(): Promise<StorageUsage> {
    let used = 0;
    for (const v of this.files.values()) used += v.byteLength;
    return { usedBytes: used, totalBytes: 1000, totalFromService: false };
  }
  async searchFiles(): Promise<FileMeta[]> {
    throw new UnsupportedOperationError(this.id, "searchFiles");
  }
}

function meta(provider: ProviderId, path: string, sizeBytes = 12): FileMeta {
  return {
    provider,
    path,
    name: path.split("/").pop() as string,
    kind: "file",
    sizeBytes,
    modifiedMs: 1000,
  };
}

describe("path + name helpers", () => {
  it("rejects traversal and control characters", () => {
    expect(() => splitProviderPath("a/../b")).toThrow();
    expect(() => splitProviderPath("a/b:c")).toThrow();
    expect(splitProviderPath("Documents/notes.txt")).toEqual(["Documents", "notes.txt"]);
  });

  it("de-conflicts duplicate names deterministically", () => {
    expect(deconflictedName(new Set(["a.txt"]), "a.txt")).toBe("a (2).txt");
    expect(deconflictedName(new Set(["a.txt", "a (2).txt"]), "a.txt")).toBe("a (3).txt");
    expect(deconflictedName(new Set(["b.txt"]), "a.txt")).toBe("a.txt");
    expect(deconflictedName(new Set(["archive"]), "archive")).toBe("archive (2)");
  });
});

describe("transfer engine", () => {
  const local = new FakeProvider("local", { "Documents/report.txt": "hello world" });
  const tg = new FakeProvider("telegram", { "Documents/report.txt": "old telegram copy" });
  const deps = { getProvider: (id: ProviderId) => (id === "local" ? local : tg) };

  beforeEach(() => {
    clearTransfers("u1");
    setCurrentUid("u1");
    local.files.set("Documents/report.txt", new TextEncoder().encode("hello world"));
    tg.files.delete("Documents/report (2).txt");
  });

  it("copies between providers, verifies, and never touches the source", async () => {
    const result = await transferFile(deps, meta("local", "Documents/report.txt"), "telegram", "Documents", {
      kind: "copy",
    });
    expect(result.record.status).toBe("done");
    expect(result.record.renamedTo).toBe("report (2).txt"); // destination already had one
    expect(tg.files.get("Documents/report (2).txt") && true).toBe(true);
    expect(result.sourceDeleted).toBe(false);
    expect(local.files.has("Documents/report.txt")).toBe(true); // original kept
    const history = listTransfers("u1");
    expect(history[0].status).toBe("done");
    expect(history[0].destination.provider).toBe("telegram");
  });

  it("deletes the moved original ONLY after confirmed success", async () => {
    const result = await transferFile(deps, meta("local", "Documents/report.txt"), "telegram", "", {
      kind: "move",
      confirmSourceDelete: () => false, // user declines → original kept
    });
    expect(result.sourceDeleted).toBe(false);
    expect(local.files.has("Documents/report.txt")).toBe(true);

    const result2 = await transferFile(deps, meta("local", "Documents/report.txt"), "telegram", "Backup", {
      kind: "move",
      confirmSourceDelete: () => true,
    });
    expect(result2.sourceDeleted).toBe(true);
    expect(local.files.has("Documents/report.txt")).toBe(false);
  });

  it("never deletes the original after a failed transfer", async () => {
    tg.failDownloads = false;
    const failing = new FakeProvider("telegram");
    failing.failDownloads = true;
    const depsFail = { getProvider: (id: ProviderId) => (id === "local" ? local : failing) };
    await expect(
      transferFile(depsFail, meta("local", "Documents/report.txt"), "telegram", "", { kind: "move", confirmSourceDelete: () => true }),
    ).rejects.toThrow(/network failure/);
    expect(local.files.has("Documents/report.txt")).toBe(true); // untouched
    expect(listTransfers("u1")[0].status).toBe("failed");
  });

  it("fails verification when the destination corrupts content", async () => {
    const corrupt = new FakeProvider("telegram");
    corrupt.uploadFile = async (path: string, data: Uint8Array | Blob) => {
      const bytes = data instanceof Uint8Array ? data : new Uint8Array(await data.arrayBuffer());
      corrupt.files.set(path, new Uint8Array(bytes.byteLength).fill(0xff)); // wrong bytes
      return { provider: "telegram" as const, path, name: path, kind: "file" as const, sizeBytes: bytes.byteLength, modifiedMs: 1 };
    };
    const depsCorrupt = { getProvider: (id: ProviderId) => (id === "local" ? local : corrupt) };
    await expect(
      transferFile(depsCorrupt, meta("local", "Documents/report.txt"), "telegram", "", { kind: "copy" }),
    ).rejects.toThrow(/hashes differ/);
  });

  it("backs up a folder file-by-file and reports failures honestly", async () => {
    local.files.set("Documents/a.txt", new TextEncoder().encode("a"));
    local.files.set("Documents/b.txt", new TextEncoder().encode("b"));
    new FakeProvider("telegram"); // (destination instance for the happy-path deps)
    const failing = new FakeProvider("gdrive");
    failing.failDownloads = true; // downloads from source fail? no — source is local; make dest fail
    const destFail = {
      getProvider: (id: ProviderId) => (id === "local" ? local : failing),
    };
    // Source reads fine, but the destination upload path is broken:
    failing.uploadFile = async () => {
      throw new Error("destination rejected");
    };
    const result = await backupFolder(destFail, "local", "Documents", "gdrive", "", {});
    expect(result.done).toBe(0);
    expect(result.failed).toHaveLength(3); // report.txt + a.txt + b.txt all rejected
    expect(result.failed[0].error).toContain("destination rejected");

    const okResult = await backupFolder(deps, "local", "Documents", "telegram", "Vault", {});
    expect(okResult.done).toBe(3); // report.txt + a.txt + b.txt
    expect(tg.files.has("Vault/a.txt")).toBe(true);
    expect(lastBackupAtMs("u1", "local", "telegram")).not.toBeNull();
  });
});

describe("sorting + search", () => {
  const files: FileMeta[] = [
    { provider: "local", path: "b.txt", name: "b.txt", kind: "file", sizeBytes: 20, modifiedMs: 3 },
    { provider: "local", path: "Zed", name: "Zed", kind: "dir", sizeBytes: 0, modifiedMs: 0 },
    { provider: "local", path: "a.txt", name: "a.txt", kind: "file", sizeBytes: 10, modifiedMs: 5 },
  ];
  it("always lists folders first and sorts by the chosen key", () => {
    expect(sortFiles(files, "name", true).map((f) => f.name)).toEqual(["Zed", "a.txt", "b.txt"]);
    expect(sortFiles(files, "name", false).map((f) => f.name)).toEqual(["Zed", "b.txt", "a.txt"]);
    expect(sortFiles(files, "size", true).map((f) => f.name)).toEqual(["Zed", "a.txt", "b.txt"]);
    expect(sortFiles(files, "modified", false).map((f) => f.name)).toEqual(["Zed", "a.txt", "b.txt"]);
  });

  it("searches recursively across folders", async () => {
    const p = new FakeProvider("local", { "Docs/deep/notes.txt": "x", "Docs/img.bin": "y", "Other/z.txt": "z" });
    const hits = await searchListing(p, "", "notes");
    expect(hits.map((h) => h.path)).toEqual(["Docs/deep/notes.txt"]);
  });
});

describe("local adapter (fixed shared-volume capacity)", () => {
  it("reports the 260 MiB volume cap, not an unlimited quota", async () => {
    const provider = new LocalStorageProvider("local-test", fakeOpfsRoot());
    const usage = await provider.getStorageUsage();
    expect(usage.totalBytes).toBe(SHARED_VOLUME_BYTES);
    expect(usage.totalFromService).toBe(false);
  });

  it("registry exposes all providers + quick access", () => {
    const registry = createRegistry("u-registry");
    expect(registry.all().map((p) => p.id)).toEqual(["local", "telegram", "gdrive"]);
    expect(registry.quickAccess.map((q) => q.label)).toContain("Documents");
    expect(registry.getProvider("local").label).toContain("Cloudex Shared");
  });
});

/** Working in-memory OPFS-like root for adapter tests (node has no OPFS). */
class FakeFile {
  kind = "file" as const;
  lastModified = Date.now();
  constructor(public name: string, public data: Uint8Array = new Uint8Array(0)) {}
  async getFile(): Promise<File> {
    return new File([this.data.slice().buffer], this.name, { lastModified: this.lastModified });
  }
  async createWritable(): Promise<{ write: (d: ArrayBuffer | Uint8Array) => Promise<void>; close: () => Promise<void> }> {
    const h = this;
    return {
      async write(d) {
        h.data = d instanceof Uint8Array ? d : new Uint8Array(d);
        h.lastModified = Date.now();
      },
      async close() {},
    };
  }
}

class FakeDir {
  kind = "directory" as const;
  files = new Map<string, FakeFile>();
  dirs = new Map<string, FakeDir>();
  constructor(public name: string) {}
  async getDirectoryHandle(name: string, opts?: { create?: boolean }): Promise<DirHandleLike> {
    let d = this.dirs.get(name);
    if (!d) {
      if (!opts?.create) throw new Error(`no such directory: ${name}`);
      d = new FakeDir(name);
      this.dirs.set(name, d);
    }
    return d as unknown as DirHandleLike;
  }
  async getFileHandle(name: string, opts?: { create?: boolean }) {
    let f = this.files.get(name);
    if (!f) {
      if (!opts?.create) throw new Error(`no such file: ${name}`);
      f = new FakeFile(name);
      this.files.set(name, f);
    }
    return f as never;
  }
  async removeEntry(name: string): Promise<void> {
    if (!this.files.delete(name) && !this.dirs.delete(name)) throw new Error(`no such entry: ${name}`);
  }
  async *values() {
    for (const f of this.files.values()) yield f;
    for (const d of this.dirs.values()) yield d;
  }
}

function fakeOpfsRoot(): DirHandleLike {
  const root = new FakeDir("root");
  return root as unknown as DirHandleLike;
}

describe("transfer history", () => {
  it("is keyed per account and caps its length", () => {
    setCurrentUid("u2");
    for (let i = 0; i < 250; i++) {
      appendTransfer({
        id: `t${i}`,
        source: { provider: "local", path: `f${i}`, name: `f${i}` },
        destination: { provider: "telegram", path: "", name: `f${i}` },
        bytes: 1,
        status: "done",
        kind: "copy",
        startedAtMs: i,
      });
    }
    expect(listTransfers("u2").length).toBeLessThanOrEqual(200);
    expect(listTransfers("u3").length).toBe(0);
  });
});
