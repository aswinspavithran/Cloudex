import { beforeEach, describe, expect, it } from "vitest";
import {
  type DirHandleLike,
  type FileHandleLike,
  type WritableLike,
} from "./diskStore";
import {
  type Windows7InstallRecord,
  analyzeMbr,
  clearInstallRecord,
  describeDiskProbe,
  loadInstallRecord,
  probeInstallDisk,
  saveInstallRecord,
} from "./installStore";

// Minimal localStorage stub for the node test environment (same as
// settings.test.ts).
const store = new Map<string, string>();
(globalThis as Record<string, unknown>).localStorage = {
  getItem: (key: string) => store.get(key) ?? null,
  setItem: (key: string, value: string) => void store.set(key, value),
  removeItem: (key: string) => void store.delete(key),
};

/** Minimal in-memory OPFS fake (see diskStore.test.ts for the full one). */
class FakeFileHandle implements FileHandleLike {
  kind = "file" as const;
  constructor(
    public name: string,
    public data: Uint8Array = new Uint8Array(0),
  ) {}
  async getFile(): Promise<File> {
    return new File([this.data.slice().buffer], this.name);
  }
  async createWritable(): Promise<WritableLike> {
    const handle = this;
    return {
      async write(data: ArrayBuffer | Uint8Array) {
        handle.data = data instanceof Uint8Array ? data : new Uint8Array(data);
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
    this.files.delete(name);
  }
  async *values(): AsyncIterableIterator<FileHandleLike | DirHandleLike> {
    for (const file of this.files.values()) yield file;
    for (const dir of this.dirs.values()) yield dir;
  }
}

function makeMbr(active: boolean, ntfs: boolean): Uint8Array {
  const mbr = new Uint8Array(512);
  mbr[0] = 0x33; // some boot code
  mbr[510] = 0x55;
  mbr[511] = 0xaa;
  if (active || ntfs) {
    mbr[446] = active ? 0x80 : 0x00;
    mbr[446 + 4] = ntfs ? 0x07 : 0x0b;
  }
  return mbr;
}

function writeOverlay(
  root: FakeDirHandle,
  fileName: string,
  diskSizeBytes: number,
  block0: Uint8Array | null,
): void {
  const blockSizeBytes = 1024 * 1024;
  const tableEntries = Math.ceil(diskSizeBytes / blockSizeBytes);
  const dataOffset = 64 + tableEntries * 8;
  const bytes = new Uint8Array(block0 ? dataOffset + blockSizeBytes : dataOffset);
  new TextEncoder().encodeInto("AEROSPAR", bytes);
  const view = new DataView(bytes.buffer);
  view.setUint32(8, 1, true);
  view.setUint32(16, blockSizeBytes, true);
  view.setBigUint64(24, BigInt(diskSizeBytes), true);
  view.setBigUint64(40, BigInt(tableEntries), true);
  view.setBigUint64(48, BigInt(dataOffset), true);
  view.setBigUint64(64, BigInt(block0 ? dataOffset : 0), true);
  if (block0) bytes.set(block0, dataOffset);
  const images = new FakeDirHandle("images");
  images.files.set(fileName, new FakeFileHandle(fileName, bytes));
  root.dirs.set("images", images);
}

const RECORD: Windows7InstallRecord = {
  diskFileName: "win7.img",
  diskName: "win7",
  sizeMib: 32,
  isoFileName: "Win7.iso",
  ramMib: 2048,
  phase: "installing",
  createdAtMs: 1000,
  updatedAtMs: 1000,
};

describe("installStore record", () => {
  beforeEach(() => {
    clearInstallRecord();
  });

  it("round-trips the install record through localStorage", () => {
    expect(loadInstallRecord()).toBeNull();
    saveInstallRecord(RECORD);
    const loaded = loadInstallRecord();
    expect(loaded).not.toBeNull();
    expect(loaded!.diskFileName).toBe("win7.img");
    expect(loaded!.phase).toBe("installing");
    expect(loaded!.ramMib).toBe(2048);
    expect(loaded!.updatedAtMs).toBeGreaterThanOrEqual(RECORD.updatedAtMs);
    clearInstallRecord();
    expect(loadInstallRecord()).toBeNull();
  });

  it("normalizes corrupt stored records to null", () => {
    localStorage.setItem("cloudex.win7.install.v1", "{not json");
    expect(loadInstallRecord()).toBeNull();
    localStorage.setItem(
      "cloudex.win7.install.v1",
      JSON.stringify({ diskFileName: 42, isoFileName: "x" }),
    );
    expect(loadInstallRecord()).toBeNull();
  });
});

describe("installStore MBR analysis", () => {
  it("treats null/short blocks as blank", () => {
    expect(analyzeMbr(null).status).toBe("blank");
    expect(analyzeMbr(new Uint8Array(10)).status).toBe("blank");
  });

  it("classifies blank, partitioned and bootable MBRs", () => {
    expect(analyzeMbr(new Uint8Array(512)).status).toBe("blank"); // zeros: no signature
    expect(analyzeMbr(makeMbr(false, false)).status).toBe("partitioned");
    const bootable = analyzeMbr(makeMbr(true, true));
    expect(bootable.status).toBe("bootable");
    expect(bootable.activePartition).toBe(true);
    expect(bootable.ntfsPartition).toBe(true);
  });

  it("describes probes for the UI", () => {
    expect(describeDiskProbe(analyzeMbr(null))).toContain("blank");
    expect(describeDiskProbe(analyzeMbr(makeMbr(true, true)))).toContain("bootable");
  });
});

describe("installStore probeInstallDisk", () => {
  it("reads the overlay first and falls back to the base image", async () => {
    const sizeBytes = RECORD.sizeMib * 1024 * 1024;

    // No overlay, blank base → blank.
    const root = new FakeDirHandle("root");
    const images = new FakeDirHandle("images");
    images.files.set("win7.img", new FakeFileHandle("win7.img", new Uint8Array(512)));
    root.dirs.set("images", images);
    let probe = await probeInstallDisk(RECORD, root);
    expect(probe.status).toBe("blank");
    expect(probe.source).toBe("base");

    // With a written overlay → read through it.
    const root2 = new FakeDirHandle("root");
    writeOverlay(root2, "d-1.overlay.aerospar", sizeBytes, makeMbr(true, true));
    images.files.set("win7.img", new FakeFileHandle("win7.img", new Uint8Array(512)));
    root2.dirs.get("images")!.files.set("win7.img", new FakeFileHandle("win7.img", new Uint8Array(512)));
    probe = await probeInstallDisk(RECORD, root2);
    expect(probe.status).toBe("bootable");
    expect(probe.source).toBe("overlay");
    expect(probe.activePartition).toBe(true);

    // Nothing readable at all → missing.
    const root3 = new FakeDirHandle("root");
    root3.dirs.set("images", new FakeDirHandle("images"));
    probe = await probeInstallDisk(RECORD, root3);
    expect(probe.status).toBe("missing");
  });
});

// ---------------------------------------------------------------------------
// Per-account isolation
// ---------------------------------------------------------------------------

describe("installStore per-account isolation", () => {
  beforeEach(() => {
    store.clear();
  });

  const rec = (disk: string): Windows7InstallRecord => ({
    diskFileName: disk,
    diskName: disk.replace(".img", ""),
    sizeMib: 32768,
    isoFileName: "win7iso-a.iso",
    ramMib: 2048,
    phase: "installed",
    createdAtMs: 1,
    updatedAtMs: 1,
  });

  it("keeps every account's record under its own key", () => {
    saveInstallRecord(rec("win7-a.img"), "uid-a");
    saveInstallRecord(rec("win7-b.img"), "uid-b");
    expect(loadInstallRecord("uid-a")?.diskFileName).toBe("win7-a.img");
    expect(loadInstallRecord("uid-b")?.diskFileName).toBe("win7-b.img");
    expect(loadInstallRecord("uid-c")).toBeNull();
    // Clearing one account leaves the other untouched.
    clearInstallRecord("uid-a");
    expect(loadInstallRecord("uid-a")).toBeNull();
    expect(loadInstallRecord("uid-b")?.diskFileName).toBe("win7-b.img");
  });

  it("migrates the pre-accounts legacy record to the first account once", () => {
    store.set("cloudex.win7.install.v1", JSON.stringify(rec("win7-legacy.img")));
    // First account adopts it…
    expect(loadInstallRecord("first-user")?.diskFileName).toBe("win7-legacy.img");
    // …the legacy key is gone, so a second account cannot adopt it too.
    expect(store.has("cloudex.win7.install.v1")).toBe(false);
    expect(loadInstallRecord("second-user")).toBeNull();
    expect(loadInstallRecord("first-user")?.diskFileName).toBe("win7-legacy.img");
  });
});
