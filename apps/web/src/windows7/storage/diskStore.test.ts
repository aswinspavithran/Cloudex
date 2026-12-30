import { describe, expect, it } from "vitest";
import {
  type DirHandleLike,
  type FileHandleLike,
  type WritableLike,
  createBlankDisk,
  deleteDiskImage,
  exportDiskImage,
  importDiskFile,
  listDiskImages,
} from "./diskStore";

/** In-memory fake of the OPFS handle surface used by the disk store. */
class FakeFileHandle implements FileHandleLike {
  kind = "file" as const;
  data: Uint8Array = new Uint8Array(0);
  lastModified = Date.now();
  constructor(
    public name: string,
    private readonly store: Map<string, FakeFileHandle>,
  ) {}

  async getFile(): Promise<File> {
    return new File([this.data.slice().buffer], this.name, {
      lastModified: this.lastModified,
    });
  }

  async createWritable(): Promise<WritableLike> {
    const chunks: Uint8Array[] = [];
    const handle = this;
    return {
      async write(data: ArrayBuffer | Uint8Array) {
        chunks.push(data instanceof Uint8Array ? data : new Uint8Array(data));
      },
      async close() {
        const total = chunks.reduce((acc, c) => acc + c.byteLength, 0);
        const merged = new Uint8Array(total);
        let off = 0;
        for (const c of chunks) {
          merged.set(c, off);
          off += c.byteLength;
        }
        handle.data = merged;
        handle.lastModified = Date.now();
        handle.store.set(handle.name, handle);
      },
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
      file = new FakeFileHandle(name, this.files);
      this.files.set(name, file);
    }
    return file;
  }

  async removeEntry(name: string): Promise<void> {
    if (!this.files.delete(name)) throw new Error(`no such entry: ${name}`);
  }

  async *values(): AsyncIterableIterator<FileHandleLike | DirHandleLike> {
    for (const file of this.files.values()) {
      yield file;
    }
    for (const dir of this.dirs.values()) {
      yield dir;
    }
  }
}

describe("diskStore", () => {
  it("creates, lists, exports and deletes blank disks", async () => {
    const root = new FakeDirHandle("root");
    await createBlankDisk("win7-test", 2, undefined, root); // 2 MiB

    const list = await listDiskImages(root);
    expect(list.map((d) => d.name)).toEqual(["win7-test.raw"]);
    expect(list[0].sizeBytes).toBe(2 * 1024 * 1024);

    const blob = await exportDiskImage("win7-test.raw", root);
    expect(blob.size).toBe(2 * 1024 * 1024);
    expect(new Uint8Array(await blob.arrayBuffer()).every((b) => b === 0)).toBe(true);

    await deleteDiskImage("win7-test.raw", root);
    expect((await listDiskImages(root)).length).toBe(0);
  });

  it("imports a raw file with progress callbacks", async () => {
    const root = new FakeDirHandle("root");
    const payload = new Uint8Array(5 * 1024 * 1024 + 1234);
    for (let i = 0; i < payload.length; i += 1) payload[i] = (i * 31) % 256;
    const file = new File([payload.buffer], "imported.raw");

    const events: Array<[number, number]> = [];
    await importDiskFile(file, (written, total) => events.push([written, total]), root);

    const list = await listDiskImages(root);
    expect(list[0].name).toBe("imported.raw");
    expect(list[0].sizeBytes).toBe(payload.length);
    expect(events.length).toBeGreaterThanOrEqual(2);
    expect(events[events.length - 1]).toEqual([payload.length, payload.length]);

    const restored = new Uint8Array(await (await exportDiskImage("imported.raw", root)).arrayBuffer());
    expect(Array.from(restored)).toEqual(Array.from(payload));
  });

  it("rejects unsafe disk names", async () => {
    const root = new FakeDirHandle("root");
    await expect(createBlankDisk("../escape", 1, undefined, root)).rejects.toThrow();
    const evil = new File([new ArrayBuffer(10)], "../../etc/passwd");
    await expect(importDiskFile(evil, undefined, root)).rejects.toThrow();
    expect((await listDiskImages(root)).length).toBe(0);
  });

  it("creates disks that are not tiny", async () => {
    const root = new FakeDirHandle("root");
    await createBlankDisk("big", 16, undefined, root);
    const list = await listDiskImages(root);
    expect(list[0].sizeBytes).toBe(16 * 1024 * 1024);
  });
});
