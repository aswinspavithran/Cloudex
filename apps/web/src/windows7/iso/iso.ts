/**
 * Windows 7 installation-media validation.
 *
 * Cloudex-OS never ships Microsoft installation files. The user selects a
 * legally obtained Windows 7 SP1 ISO; this module validates that the file
 * really is bootable Windows 7 installation media before the emulator tries
 * to use it:
 *
 *   1. ISO 9660 primary volume descriptor (label, size, block size),
 *   2. El Torito boot record + boot catalog (is it bootable? no-emulation?),
 *   3. `BOOTMGR` at the root,
 *   4. `BOOT/BCD` (the boot configuration store),
 *   5. `SOURCES/INSTALL.WIM` (the installer payload) and `SOURCES/BOOT.WIM`,
 *   6. the declared volume size matching the real file size (truncated
 *      downloads are caught before the emulator ever runs).
 *
 * Parsing is pure and synchronous; file reads are staged because browsers
 * only expose file content asynchronously (`File.slice` + `arrayBuffer`).
 * The primary implementation is the Rust→WASM module in
 * crates/cloudex-browser-bridge; an equivalent TypeScript fallback keeps the
 * launcher working when that artifact has not been built.
 */
import type { ParsedBootCatalog, ParsedDirEntry, ParsedPvd } from "./validatorWasm";
import { loadValidatorWasm } from "./validatorWasm";

const ISO_BLOCK = 2048;
const PVD_SECTOR = 16;

// ---------------------------------------------------------------------------
// Pure TypeScript implementations (fallback when the WASM bridge is absent).
// Mirrors crates/cloudex-browser-bridge/src/lib.rs exactly.
// ---------------------------------------------------------------------------

function aString(bytes: Uint8Array): string {
  return new TextDecoder("utf-8", { fatal: false })
    .decode(bytes)
    .replace(/[ \u0000]+$/g, "");
}

/**
 * Parse the ISO 9660 primary volume descriptor (ECMA-119 §8.4) out of the
 * first bytes of a file. The real field offsets — used by every mastering
 * tool (oscdimg, genisoimage, pycdlib, xorriso) and covered by unit tests
 * against a pycdlib-generated fixture:
 *
 *   80  volume space size (LE u32 @80 + BE u32 @84)
 *   120 volume set size (LE u16 @120 + BE u16 @122)
 *   124 volume sequence number (LE u16 @124 + BE u16 @126)
 *   128 logical block size (LE u16 @128 + BE u16 @130)
 *   132 path table size (LE u32 @132 + BE u32 @136)
 *   140..155 path table locations
 *   156 root directory record (34 bytes — a standard directory record)
 *
 * Both-endian fields are cross-checked; a mismatch is malformed media, not
 * a value to guess.
 */
export function parsePvdTS(firstBytes: Uint8Array): ParsedPvd {
  const info: ParsedPvd = {
    found: false,
    error: "",
    volumeLabel: "",
    volumeBlocks: 0,
    blockSize: 0,
    rootDirLba: 0,
    rootDirLen: 0,
    hasElTorito: false,
    elToritoCatalogLba: 0,
  };
  if (firstBytes.length < (PVD_SECTOR + 1) * ISO_BLOCK) {
    info.error = "file too small for an ISO descriptor region";
    return info;
  }
  const view = new DataView(firstBytes.buffer, firstBytes.byteOffset, firstBytes.byteLength);
  for (let sector = PVD_SECTOR; sector < firstBytes.length / ISO_BLOCK; sector += 1) {
    const off = sector * ISO_BLOCK;
    if (firstBytes[off + 1] !== 0x43 || firstBytes[off + 2] !== 0x44) break; // "CD"
    const id = String.fromCharCode(...firstBytes.subarray(off + 1, off + 6));
    if (id !== "CD001") break;
    const type = firstBytes[off];
    if (type === 1 && !info.found) {
      info.volumeLabel = aString(firstBytes.subarray(off + 40, off + 72));

      // Volume space size: both-endian u32 at 80.
      const blocksLe = view.getUint32(off + 80, true);
      const blocksBe = view.getUint32(off + 84, false);
      if (blocksLe === 0) {
        info.error = "primary volume descriptor declares zero blocks";
        return info;
      }
      if (blocksLe !== blocksBe) {
        info.error = `volume space size endianness mismatch (LE ${blocksLe} vs BE ${blocksBe})`;
        return info;
      }

      // Logical block size: both-endian u16 at 128.
      const bsLe = view.getUint16(off + 128, true);
      const bsBe = view.getUint16(off + 130, false);
      if (bsLe === 0 || bsLe !== bsBe || (bsLe & (bsLe - 1)) !== 0) {
        info.error = `logical block size is malformed (LE ${bsLe} vs BE ${bsBe})`;
        return info;
      }

      // Root directory record: at least the mandatory 34 bytes at offset
      // 156 (a record length is a u8, so it always fits in the descriptor
      // sector from there).
      const root = off + 156;
      const recordLen = firstBytes[root];
      if (recordLen < 34) {
        info.error = "root directory record is malformed";
        return info;
      }
      if ((firstBytes[root + 25] & 0x02) === 0) {
        info.error = "root directory record is not a directory";
        return info;
      }
      const lbaLe = view.getUint32(root + 2, true);
      const lbaBe = view.getUint32(root + 6, false);
      if (lbaLe !== lbaBe) {
        info.error = `root directory extent endianness mismatch (LE ${lbaLe} vs BE ${lbaBe})`;
        return info;
      }
      // Data length is a both-endian u32 pair (a directory record length
      // field is 32-bit, not 64-bit).
      const lenLe = view.getUint32(root + 10, true);
      const lenBe = view.getUint32(root + 14, false);
      if (lenLe !== lenBe) {
        info.error = `root directory length endianness mismatch (LE ${lenLe} vs BE ${lenBe})`;
        return info;
      }
      if (lbaLe === 0 || lenLe === 0) {
        info.error = "root directory extent is empty";
        return info;
      }
      const extentBlocks = Math.ceil(lenLe / bsLe);
      if (lbaLe + extentBlocks > blocksLe) {
        info.error = `root directory extent (${lbaLe}+${extentBlocks} blocks) lies outside the volume (${blocksLe} blocks)`;
        return info;
      }

      info.volumeBlocks = blocksLe;
      info.blockSize = bsLe;
      info.rootDirLba = lbaLe;
      info.rootDirLen = lenLe;
      info.found = true;
    } else if (type === 0) {
      const sysId = aString(firstBytes.subarray(off + 7, off + 39));
      if (sysId.startsWith("EL TORITO")) {
        info.hasElTorito = true;
        info.elToritoCatalogLba = view.getUint32(off + 71, true);
      }
    } else if (type === 255) {
      break;
    }
  }
  if (!info.found && !info.error) {
    info.error = "no ISO 9660 primary volume descriptor found";
  }
  return info;
}

/**
 * Look up `name` in an ISO 9660 directory extent (case-insensitive, `;1`
 * version suffix ignored). `sectorSize` is the volume's logical block size
 * from the PVD (2048 for all bootable CD/DVD media). Records never cross a
 * sector boundary; a zero length byte means "skip to the next sector".
 * Records shorter than 34 bytes or crossing a boundary are malformed and
 * stop the scan. Pure so it can be tested without a File.
 */
export function findDirEntryTS(
  dirBytes: Uint8Array,
  name: string,
  sectorSize = ISO_BLOCK,
): ParsedDirEntry {
  const out: ParsedDirEntry = { found: false, lba: 0, len: 0, isDir: false };
  const wanted = name.toUpperCase();
  const sector = sectorSize >= 512 ? sectorSize : ISO_BLOCK;
  const view = new DataView(dirBytes.buffer, dirBytes.byteOffset, dirBytes.byteLength);
  let pos = 0;
  while (pos + 33 <= dirBytes.length) {
    const recordLen = dirBytes[pos];
    if (recordLen === 0) {
      const next = (Math.floor(pos / sector) + 1) * sector;
      if (next === pos) break; // Defensive: sector size <= 0.
      pos = next;
      continue;
    }
    if (recordLen < 34) break; // A directory record is at least 34 bytes.
    if (pos + recordLen > dirBytes.length) break; // Truncated extent.
    if (Math.floor(pos / sector) !== Math.floor((pos + recordLen - 1) / sector)) {
      break; // Records never cross a sector boundary.
    }
    const nameLen = dirBytes[pos + 32];
    if (nameLen > 0 && 33 + nameLen <= recordLen) {
      let raw = dirBytes.subarray(pos + 33, pos + 33 + nameLen);
      const semi = raw.indexOf(0x3b); // ";"
      if (semi >= 0) raw = raw.subarray(0, semi);
      // Extension-less files are written "BOOTMGR.;1" — strip the optional
      // separator dot before the version suffix (ECMA-119 §7.5).
      if (raw.length > 0 && raw[raw.length - 1] === 0x2e) {
        raw = raw.subarray(0, raw.length - 1);
      }
      const entryName = new TextDecoder().decode(raw).toUpperCase();
      const isDotRecord = nameLen === 1 && (dirBytes[pos + 33] === 0 || dirBytes[pos + 33] === 1);
      if (!isDotRecord && entryName === wanted) {
        out.found = true;
        out.lba = view.getUint32(pos + 2, true);
        // Data length is a both-endian u32 pair (max 4 GiB - 1 per extent;
        // Windows 7's < 4 GiB payload files need no multi-extent records).
        out.len = view.getUint32(pos + 10, true);
        out.isDir = (dirBytes[pos + 25] & 0x02) !== 0;
        return out;
      }
    }
    pos += recordLen;
  }
  return out;
}

export function parseBootCatalogTS(bytes: Uint8Array): ParsedBootCatalog {
  const info: ParsedBootCatalog = {
    ok: false,
    error: "",
    bootable: false,
    platformId: 0,
    mediaType: 0,
    loadSegment: 0,
    sectorCount: 0,
    loadLba: 0,
  };
  if (bytes.length < 64) {
    info.error = "boot catalog too short";
    return info;
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes[0] !== 0x01) {
    info.error = "unexpected validation entry header";
    return info;
  }
  if (bytes[30] !== 0x55 || bytes[31] !== 0xaa) {
    info.error = "validation entry key bytes are not 55 AA";
    return info;
  }
  info.platformId = bytes[1];
  info.bootable = bytes[32] === 0x88;
  info.mediaType = bytes[33];
  info.loadSegment = view.getUint16(34, true);
  info.sectorCount = view.getUint16(38, true);
  info.loadLba = view.getUint32(40, true);
  info.ok = true;
  return info;
}

// ---------------------------------------------------------------------------
// Staged validation of a real file
// ---------------------------------------------------------------------------

export interface IsoCheck {
  id: string;
  label: string;
  pass: boolean;
  detail: string;
}

export interface IsoValidationReport {
  /** Which validator implementation produced this report. */
  engine: "rust-wasm" | "typescript";
  fileName: string;
  fileSizeBytes: number;
  isIso: boolean;
  isWindows7Media: boolean;
  error: string | null;
  volumeLabel: string | null;
  volumeSizeBytes: number | null;
  blockSize: number | null;
  hasElTorito: boolean;
  bootable: boolean | null;
  bootMediaType: number | null;
  checks: IsoCheck[];
}

async function readRange(file: File, start: number, length: number): Promise<Uint8Array> {
  const end = Math.min(start + length, file.size);
  if (start >= file.size || end <= start) return new Uint8Array(0);
  const buffer = await file.slice(start, end).arrayBuffer();
  return new Uint8Array(buffer);
}

export async function validateWindows7Iso(file: File): Promise<IsoValidationReport> {
  const report: IsoValidationReport = {
    engine: "typescript",
    fileName: file.name,
    fileSizeBytes: file.size,
    isIso: false,
    isWindows7Media: false,
    error: null,
    volumeLabel: null,
    volumeSizeBytes: null,
    blockSize: null,
    hasElTorito: false,
    bootable: null,
    bootMediaType: null,
    checks: [],
  };

  const addCheck = (id: string, label: string, pass: boolean, detail: string) => {
    report.checks.push({ id, label, pass, detail });
  };

  // Prefer the Rust validator; fall back to the TypeScript one. The WASM
  // surface uses snake_case getters and BigInt for u64 fields — the
  // adapters below normalise both into the plain camelCase shapes every
  // downstream consumer (and the fallback implementation) uses.
  const wasm = await loadValidatorWasm();
  if (wasm) {
    report.engine = "rust-wasm";
  }
  const parsePvd = wasm
    ? (b: Uint8Array): ParsedPvd => {
        const r = wasm.parse_pvd(b);
        return {
          found: r.found,
          error: r.error,
          volumeLabel: r.volume_label,
          volumeBlocks: r.volume_blocks,
          blockSize: r.block_size,
          rootDirLba: r.root_dir_lba,
          rootDirLen: Number(r.root_dir_len),
          hasElTorito: r.has_el_torito,
          elToritoCatalogLba: r.el_torito_catalog_lba,
        };
      }
    : parsePvdTS;
  const findEntry = wasm
    ? (b: Uint8Array, n: string, sector: number): ParsedDirEntry => {
        const r = wasm.find_dir_entry(b, n, sector);
        return { found: r.found, lba: r.lba, len: Number(r.len), isDir: r.is_dir };
      }
    : findDirEntryTS;
  const parseCatalog = wasm
    ? (b: Uint8Array): ParsedBootCatalog => {
        const r = wasm.parse_boot_catalog(b);
        return {
          ok: r.ok,
          error: r.error,
          bootable: r.bootable,
          platformId: r.platform_id,
          mediaType: r.media_type,
          loadSegment: r.load_segment,
          sectorCount: r.sector_count,
          loadLba: r.load_lba,
        };
      }
    : parseBootCatalogTS;

  if (file.size < 33 * ISO_BLOCK) {
    report.error = `File is only ${file.size} bytes — far smaller than any Windows 7 ISO (typically > 3 GB).`;
    addCheck("size", "Plausible file size", false, `${file.size} bytes`);
    return report;
  }
  addCheck(
    "size",
    "Plausible file size",
    true,
    `${(file.size / (1024 * 1024 * 1024)).toFixed(2)} GiB`,
  );

  // Stage 1: descriptor region (sectors 16..32).
  const head = await readRange(file, 0, 64 * 1024);
  const pvd = parsePvd(head);
  if (!pvd.found) {
    report.error = pvd.error || "not an ISO 9660 image";
    addCheck("iso9660", "ISO 9660 file system", false, pvd.error);
    return report;
  }
  report.isIso = true;
  report.volumeLabel = pvd.volumeLabel;
  report.blockSize = pvd.blockSize;
  report.volumeSizeBytes = pvd.volumeBlocks * pvd.blockSize;
  report.hasElTorito = pvd.hasElTorito;
  addCheck(
    "iso9660",
    "ISO 9660 file system",
    true,
    `label "${pvd.volumeLabel}", ${pvd.volumeBlocks.toLocaleString()} blocks × ${pvd.blockSize} B, root directory at LBA ${pvd.rootDirLba.toLocaleString()}`,
  );

  // The declared volume size must match the real file — a file smaller than
  // its volume is a truncated download (a classic silent failure), a larger
  // file is merely padded.
  if (report.volumeSizeBytes !== null && file.size < report.volumeSizeBytes) {
    const missing = report.volumeSizeBytes - file.size;
    report.error =
      report.error ??
      `The file is ${missing.toLocaleString()} bytes shorter than the ISO volume it declares — the download is likely truncated.`;
    addCheck(
      "volume",
      "Volume size matches the file",
      false,
      `declares ${(report.volumeSizeBytes / (1024 * 1024 * 1024)).toFixed(2)} GiB, file is ${(file.size / (1024 * 1024 * 1024)).toFixed(2)} GiB`,
    );
  } else if (report.volumeSizeBytes !== null) {
    addCheck(
      "volume",
      "Volume size matches the file",
      true,
      `${pvd.volumeBlocks.toLocaleString()} blocks × ${pvd.blockSize} B = ${(
        report.volumeSizeBytes / (1024 * 1024 * 1024)
      ).toFixed(2)} GiB`,
    );
  }

  // Stage 2: El Torito boot catalog.
  if (pvd.hasElTorito) {
    const cat = await readRange(file, pvd.elToritoCatalogLba * pvd.blockSize, ISO_BLOCK);
    const catalog = cat.length >= 64 ? parseCatalog(cat) : null;
    if (catalog?.ok) {
      report.bootable = catalog.bootable;
      report.bootMediaType = catalog.mediaType;
      addCheck(
        "eltorito",
        "El Torito boot record",
        catalog.bootable,
        catalog.bootable
          ? `bootable, media type ${catalog.mediaType} (0 = no emulation), ${catalog.sectorCount} sectors at LBA ${catalog.loadLba}`
          : "catalog present but marked not bootable",
      );
    } else {
      addCheck("eltorito", "El Torito boot record", false, catalog?.error ?? "catalog unreadable");
    }
  } else {
    addCheck("eltorito", "El Torito boot record", false, "no boot record — media is not bootable");
  }

  // Stage 3: root directory — BOOTMGR + SOURCES (+ BOOT/BCD).
  const rootBytes = await readRange(file, pvd.rootDirLba * pvd.blockSize, pvd.rootDirLen || ISO_BLOCK);
  const bootmgr = findEntry(rootBytes, "BOOTMGR", pvd.blockSize);
  addCheck(
    "bootmgr",
    "BOOTMGR (Windows boot manager)",
    bootmgr.found,
    bootmgr.found ? `present, ${bootmgr.len.toLocaleString()} bytes` : "missing",
  );

  const bootDir = findEntry(rootBytes, "BOOT", pvd.blockSize);
  let bcd: ParsedDirEntry = { found: false, lba: 0, len: 0, isDir: false };
  if (bootDir.found && bootDir.isDir) {
    const bootBytes = await readRange(
      file,
      bootDir.lba * pvd.blockSize,
      Math.max(bootDir.len, ISO_BLOCK),
    );
    bcd = findEntry(bootBytes, "BCD", pvd.blockSize);
  }
  addCheck(
    "boot-bcd",
    "BOOT/BCD (boot configuration)",
    bcd.found,
    bcd.found ? `present, ${bcd.len.toLocaleString()} bytes` : "missing",
  );

  const sourcesDir = findEntry(rootBytes, "SOURCES", pvd.blockSize);
  let installWim: ParsedDirEntry = { found: false, lba: 0, len: 0, isDir: false };
  let bootWim: ParsedDirEntry = { found: false, lba: 0, len: 0, isDir: false };
  if (sourcesDir.found && sourcesDir.isDir) {
    const sourcesBytes = await readRange(
      file,
      sourcesDir.lba * pvd.blockSize,
      Math.max(sourcesDir.len, ISO_BLOCK),
    );
    installWim = findEntry(sourcesBytes, "INSTALL.WIM", pvd.blockSize);
    bootWim = findEntry(sourcesBytes, "BOOT.WIM", pvd.blockSize);
  }
  addCheck(
    "install-wim",
    "SOURCES/INSTALL.WIM (installer payload)",
    installWim.found,
    installWim.found
      ? `present, ${(installWim.len / (1024 * 1024 * 1024)).toFixed(2)} GiB`
      : "missing",
  );
  addCheck(
    "boot-wim",
    "SOURCES/BOOT.WIM (boot environment)",
    bootWim.found,
    bootWim.found ? `present, ${(bootWim.len / (1024 * 1024)).toFixed(0)} MiB` : "missing",
  );

  // Windows 7 installation media = bootable ISO 9660 + the full installer
  // layout. A truncated file (smaller than its declared volume) never
  // qualifies, even when every early directory entry looks right.
  report.isWindows7Media =
    pvd.found &&
    bootmgr.found &&
    bcd.found &&
    installWim.found &&
    bootWim.found &&
    report.bootable === true &&
    report.volumeSizeBytes !== null &&
    file.size >= report.volumeSizeBytes;

  if (report.isWindows7Media) {
    report.error = null;
  }

  return report;
}
