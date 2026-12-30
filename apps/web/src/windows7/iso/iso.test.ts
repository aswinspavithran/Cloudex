import { describe, expect, it } from "vitest";
import { findDirEntryTS, parseBootCatalogTS, parsePvdTS } from "./iso";

/**
 * Fixture builder mirroring crates/cloudex-browser-bridge/tests/iso.rs —
 * the TS fallback and the Rust validator must agree on real ISO structures.
 */
const ISO_BLOCK = 2048;

function dirRecord(name: string, lba: number, len: number, isDir: boolean): Uint8Array {
  let nameBytes = Array.from(name, (c) => c.charCodeAt(0));
  if (!isDir) nameBytes = [...nameBytes, 0x3b, 0x31]; // ";1"
  const rec = new Uint8Array(33 + nameBytes.length + ((33 + nameBytes.length) % 2 === 1 ? 1 : 0));
  rec.set([lba & 0xff, (lba >> 8) & 0xff, (lba >> 16) & 0xff, (lba >> 24) & 0xff], 2);
  const lenBytes = [];
  let n = len;
  for (let i = 0; i < 8; i += 1) {
    lenBytes.push(n & 0xff);
    n = Math.floor(n / 256);
  }
  rec.set(lenBytes, 10);
  rec[25] = isDir ? 0x02 : 0x00;
  rec[32] = nameBytes.length;
  rec.set(nameBytes, 33);
  rec[0] = rec.length;
  return rec;
}

function buildFixtureIso(): Uint8Array {
  const sector = () => new Uint8Array(ISO_BLOCK);
  const descriptor = (kind: number) => {
    const d = sector();
    d[0] = kind;
    d.set([0x43, 0x44, 0x30, 0x30, 0x31], 1); // "CD001"
    d[6] = 1;
    return d;
  };
  const setU16 = (buf: Uint8Array, off: number, v: number, le = true) =>
    new DataView(buf.buffer).setUint16(off, v, le);
  const setU32 = (buf: Uint8Array, off: number, v: number, le = true) =>
    new DataView(buf.buffer).setUint32(off, v, le);

  // PVD
  const pvd = descriptor(1);
  const label = "CLOUDEX_TEST_MEDIA";
  const volId = new Array(32).fill(0x20);
  for (let i = 0; i < label.length; i += 1) volId[i] = label.charCodeAt(i);
  pvd.set(volId, 40);
  const volumeBlocks = 2_100_000;
  setU32(pvd, 80, volumeBlocks, true);
  setU32(pvd, 84, volumeBlocks, false); // BE copy
  setU16(pvd, 120, 1, true); // volume set size
  setU16(pvd, 128, 1, true); // volume sequence
  setU16(pvd, 136, 2048, true); // logical block size
  setU16(pvd, 138, 2048, false);
  pvd.set(dirRecord("\0", 20, ISO_BLOCK, true), 164);

  // El Torito boot record (type 0)
  const br = descriptor(0);
  br.set(
    Array.from("EL TORITO SPECIFICATION", (c) => c.charCodeAt(0)).concat(new Array(32 - 23).fill(0x20)),
    7,
  );
  setU32(br, 71, 19, true); // boot catalog LBA

  const term = descriptor(255);

  // Boot catalog
  const cat = sector();
  cat[0] = 0x01;
  cat.set(Array.from("CLOUDEX TEST CATALOG".padEnd(24, " "), (c) => c.charCodeAt(0)), 4);
  cat[30] = 0x55;
  cat[31] = 0xaa;
  cat[32] = 0x88; // bootable
  cat[33] = 0x00; // no emulation
  setU16(cat, 38, 8, true); // sector count
  setU32(cat, 40, 32, true); // load LBA

  // Root directory
  const root = sector();
  const rootRecords = [
    dirRecord("\0", 20, ISO_BLOCK, true),
    dirRecord("\x01", 20, ISO_BLOCK, true),
    dirRecord("BOOTMGR", 30, 406_720, false),
    dirRecord("SOURCES", 21, ISO_BLOCK, true),
  ];
  let pos = 0;
  for (const rec of rootRecords) {
    root.set(rec, pos);
    pos += rec.length;
  }

  // SOURCES directory
  const sources = sector();
  const sourceRecords = [
    dirRecord("\0", 21, ISO_BLOCK, true),
    dirRecord("\x01", 21, ISO_BLOCK, true),
    dirRecord("INSTALL.WIM", 31, 2_331_000_000, false),
    dirRecord("BOOT.WIM", 32, 170_000_000, false),
  ];
  pos = 0;
  for (const rec of sourceRecords) {
    sources.set(rec, pos);
    pos += rec.length;
  }

  const iso = new Uint8Array(16 * ISO_BLOCK + 6 * ISO_BLOCK);
  const place = (buf: Uint8Array, lba: number) => iso.set(buf, lba * ISO_BLOCK);
  place(pvd, 16);
  place(br, 17);
  place(term, 18);
  place(cat, 19);
  place(root, 20);
  place(sources, 21);
  return iso;
}

describe("parsePvdTS", () => {
  it("parses a Windows-7-shaped ISO", () => {
    const info = parsePvdTS(buildFixtureIso());
    expect(info.found).toBe(true);
    expect(info.volumeLabel).toBe("CLOUDEX_TEST_MEDIA");
    expect(info.volumeBlocks).toBe(2_100_000);
    expect(info.blockSize).toBe(2048);
    expect(info.rootDirLba).toBe(20);
    expect(info.rootDirLen).toBe(2048);
    expect(info.hasElTorito).toBe(true);
    expect(info.elToritoCatalogLba).toBe(19);
  });

  it("rejects non-ISO input", () => {
    const info = parsePvdTS(new Uint8Array(64 * 1024));
    expect(info.found).toBe(false);
    expect(info.error.length).toBeGreaterThan(0);
  });
});

describe("findDirEntryTS", () => {
  it("finds files and directories case-insensitively", () => {
    const iso = buildFixtureIso();
    const root = iso.subarray(20 * ISO_BLOCK, 21 * ISO_BLOCK);
    const bootmgr = findDirEntryTS(root, "bootmgr");
    expect(bootmgr.found).toBe(true);
    expect(bootmgr.isDir).toBe(false);
    expect(bootmgr.lba).toBe(30);
    expect(bootmgr.len).toBe(406_720);

    const sources = findDirEntryTS(root, "Sources");
    expect(sources.found).toBe(true);
    expect(sources.isDir).toBe(true);
    expect(sources.lba).toBe(21);

    const sourcesDir = iso.subarray(21 * ISO_BLOCK, 22 * ISO_BLOCK);
    const installWim = findDirEntryTS(sourcesDir, "install.wim");
    expect(installWim.found).toBe(true);
    expect(installWim.len).toBe(2_331_000_000);

    expect(findDirEntryTS(root, "install.wim").found).toBe(false);
    expect(findDirEntryTS(sourcesDir, "boot.wim").found).toBe(true);
  });
});

describe("parseBootCatalogTS", () => {
  it("parses the El Torito initial entry", () => {
    const iso = buildFixtureIso();
    const cat = iso.subarray(19 * ISO_BLOCK, 20 * ISO_BLOCK);
    const info = parseBootCatalogTS(cat);
    expect(info.ok).toBe(true);
    expect(info.bootable).toBe(true);
    expect(info.mediaType).toBe(0);
    expect(info.sectorCount).toBe(8);
    expect(info.loadLba).toBe(32);
  });

  it("rejects a corrupt validation entry", () => {
    const bad = new Uint8Array(64);
    const info = parseBootCatalogTS(bad);
    expect(info.ok).toBe(false);
  });
});
