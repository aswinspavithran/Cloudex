import { afterEach, describe, expect, it, vi } from "vitest";
import { loadValidatorWasm } from "./validatorWasm";
import { findDirEntryTS, parseBootCatalogTS, parsePvdTS, validateWindows7Iso } from "./iso";

vi.mock("./validatorWasm", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./validatorWasm")>();
  return { ...actual, loadValidatorWasm: vi.fn() };
});

/**
 * Fixture builders mirroring crates/cloudex-browser-bridge/tests/iso.rs —
 * the TS fallback and the Rust validator must agree on real ISO structures
 * (ECMA-119 §8.4 field offsets: logical block size at PVD byte 128, root
 * directory record at byte 156, both-endian u32 directory-record lengths).
 */
const ISO_BLOCK = 2048;

function dirRecord(name: string, lba: number, len: number, isDir: boolean): Uint8Array {
  let nameBytes = Array.from(name, (c) => c.charCodeAt(0));
  if (!isDir) {
    // Files carry the mandatory ";1" version suffix; extension-less files
    // get the separator dot too ("BOOTMGR.;1"), exactly like mastering
    // tools write them (ECMA-119 §7.5).
    if (!name.includes(".")) nameBytes = [...nameBytes, 0x2e];
    nameBytes = [...nameBytes, 0x3b, 0x31]; // ";1"
  }
  const rec = new Uint8Array(33 + nameBytes.length + ((33 + nameBytes.length) % 2 === 1 ? 1 : 0));
  const setU32 = (off: number, v: number, le: boolean) =>
    new DataView(rec.buffer).setUint32(off, v, le);
  setU32(2, lba, true);
  setU32(6, lba, false);
  setU32(10, len, true); // both-endian u32 data length (not a u64!)
  setU32(14, len, false);
  rec[25] = isDir ? 0x02 : 0x00;
  rec[32] = nameBytes.length;
  rec.set(nameBytes, 33);
  rec[0] = rec.length;
  return rec;
}

/**
 * Build a Windows-7-shaped fixture. `volumeBlocks` defaults to the large
 * value used by the pure parse tests; the end-to-end validation tests pass
 * the real block count so the declared volume matches the file size (the
 * truncation check compares them).
 */
function buildFixtureIso(volumeBlocksArg = 2_100_000): Uint8Array {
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

  // PVD — real ECMA-119 offsets.
  const pvd = descriptor(1);
  const label = "CLOUDEX_TEST_MEDIA";
  const volId = new Array(32).fill(0x20);
  for (let i = 0; i < label.length; i += 1) volId[i] = label.charCodeAt(i);
  pvd.set(volId, 40);
  const volumeBlocks = volumeBlocksArg;
  setU32(pvd, 80, volumeBlocks, true);
  setU32(pvd, 84, volumeBlocks, false);
  setU16(pvd, 120, 1, true); // volume set size
  setU16(pvd, 122, 1, false);
  setU16(pvd, 124, 1, true); // volume sequence number
  setU16(pvd, 126, 1, false);
  setU16(pvd, 128, 2048, true); // logical block size
  setU16(pvd, 130, 2048, false);
  setU32(pvd, 132, 96, true); // path table size
  setU32(pvd, 136, 96, false);
  setU32(pvd, 140, 21, true); // type-L path table location
  setU32(pvd, 148, 21, false); // type-M path table location
  pvd.set(dirRecord("\0", 20, ISO_BLOCK, true), 156); // root directory record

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
    dirRecord("BOOT", 22, ISO_BLOCK, true),
    dirRecord("BOOTMGR", 30, 406_720, false),
    dirRecord("SOURCES", 21, ISO_BLOCK, true),
  ];
  let pos = 0;
  for (const rec of rootRecords) {
    root.set(rec, pos);
    pos += rec.length;
  }

  // BOOT directory
  const boot = sector();
  const bootRecords = [
    dirRecord("\0", 22, ISO_BLOCK, true),
    dirRecord("\x01", 22, ISO_BLOCK, true),
    dirRecord("BCD", 23, 262_144, false),
  ];
  pos = 0;
  for (const rec of bootRecords) {
    boot.set(rec, pos);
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

  const iso = new Uint8Array(16 * ISO_BLOCK + 7 * ISO_BLOCK);
  const place = (buf: Uint8Array, lba: number) => iso.set(buf, lba * ISO_BLOCK);
  place(pvd, 16);
  place(br, 17);
  place(term, 18);
  place(cat, 19);
  place(root, 20);
  place(sources, 21);
  place(boot, 22);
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

  it("rejects the historical wrong root-record offset (regression)", () => {
    // Before the fix this crate read the root record at PVD byte 164 and the
    // block size at 136 — every genuine ISO failed with "root directory
    // record is malformed" because byte 164 is the root record's big-endian
    // extent-LBA high byte (always 0 for real media).
    const iso = buildFixtureIso();
    const rootRec = dirRecord("\0", 20, ISO_BLOCK, true);
    iso.fill(0, 16 * ISO_BLOCK + 156, 16 * ISO_BLOCK + 190);
    new DataView(iso.buffer).setUint32(16 * ISO_BLOCK + 136, 2048, true); // old wrong position
    iso.set(rootRec, 16 * ISO_BLOCK + 164); // old wrong position

    const info = parsePvdTS(iso);
    expect(info.found).toBe(false);
    expect(info.error).toBe("root directory record is malformed");
  });

  it("rejects malformed and ambiguous descriptors", () => {
    const withPvd = (mutate: (pvd: Uint8Array) => void) => {
      const iso = buildFixtureIso();
      mutate(iso.subarray(16 * ISO_BLOCK, 17 * ISO_BLOCK));
      return parsePvdTS(iso);
    };
    const view = (pvd: Uint8Array) =>
      new DataView(pvd.buffer, pvd.byteOffset, pvd.byteLength);

    // Root record shorter than the mandatory 34 bytes.
    let info = withPvd((pvd) => {
      pvd[156] = 33;
    });
    expect(info.found).toBe(false);
    expect(info.error).toBe("root directory record is malformed");

    // Root record is not a directory.
    info = withPvd((pvd) => {
      pvd[156 + 25] = 0x00;
    });
    expect(info.error).toBe("root directory record is not a directory");

    // Volume space size LE != BE.
    info = withPvd((pvd) => view(pvd).setUint32(84, 42, false));
    expect(info.error).toContain("volume space size endianness mismatch");

    // Logical block size LE != BE.
    info = withPvd((pvd) => view(pvd).setUint16(130, 4096, false));
    expect(info.error).toContain("logical block size is malformed");

    // Root extent outside the declared volume.
    info = withPvd((pvd) => {
      const bad = 2_100_001;
      view(pvd).setUint32(156 + 2, bad, true);
      view(pvd).setUint32(156 + 6, bad, false);
    });
    expect(info.error).toContain("outside the volume");

    // Zero-length root extent.
    info = withPvd((pvd) => {
      view(pvd).setUint32(156 + 10, 0, true);
      view(pvd).setUint32(156 + 14, 0, false);
    });
    expect(info.error).toBe("root directory extent is empty");
  });

  it("handles extents and lengths beyond 2 GiB (3.11 GiB media)", () => {
    const iso = buildFixtureIso();
    const pvd = iso.subarray(16 * ISO_BLOCK, 17 * ISO_BLOCK);
    const v = new DataView(pvd.buffer, pvd.byteOffset, pvd.byteLength);
    const volumeBlocks = Math.floor(3_340_000_000 / 2048); // 3.11 GiB volume
    v.setUint32(80, volumeBlocks, true);
    v.setUint32(84, volumeBlocks, false);
    const sourcesLba = 1_065_000; // byte 2,181,600,000 > 2^31

    // Root listing points at a SOURCES directory past the 2 GiB mark.
    const root = new Uint8Array(ISO_BLOCK);
    const recs = [
      dirRecord("\0", 20, ISO_BLOCK, true),
      dirRecord("\x01", 20, ISO_BLOCK, true),
      dirRecord("SOURCES", sourcesLba, ISO_BLOCK, true),
    ];
    let pos = 0;
    for (const rec of recs) {
      root.set(rec, pos);
      pos += rec.length;
    }
    iso.set(root, 20 * ISO_BLOCK);

    const info = parsePvdTS(iso);
    expect(info.found).toBe(true);
    expect(info.volumeBlocks).toBe(volumeBlocks);
    expect(info.volumeBlocks * info.blockSize).toBeLessThanOrEqual(3_340_000_000);

    const sources = findDirEntryTS(root, "SOURCES", 2048);
    expect(sources.lba * 2048).toBeGreaterThan(2 ** 31);
    expect(sources.lba).toBe(sourcesLba);

    // A payload entry recorded past 2 GiB with a ~2.95 GiB length.
    const dir = new Uint8Array(ISO_BLOCK);
    const payload = [
      dirRecord("\0", sourcesLba, ISO_BLOCK, true),
      dirRecord("\x01", sourcesLba, ISO_BLOCK, true),
      dirRecord("INSTALL.WIM", 1_500_000, 2_950_000_000, false),
    ];
    pos = 0;
    for (const rec of payload) {
      dir.set(rec, pos);
      pos += rec.length;
    }
    const installWim = findDirEntryTS(dir, "install.wim", 2048);
    expect(installWim.found).toBe(true);
    expect(installWim.lba).toBe(1_500_000);
    expect(installWim.len).toBe(2_950_000_000);
    expect(installWim.lba * 2048).toBeGreaterThan(2 ** 31);
    expect(installWim.len).toBeGreaterThan(2 ** 31);
  });
});

describe("findDirEntryTS", () => {
  it("finds files and directories case-insensitively", () => {
    const iso = buildFixtureIso();
    const root = iso.subarray(20 * ISO_BLOCK, 21 * ISO_BLOCK);
    const bootmgr = findDirEntryTS(root, "bootmgr", 2048);
    expect(bootmgr.found).toBe(true);
    expect(bootmgr.isDir).toBe(false);
    expect(bootmgr.lba).toBe(30);
    expect(bootmgr.len).toBe(406_720);

    const sources = findDirEntryTS(root, "Sources", 2048);
    expect(sources.found).toBe(true);
    expect(sources.isDir).toBe(true);
    expect(sources.lba).toBe(21);

    const sourcesDir = iso.subarray(21 * ISO_BLOCK, 22 * ISO_BLOCK);
    const installWim = findDirEntryTS(sourcesDir, "install.wim", 2048);
    expect(installWim.found).toBe(true);
    expect(installWim.len).toBe(2_331_000_000);

    expect(findDirEntryTS(root, "install.wim", 2048).found).toBe(false);
    expect(findDirEntryTS(sourcesDir, "boot.wim", 2048).found).toBe(true);
  });

  it("skips zero padding at sector boundaries and finds later entries", () => {
    const extent = new Uint8Array(2 * ISO_BLOCK);
    const recs = [
      dirRecord("\0", 20, ISO_BLOCK, true),
      dirRecord("\x01", 20, ISO_BLOCK, true),
      dirRecord("BOOTMGR", 30, 406_720, false),
    ];
    let pos = 0;
    for (const rec of recs) {
      extent.set(rec, pos);
      pos += rec.length;
    }
    extent.set(dirRecord("SOURCES", 21, ISO_BLOCK, true), ISO_BLOCK);
    expect(findDirEntryTS(extent, "BOOTMGR", 2048).found).toBe(true);
    expect(findDirEntryTS(extent, "SOURCES", 2048).found).toBe(true);
  });

  it("stops at a record crossing a sector boundary (malformed)", () => {
    // A record ending exactly at the boundary is legal and found: 57 dot
    // records (0..1938), a 66-byte filler record (1938..2004), then the
    // 44-byte BOOTMGR record ending exactly at 2048.
    const exact = new Uint8Array(2 * ISO_BLOCK);
    let pos = 0;
    while (pos + 34 <= 1938) {
      exact.set(dirRecord("\0", 20, ISO_BLOCK, true), pos);
      pos += 34;
    }
    expect(pos).toBe(1938);
    const filler = dirRecord("PADDING_DIRECTORY_RECORD_FILLER_0", 22, ISO_BLOCK, true);
    expect(filler.length).toBe(66);
    exact.set(filler, pos);
    pos += filler.length;
    expect(pos).toBe(2004);
    exact.set(dirRecord("BOOTMGR", 30, 406_720, false), 2004); // ends at 2048
    expect(findDirEntryTS(exact, "BOOTMGR", 2048).found).toBe(true);

    // A record crossing the boundary is malformed — the scan stops.
    const crossing = new Uint8Array(2 * ISO_BLOCK);
    pos = 0;
    while (pos + 34 <= ISO_BLOCK) {
      crossing.set(dirRecord("\0", 20, ISO_BLOCK, true), pos);
      pos += 34;
    }
    expect(pos).toBe(2040);
    crossing.set(dirRecord("BOOTMGR", 30, 406_720, false), 2040); // crosses 2048
    expect(findDirEntryTS(crossing, "BOOTMGR", 2048).found).toBe(false);
  });

  it("stops at records shorter than the 34-byte minimum", () => {
    const extent = new Uint8Array(ISO_BLOCK);
    extent.set(dirRecord("\0", 20, ISO_BLOCK, true), 0);
    extent[34] = 20; // malformed short "record"
    expect(findDirEntryTS(extent, "BOOTMGR", 2048).found).toBe(false);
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

// ---------------------------------------------------------------------------
// End-to-end staged validation over a real File object — both engines.
// ---------------------------------------------------------------------------

/** A mock of the real wasm-bindgen surface (snake_case getters, BigInt for
 * u64 fields — see cloudex_iso_validator.d.ts) delegating to the pure TS
 * implementations over the same bytes. Locks the iso.ts adapter. */
function fakeWasmModule() {
  return {
    default: async () => undefined,
    parse_pvd: (bytes: Uint8Array) => {
      const p = parsePvdTS(bytes);
      return {
        found: p.found,
        error: p.error,
        volume_label: p.volumeLabel,
        volume_blocks: p.volumeBlocks,
        block_size: p.blockSize,
        root_dir_lba: p.rootDirLba,
        root_dir_len: BigInt(Math.round(p.rootDirLen)),
        has_el_torito: p.hasElTorito,
        el_torito_catalog_lba: p.elToritoCatalogLba,
      };
    },
    find_dir_entry: (bytes: Uint8Array, name: string, sector: number) => {
      const e = findDirEntryTS(bytes, name, sector);
      return { found: e.found, lba: e.lba, len: BigInt(Math.round(e.len)), is_dir: e.isDir };
    },
    parse_boot_catalog: (bytes: Uint8Array) => {
      const c = parseBootCatalogTS(bytes);
      return {
        ok: c.ok,
        error: c.error,
        bootable: c.bootable,
        platform_id: c.platformId,
        media_type: c.mediaType,
        load_segment: c.loadSegment,
        sector_count: c.sectorCount,
        load_lba: c.loadLba,
      };
    },
    bridge_version: () => "cloudex-browser-bridge 0.1.0 (test)",
  };
}


/** Build a File from fixture bytes (typed to satisfy the DOM BlobPart). */
function fileFromParts(parts: Uint8Array[], name: string): File {
  return new File(parts.map((part) => part.slice().buffer as ArrayBuffer), name);
}

describe("validateWindows7Iso (staged, over a File)", () => {
  afterEach(() => {
    vi.mocked(loadValidatorWasm).mockReset();
  });

  it("accepts consistent media with the TypeScript fallback engine", async () => {
    vi.mocked(loadValidatorWasm).mockResolvedValue(null);
    const blocks = 22;
    // The staged validator requires a plausible file size (>= 33 sectors);
    // pad the fixture with empty sectors like real media padding.
    const file = fileFromParts([buildFixtureIso(blocks), new Uint8Array(18 * ISO_BLOCK)], "win7_like.iso");
    const report = await validateWindows7Iso(file);
    expect(report.engine).toBe("typescript");
    expect(report.isIso).toBe(true);
    expect(report.isWindows7Media).toBe(true);
    expect(report.error).toBeNull();
    expect(report.checks.map((c) => c.id)).toEqual([
      "size",
      "iso9660",
      "volume",
      "eltorito",
      "bootmgr",
      "boot-bcd",
      "install-wim",
      "boot-wim",
    ]);
    for (const check of report.checks) {
      expect(check.pass, `${check.id}: ${check.detail}`).toBe(true);
      expect(check.detail).not.toContain("NaN");
      expect(check.detail).not.toContain("undefined");
    }
  });

  it("normalises the wasm-bindgen surface (snake_case getters, BigInt) into the report", async () => {
    vi.mocked(loadValidatorWasm).mockResolvedValue(fakeWasmModule() as never);
    const blocks = 22;
    const file = fileFromParts([buildFixtureIso(blocks), new Uint8Array(18 * ISO_BLOCK)], "win7_like.iso");
    const report = await validateWindows7Iso(file);
    expect(report.engine).toBe("rust-wasm");
    expect(report.isWindows7Media).toBe(true);
    expect(report.volumeLabel).toBe("CLOUDEX_TEST_MEDIA");
    expect(report.blockSize).toBe(2048);
    expect(report.volumeSizeBytes).toBe(blocks * 2048);
    expect(report.bootable).toBe(true);
    for (const check of report.checks) {
      expect(check.pass, `${check.id}: ${check.detail}`).toBe(true);
      expect(check.detail).not.toContain("NaN");
      expect(check.detail).not.toContain("undefined");
    }
  });

  it("rejects a malformed root directory record end to end", async () => {
    vi.mocked(loadValidatorWasm).mockResolvedValue(null);
    const bytes = buildFixtureIso(22);
    bytes.fill(0, 16 * ISO_BLOCK + 156, 16 * ISO_BLOCK + 190); // break the record
    const file = fileFromParts([bytes, new Uint8Array(18 * ISO_BLOCK)], "broken.iso");
    const report = await validateWindows7Iso(file);
    expect(report.isIso).toBe(false);
    expect(report.isWindows7Media).toBe(false);
    expect(report.error).toBe("root directory record is malformed");
  });

  it("rejects a truncated download (declared volume larger than the file)", async () => {
    vi.mocked(loadValidatorWasm).mockResolvedValue(null);
    // Declares 4.1 GiB but the File is 45 KiB.
    const file = fileFromParts([buildFixtureIso(2_100_000), new Uint8Array(18 * ISO_BLOCK)], "truncated.iso");
    const report = await validateWindows7Iso(file);
    expect(report.isWindows7Media).toBe(false);
    expect(report.error).toContain("truncated");
    const volume = report.checks.find((c) => c.id === "volume");
    expect(volume?.pass).toBe(false);
  });
});
