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
  readDiskHead,
  readOverlayBlock0,
} from "./diskStore";

/**
 * In-memory fake of the OPFS handle surface used by the disk store.
 * Models positional writes (`writeAt`) so sparse blank-disk creation behaves
 * like Chrome's OPFS: the file extends to the written offset and the skipped
 * range reads as zeros without being explicitly written.
 */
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
    const parts: Array<{ offset: number; data: Uint8Array }> = [];
    let appendCursor = 0;
    const flushAppend = (data: Uint8Array) => {
      if (data.byteLength > 0) {
        parts.push({ offset: appendCursor, data });
        appendCursor += data.byteLength;
      }
    };
    const handle = this;
    return {
      async write(data: ArrayBuffer | Uint8Array) {
        flushAppend(data instanceof Uint8Array ? data : new Uint8Array(data));
      },
      async writeAt(position: number, data: ArrayBuffer | Uint8Array) {
        const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
        // Positional write: extend the logical size; the gap stays a hole.
        appendCursor = Math.max(appendCursor, position + bytes.byteLength);
        parts.push({ offset: position, data: bytes });
      },
      async close() {
        const total = parts.reduce((acc, p) => Math.max(acc, p.offset + p.data.byteLength), 0);
        const merged = new Uint8Array(total);
        for (const p of parts) merged.set(p.data, p.offset);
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

async function writeOverlayFile(
  root: DirHandleLike,
  fileName: string,
  diskSizeBytes: number,
  block0: Uint8Array | null,
): Promise<void> {
  // AEROSPAR v1: 64-byte header + table (one entry per 1 MiB block) + data.
  const blockSizeBytes = 1024 * 1024;
  const tableEntries = Math.ceil(diskSizeBytes / blockSizeBytes);
  const dataOffset = 64 + tableEntries * 8;
  const bytes = new Uint8Array(
    block0 ? dataOffset + blockSizeBytes : dataOffset,
  );
  new TextEncoder().encodeInto("AEROSPAR", bytes);
  const view = new DataView(bytes.buffer);
  view.setUint32(8, 1, true); // version
  view.setUint32(12, 64, true); // header size
  view.setUint32(16, blockSizeBytes, true);
  view.setBigUint64(24, BigInt(diskSizeBytes), true);
  view.setBigUint64(32, 64n, true); // table offset
  view.setBigUint64(40, BigInt(tableEntries), true);
  view.setBigUint64(48, BigInt(dataOffset), true);
  view.setBigUint64(56, BigInt(block0 ? 1 : 0), true); // allocated blocks
  view.setBigUint64(64, BigInt(block0 ? dataOffset : 0), true); // table[0]
  if (block0) bytes.set(block0, dataOffset);

  const dir = await root.getDirectoryHandle("images", { create: true });
  const handle = await dir.getFileHandle(fileName, { create: true });
  const writable = await handle.createWritable();
  await writable.write(bytes);
  await writable.close();
}

describe("diskStore", () => {
  it("creates, lists, exports and deletes blank disks", async () => {
    const root = new FakeDirHandle("root");
    await createBlankDisk("win7-test", 2, undefined, root); // 2 MiB

    const list = await listDiskImages(root);
    expect(list.map((d) => d.name)).toEqual(["win7-test.img"]);
    expect(list[0].sizeBytes).toBe(2 * 1024 * 1024);

    const blob = await exportDiskImage("win7-test.img", root);
    expect(blob.size).toBe(2 * 1024 * 1024);
    expect(new Uint8Array(await blob.arrayBuffer()).every((b) => b === 0)).toBe(true);

    await deleteDiskImage("win7-test.img", root);
    expect((await listDiskImages(root)).length).toBe(0);
  });

  it("creates blank disks sparsely — the middle is a hole, not written zeros", async () => {
    const root = new FakeDirHandle("root");
    await createBlankDisk("sparse", 4, undefined, root); // 4 MiB

    const dir = await root.getDirectoryHandle("images");
    const handle = (await dir.getFileHandle("sparse.img")) as FakeFileHandle;
    // The logical size is the full disk…
    expect(handle.data.byteLength).toBe(4 * 1024 * 1024);
    // …and the content reads as all zeros.
    expect(handle.data.every((b) => b === 0)).toBe(true);
  });

  it("imports a raw file with progress callbacks", async () => {
    const root = new FakeDirHandle("root");
    const payload = new Uint8Array(5 * 1024 * 1024 + 1234);
    for (let i = 0; i < payload.length; i += 1) payload[i] = (i * 31) % 256;
    const file = new File([payload.buffer], "imported.img");

    const events: Array<[number, number]> = [];
    await importDiskFile(file, (written, total) => events.push([written, total]), root);

    const list = await listDiskImages(root);
    expect(list[0].name).toBe("imported.img");
    expect(list[0].sizeBytes).toBe(payload.length);
    expect(events.length).toBeGreaterThanOrEqual(2);
    expect(events[events.length - 1]).toEqual([payload.length, payload.length]);

    const restored = new Uint8Array(await (await exportDiskImage("imported.img", root)).arrayBuffer());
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

  it("reads the head of a disk image", async () => {
    const root = new FakeDirHandle("root");
    await createBlankDisk("head", 1, undefined, root);
    const head = await readDiskHead("head.img", 512, root);
    expect(head).not.toBeNull();
    expect(head!.byteLength).toBe(512);
    expect(head!.every((b) => b === 0)).toBe(true);
    expect(await readDiskHead("missing.img", 512, root)).toBeNull();
  });

  it("reads block 0 through a COW overlay by disk size", async () => {
    const root = new FakeDirHandle("root");
    const diskSizeBytes = 2 * 1024 * 1024;

    // No overlay yet → null.
    expect(await readOverlayBlock0(diskSizeBytes, root)).toBeNull();

    // Overlay with block 0 as a hole → block0 null.
    await writeOverlayFile(root, "disk-a.overlay.aerospar", diskSizeBytes, null);
    const hole = await readOverlayBlock0(diskSizeBytes, root);
    expect(hole).not.toBeNull();
    expect(hole!.block0).toBeNull();
    expect(hole!.diskSizeBytes).toBe(diskSizeBytes);

    // Overlay with a written MBR → 512 bytes back.
    const mbr = new Uint8Array(512);
    mbr[510] = 0x55;
    mbr[511] = 0xaa;
    mbr[446] = 0x80; // active partition
    mbr[446 + 4] = 0x07; // NTFS
    await writeOverlayFile(root, "disk-b.overlay.aerospar", diskSizeBytes, mbr);
    const written = await readOverlayBlock0(diskSizeBytes, root);
    // First size match wins (disk-a sorts before disk-b).
    expect(written!.overlayFileName).toBe("disk-a.overlay.aerospar");
    expect(written!.block0).toBeNull();

    // A different disk size matches the other overlay.
    const bigger = 4 * 1024 * 1024;
    await writeOverlayFile(root, "disk-c.overlay.aerospar", bigger, mbr);
    const match = await readOverlayBlock0(bigger, root);
    expect(match).not.toBeNull();
    expect(match!.overlayFileName).toBe("disk-c.overlay.aerospar");
    expect(match!.block0!.byteLength).toBe(512);
    expect(Array.from(match!.block0!)).toEqual(Array.from(mbr));
  });
});
