import { beforeEach, describe, expect, it } from "vitest";
import type { DirHandleLike, FileHandleLike, WritableLike } from "../../windows7/storage/diskStore";
import { Fat32Volume } from "./fat32";
import {
  SHARED_IMAGE_SIZE_BYTES,
  exportSharedFolderToImage,
  importSharedImageToFolder,
  sharedImageHasGuestChanges,
} from "./sharedBridge";
import {
  ensureSharedTree,
  listSharedDir,
  readSharedFile,
  readSharedTextFile,
  sharedImageName,
  writeSharedFile,
} from "./sharedStore";

/**
 * In-memory fake of the OPFS handle surface (same shape as the fakes in
 * sharedStore.test.ts, plus direct access to the stored image bytes so tests
 * can simulate what the Windows 7 guest does to the FAT32 disk).
 */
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

function fakeOpfs(): FakeDirHandle {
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

/** The raw bytes of the exported shared image inside the fake OPFS. */
async function imageBytes(root: FakeDirHandle): Promise<Uint8Array> {
  const images = root.dirs.get("images") as FakeDirHandle;
  const handle = images.files.get(sharedImageName("u1"));
  if (!handle) throw new Error("shared image not found");
  return handle.data;
}

/** Simulate the Windows guest session: open the FAT32 image, mutate, write back. */
async function guestSession(root: FakeDirHandle, mutate: (vol: Fat32Volume) => void): Promise<void> {
  const bytes = await imageBytes(root);
  const copy = new Uint8Array(bytes); // never alias the live handle data
  const vol = Fat32Volume.open(copy.buffer);
  mutate(vol);
  const images = root.dirs.get("images") as FakeDirHandle;
  const handle = images.files.get(sharedImageName("u1")) as FakeFileHandle;
  const writable = await handle.createWritable();
  await writable.write(vol.bytes);
  await writable.close();
}

describe("shared bridge (folder ⇄ FAT32 image ⇄ Windows guest)", () => {
  beforeEach(() => {
    store.clear();
  });

  it("exports the folder tree into a valid FAT32 image", async () => {
    const root = fakeOpfs();
    await ensureSharedTree("u1", root);
    await writeSharedFile("u1", "Documents/hello.txt", new TextEncoder().encode("hi from cloudex"), root);

    const result = await exportSharedFolderToImage("u1", root);

    expect(result.fileName).toBe("cloudex-shared-u1.img");
    expect(result.fileCount).toBe(1);
    expect(result.sizeBytes).toBeGreaterThanOrEqual(SHARED_IMAGE_SIZE_BYTES);
    // The image itself is a mountable FAT32 volume containing the file.
    const vol = Fat32Volume.open((await imageBytes(root)).slice().buffer);
    expect(vol.label()).toBe("CLOUDEX");
    expect(new TextDecoder().decode(vol.readFile("Documents/hello.txt")!)).toBe("hi from cloudex");
    // Default folders made it in.
    const names = vol.listDir("").map((e) => e.name);
    for (const folder of ["Documents", "Pictures", "Projects", "Other Files"]) {
      expect(names).toContain(folder);
    }
  });

  it("skips import when the guest did not touch the image", async () => {
    const root = fakeOpfs();
    await ensureSharedTree("u1", root);
    await writeSharedFile("u1", "Documents/a.txt", new TextEncoder().encode("a"), root);
    await exportSharedFolderToImage("u1", root);

    expect(await sharedImageHasGuestChanges("u1", root)).toBe(false);
    const result = await importSharedImageToFolder("u1", root);
    expect(result.skipped).toBe(true);
    expect(result.imported + result.updated + result.deleted).toBe(0);
  });

  it("imports files the guest created inside Windows", async () => {
    const root = fakeOpfs();
    await ensureSharedTree("u1", root);
    await exportSharedFolderToImage("u1", root);

    await guestSession(root, (vol) => {
      vol.writeFile("Documents/from-guest.txt", new TextEncoder().encode("written in win7"));
      vol.createDir("Pictures/From Camera");
      vol.writeFile("Pictures/From Camera/photo.bin", new Uint8Array([9, 9]));
    });
    expect(await sharedImageHasGuestChanges("u1", root)).toBe(true);

    const result = await importSharedImageToFolder("u1", root);
    expect(result.skipped).toBe(false);
    expect(result.imported).toBe(2);

    expect(await readSharedTextFile("u1", "Documents/from-guest.txt", root)).toBe("written in win7");
    expect(Array.from(await readSharedFile("u1", "Pictures/From Camera/photo.bin", root))).toEqual([9, 9]);
    // The default Documents folder was not duplicated.
    const docs = (await listSharedDir("u1", "Documents", root)).map((e) => e.name);
    expect(docs).toContain("from-guest.txt");
  });

  it("propagates guest deletions (and keeps folder-edited files)", async () => {
    const root = fakeOpfs();
    await ensureSharedTree("u1", root);
    await writeSharedFile("u1", "Documents/delete-me.txt", new TextEncoder().encode("x"), root);
    await writeSharedFile("u1", "Documents/edit-me.txt", new TextEncoder().encode("old"), root);
    await exportSharedFolderToImage("u1", root);

    // Guest deletes one file; the folder side edits the other after the export.
    await guestSession(root, (vol) => {
      vol.deleteEntry("Documents/delete-me.txt");
    });
    await writeSharedFile("u1", "Documents/edit-me.txt", new TextEncoder().encode("folder wins"), root);

    const result = await importSharedImageToFolder("u1", root);
    expect(result.deleted).toBe(1);
    // Guest-deleted file is gone from the folder.
    const docs = (await listSharedDir("u1", "Documents", root)).map((e) => e.name);
    expect(docs).not.toContain("delete-me.txt");
    // Folder edit made after export survives (last writer per file).
    expect(docs).toContain("edit-me.txt");
    expect(await readSharedTextFile("u1", "Documents/edit-me.txt", root)).toBe("folder wins");
  });

  it("imports guest edits to existing files (update, not duplicate)", async () => {
    const root = fakeOpfs();
    await ensureSharedTree("u1", root);
    await writeSharedFile("u1", "Documents/notes.txt", new TextEncoder().encode("v1"), root);
    await exportSharedFolderToImage("u1", root);

    await guestSession(root, (vol) => {
      vol.writeFile("Documents/notes.txt", new TextEncoder().encode("v2 from guest"), new Date());
    });

    const result = await importSharedImageToFolder("u1", root);
    expect(result.updated).toBe(1);
    expect(result.imported).toBe(0);
    expect(await readSharedTextFile("u1", "Documents/notes.txt", root)).toBe("v2 from guest");
  });
});
