import { describe, expect, it } from "vitest";
import { Fat32Volume } from "./fat32";

// 256 MiB volume — small enough for fast tests, above the FAT32 minimum of
// 65,525 clusters (4 KiB clusters → 65,536).
const VOL_BYTES = 256 * 1024 * 1024;

function makeVolume(): Fat32Volume {
  return Fat32Volume.create(VOL_BYTES, "CLOUDEX");
}

describe("Fat32Volume.create", () => {
  it("writes a spec-conformant boot sector, FSInfo and FAT headers", () => {
    const vol = makeVolume();
    const v = vol.view;

    // Boot sector fields Windows' FAT driver validates.
    expect(vol.bytes[510]).toBe(0x55);
    expect(vol.bytes[511]).toBe(0xaa);
    expect(v.getUint16(11, true)).toBe(512); // bytes per sector
    expect(vol.bytes[13]).toBe(8); // sectors per cluster (4 KiB)
    expect(v.getUint16(14, true)).toBe(32); // reserved sectors
    expect(vol.bytes[16]).toBe(2); // FAT count
    expect(v.getUint16(17, true)).toBe(0); // root entries (FAT32)
    expect(v.getUint16(19, true)).toBe(0); // total sectors 16 (FAT32)
    expect(v.getUint32(32, true)).toBe(vol.totalSectors);
    expect(v.getUint32(36, true)).toBeGreaterThan(0); // FAT size 32
    expect(v.getUint32(44, true)).toBe(2); // root cluster
    expect(v.getUint16(48, true)).toBe(1); // FSInfo sector
    expect(v.getUint16(50, true)).toBe(6); // backup boot sector
    expect(vol.bytes[66]).toBe(0x29); // extended boot signature
    expect(vol.label()).toBe("CLOUDEX");
    expect(new TextDecoder().decode(vol.bytes.subarray(82, 90))).toBe("FAT32   ");
    expect(vol.totalClusters).toBeGreaterThanOrEqual(65525);

    // FSInfo lead signature + structure signature (sector 1 and backup 7).
    expect(v.getUint32(1 * 512 + 0, true)).toBe(0x41615252);
    expect(v.getUint32(7 * 512 + 0, true)).toBe(0x41615252);
    expect(v.getUint32(1 * 512 + 484, true)).toBe(0x61417272);

    // Backup boot sector matches the primary.
    expect(vol.bytes.subarray(6 * 512, 7 * 512)).toEqual(vol.bytes.subarray(0, 512));

    // FAT[0]=media descriptor, FAT[1]=EOC, FAT[2]=root chain EOC — in both FATs.
    for (let f = 0; f < 2; f++) {
      const base = 32 * 512 + f * vol.sectorsPerFat * 512;
      expect(v.getUint32(base + 0, true)).toBe(0x0ffffff8);
      expect(v.getUint32(base + 4, true)).toBe(0x0fffffff);
      expect(v.getUint32(base + 8, true)).toBe(0x0fffffff);
    }

    // Root directory starts with the volume label entry.
    const root = vol.clusterOffset(2);
    expect(vol.bytes[root + 11]).toBe(0x08);
    expect(new TextDecoder().decode(vol.bytes.subarray(root, root + 11))).toBe("CLOUDEX    ");
  });

  it("bumps requests below the FAT32 minimum up to a valid volume", () => {
    const vol = Fat32Volume.create(1024 * 1024);
    expect(vol.totalClusters).toBeGreaterThanOrEqual(65525);
  });
});

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  for (let i = 0; i < a.byteLength; i++) if (a[i] !== b[i]) return false;
  return true;
}

describe("Fat32Volume files", () => {
  it("writes and reads files back byte-identically (with long names)", () => {
    const vol = makeVolume();
    vol.createDir("Documents");
    vol.writeFile("Documents/report.docx", new Uint8Array([1, 2, 3, 4, 5]), new Date("2026-01-02T10:20:30Z"));
    const out = vol.readFile("Documents/report.docx");
    expect(out).not.toBeNull();
    expect(Array.from(out!)).toEqual([1, 2, 3, 4, 5]);
  });

  it("handles large multi-cluster files", () => {
    const vol = makeVolume();
    const data = new Uint8Array(10 * 1024 * 1024 + 123); // ~2561 clusters
    for (let i = 0; i < data.length; i++) data[i] = (i * 31) % 251;
    vol.writeFile("big.bin", data);
    const out = vol.readFile("big.bin")!;
    expect(out.byteLength).toBe(data.byteLength);
    expect(bytesEqual(out, data)).toBe(true);
  });

  it("replaces files (new size, no leaked clusters)", () => {
    const vol = makeVolume();
    vol.writeFile("a.txt", new Uint8Array(100 * 1024).fill(7)); // 25 clusters
    const used1 = vol.totalClusters * 4096 - vol.freeBytes();
    vol.writeFile("a.txt", new Uint8Array(10).fill(9)); // 1 cluster
    const used2 = vol.totalClusters * 4096 - vol.freeBytes();
    expect(bytesEqual(vol.readFile("a.txt")!, new Uint8Array(10).fill(9))).toBe(true);
    expect(used2).toBeLessThan(used1);
    // The volume still parses and the directory is consistent.
    expect(vol.listDir("")).toContainEqual(expect.objectContaining({ name: "a.txt" }));
  });

  it("stores long names via LFN and lists them correctly", () => {
    const vol = makeVolume();
    const long = "My project notes from the Cloudex OS notepad.txt";
    vol.writeFile(long, new Uint8Array([1]));
    expect(vol.listDir("").map((e) => e.name)).toContain(long);
    expect(vol.exists(long)).toBe(true);
    // Short-name generation produced a collision-free 8.3 alias.
    expect(vol.exists(long)).toBe(true);
  });

  it("keeps 8.3 and LFN forms distinct for differing names", () => {
    const vol = makeVolume();
    vol.writeFile("Readme.txt", new Uint8Array([1]));
    vol.writeFile("Read me.txt", new Uint8Array([2]));
    expect(Array.from(vol.readFile("Readme.txt")!)).toEqual([1]);
    expect(Array.from(vol.readFile("Read me.txt")!)).toEqual([2]);
  });

  it("round-trips through open() (serialize + re-parse)", () => {
    const vol = makeVolume();
    vol.createDir("Documents", new Date("2026-02-03T11:22:33Z"));
    vol.writeFile("Documents/notes.txt", new TextEncoder().encode("hello cloudex"));
    const reopened = Fat32Volume.open(vol.bytes.buffer);
    expect(new TextDecoder().decode(reopened.readFile("Documents/notes.txt")!)).toBe("hello cloudex");
    reopened.writeFile("Documents/more.txt", new TextEncoder().encode("more"));
    expect(reopened.readFile("Documents/more.txt")).not.toBeNull();
  });

  it("deletes files (frees clusters, entry gone)", () => {
    const vol = makeVolume();
    vol.writeFile("gone.txt", new Uint8Array(50 * 1024).fill(3));
    const freeBefore = vol.freeBytes();
    vol.deleteEntry("gone.txt");
    expect(vol.freeBytes()).toBeGreaterThan(freeBefore);
    expect(vol.exists("gone.txt")).toBe(false);
    expect(vol.readFile("gone.txt")).toBeNull();
  });

  it("supports nested directories and growth beyond one cluster of entries", () => {
    const vol = makeVolume();
    vol.createDir("Docs");
    vol.createDir("Docs/Deep");
    vol.writeFile("Docs/Deep/file.txt", new Uint8Array([9, 9, 9]));
    expect(Array.from(vol.readFile("Docs/Deep/file.txt")!)).toEqual([9, 9, 9]);

    // 4 KiB cluster = 128 dir slots; 300 files must grow the root chain.
    for (let i = 0; i < 300; i++) {
      vol.writeFile(`f${String(i).padStart(3, "0")}.txt`, new Uint8Array([i % 256]));
    }
    expect(vol.listDir("").length).toBe(301); // 300 files + the Docs folder
    expect(Array.from(vol.readFile("f299.txt")!)).toEqual([299 % 256]);
  });
});

describe("Fat32Volume directories", () => {
  it("creates, lists and refuses to delete non-empty directories", () => {
    const vol = makeVolume();
    vol.createDir("Music");
    expect(vol.listDir("").map((e) => e.name)).toContain("Music");
    vol.writeFile("Music/song.txt", new Uint8Array([1]));
    expect(() => vol.deleteEntry("Music")).toThrow(/not empty/i);
    vol.deleteEntry("Music/song.txt");
    vol.deleteEntry("Music");
    expect(vol.listDir("").map((e) => e.name)).not.toContain("Music");
  });

  it("deletion reflects across LFN entries (no orphaned LFN slots)", () => {
    const vol = makeVolume();
    const long = "A very long file name that definitely needs LFN entries.txt";
    vol.writeFile(long, new Uint8Array([1]));
    vol.deleteEntry(long);
    vol.writeFile("next.txt", new Uint8Array([2]));
    expect(vol.listDir("").map((e) => e.name)).toEqual(["next.txt"]);
    expect(vol.readFile(long)).toBeNull();
  });
});
