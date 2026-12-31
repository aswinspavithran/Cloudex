import { beforeEach, describe, expect, it } from "vitest";
import type { DirHandleLike, FileHandleLike, WritableLike } from "../../windows7/storage/diskStore";
import {
  createSharedFolder,
  deleteSharedEntry,
  ensureSharedTree,
  joinPath,
  listSharedDir,
  parseSharedPath,
  readSharedFile,
  readSharedTextFile,
  renameSharedEntry,
  sharedImageName,
  sharedUsageBytes,
  validSharedName,
  walkSharedTree,
  writeSharedFile,
} from "./sharedStore";

/** In-memory fake of the OPFS handle surface. */
class FakeFileHandle implements FileHandleLike {
  kind = "file" as const;
  lastModified = Date.now();
  constructor(public name: string, public data: Uint8Array = new Uint8Array(0)) {}
  async getFile(): Promise<File> {
    return new File([this.data.slice().buffer], this.name, { lastModified: this.lastModified });
  }
  async createWritable(): Promise<WritableLike> {
    const handle = this;
    return {
      async write(data: ArrayBuffer | Uint8Array) {
        handle.data = data instanceof Uint8Array ? data : new Uint8Array(data);
        handle.lastModified = Date.now();
      },
      async close() {},
    };
  }
}

class FakeDirHandle implements DirHandleLike {
  kind = "directory" as const;
  files = new Map<string, FakeFileHandle>();
  dirs = new Map<string, FakeDirHandle>();
  constructor(public name: string) {}
  async getDirectoryHandle(name: string, options?: { create?: boolean }): Promise<DirHandleLike> {
    let dir = this.dirs.get(name);
    if (!dir) {
      if (!options?.create) throw new Error(`no such directory: ${name}`);
      dir = new FakeDirHandle(name);
      this.dirs.set(name, dir);
    }
    return dir;
  }
  async getFileHandle(name: string, options?: { create?: boolean }): Promise<FileHandleLike> {
    let file = this.files.get(name);
    if (!file) {
      if (!options?.create) throw new Error(`no such file: ${name}`);
      file = new FakeFileHandle(name);
      this.files.set(name, file);
    }
    return file;
  }
  async removeEntry(name: string): Promise<void> {
    if (!this.files.delete(name) && !this.dirs.delete(name)) throw new Error(`no such entry: ${name}`);
  }
  async *values(): AsyncIterableIterator<FileHandleLike | DirHandleLike> {
    for (const file of this.files.values()) yield file;
    for (const dir of this.dirs.values()) yield dir;
  }
}

/** Build a fake OPFS whose root directory is named "images" (as the bridge expects). */
function fakeOpfs(): DirHandleLike {
  const root = new FakeDirHandle("root");
  root.dirs.set("images", new FakeDirHandle("images"));
  return root;
}

// localStorage stub (node test environment).
const store = new Map<string, string>();
(globalThis as Record<string, unknown>).localStorage = {
  getItem: (key: string) => store.get(key) ?? null,
  setItem: (key: string, value: string) => void store.set(key, value),
  removeItem: (key: string) => void store.delete(key),
};

describe("sharedStore paths", () => {
  it("validates names (no traversal, no separators, no Windows-illegal chars)", () => {
    expect(validSharedName("report.docx")).toBe(true);
    expect(validSharedName("My File (2) final.txt")).toBe(true);
    expect(validSharedName("..")).toBe(false);
    expect(validSharedName("a/b")).toBe(false);
    expect(validSharedName("a\\b")).toBe(false);
    expect(validSharedName("con:file")).toBe(false);
    expect(validSharedName("quote\"file")).toBe(false);
    expect(parseSharedPath("a/b/c")).toEqual(["a", "b", "c"]);
    expect(() => parseSharedPath("a/../b")).toThrow();
    expect(() => parseSharedPath("a//b")).not.toThrow(); // empty segments skipped
    expect(() => parseSharedPath("a/b/c.txt/")).not.toThrow();
  });
});

describe("sharedStore per-account tree", () => {
  beforeEach(() => {
    store.clear();
  });

  it("initializes the default folders once", async () => {
    const root = fakeOpfs();
    await ensureSharedTree("userA", root);
    const listing = await listSharedDir("userA", "", root);
    expect(listing.map((e) => e.name)).toEqual([
      "Desktop",
      "Documents",
      "Downloads",
      "Music",
      "Other Files",
      "Pictures",
      "Projects",
      "Videos",
    ]);
    // Idempotent.
    await ensureSharedTree("userA", root);
    expect((await listSharedDir("userA", "", root)).length).toBe(8);
  });

  it("isolates accounts completely", async () => {
    const root = fakeOpfs();
    await ensureSharedTree("userA", root);
    await ensureSharedTree("userB", root);
    await writeSharedFile("userA", "Documents/secret-a.txt", new TextEncoder().encode("A"), root);
    await writeSharedFile("userB", "Documents/secret-b.txt", new TextEncoder().encode("B"), root);

    expect((await listSharedDir("userA", "Documents", root)).map((e) => e.name)).toEqual(["secret-a.txt"]);
    expect((await listSharedDir("userB", "Documents", root)).map((e) => e.name)).toEqual(["secret-b.txt"]);
    // Cross-account reads throw (path not found), never fall through.
    await expect(readSharedFile("userB", "Documents/secret-a.txt", root)).rejects.toThrow();
    await expect(readSharedFile("userA", "Documents/secret-b.txt", root)).rejects.toThrow();
  });

  it("writes, reads, renames and deletes files", async () => {
    const root = fakeOpfs();
    await ensureSharedTree("u1", root);
    await writeSharedFile("u1", "Documents/report.docx", new Uint8Array([1, 2, 3]), root);
    expect(Array.from(await readSharedFile("u1", "Documents/report.docx", root))).toEqual([1, 2, 3]);
    expect(await readSharedTextFile("u1", "Documents/report.docx", root)).toBe("\x01\x02\x03");

    await renameSharedEntry("u1", "Documents/report.docx", "final-report.docx", root);
    const docs = (await listSharedDir("u1", "Documents", root)).map((e) => e.name);
    expect(docs).toEqual(["final-report.docx"]);

    await deleteSharedEntry("u1", "Documents/final-report.docx", {}, root);
    expect(await listSharedDir("u1", "Documents", root)).toEqual([]);
  });

  it("creates and deletes nested folders (recursive, with counts)", async () => {
    const root = fakeOpfs();
    await ensureSharedTree("u1", root);
    await createSharedFolder("u1", "Projects/Cloudex", root);
    await writeSharedFile("u1", "Projects/Cloudex/readme.md", new TextEncoder().encode("hi"), root);
    await expect(deleteSharedEntry("u1", "Projects", {}, root)).rejects.toThrow(/not empty/i);
    const removed = await deleteSharedEntry("u1", "Projects", { recursive: true }, root);
    expect(removed).toBe(3); // Projects + Projects/Cloudex + readme.md
    expect((await listSharedDir("u1", "", root)).map((e) => e.name)).not.toContain("Projects");
  });

  it("reports usage and walks the tree with real paths", async () => {
    const root = fakeOpfs();
    await ensureSharedTree("u1", root);
    await writeSharedFile("u1", "Documents/a.txt", new Uint8Array(100), root);
    await writeSharedFile("u1", "Pictures/b.bin", new Uint8Array(50), root);
    expect(await sharedUsageBytes("u1", root)).toBe(150);
    const paths: string[] = [];
    await walkSharedTree("u1", "", (path) => {
      paths.push(path);
    }, root);
    expect(paths.sort()).toEqual(["Documents/a.txt", "Pictures/b.bin"]);
    expect(await sharedUsageBytes("u1", root)).toBe(150);
    expect(joinPath("Documents", "a.txt")).toBe("Documents/a.txt");
    expect(sharedImageName("u1")).toBe("cloudex-shared-u1.img");
  });
});
