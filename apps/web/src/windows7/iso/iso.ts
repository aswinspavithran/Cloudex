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
 *   4. `SOURCES/INSTALL.WIM` (the installer payload) and `SOURCES/BOOT.WIM`.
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
      info.volumeBlocks = view.getUint32(off + 80, true);
      info.blockSize = view.getUint16(off + 136, true) || ISO_BLOCK;
      info.rootDirLba = view.getUint32(off + 166, true);
      info.rootDirLen = Number(view.getBigUint64(off + 174, true));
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

export function findDirEntryTS(dirBytes: Uint8Array, name: string): ParsedDirEntry {
  const out: ParsedDirEntry = { found: false, lba: 0, len: 0, isDir: false };
  const wanted = name.toUpperCase();
  const view = new DataView(dirBytes.buffer, dirBytes.byteOffset, dirBytes.byteLength);
  let pos = 0;
  while (pos + 33 <= dirBytes.length) {
    const recordLen = dirBytes[pos];
    if (recordLen === 0) {
      pos = (Math.floor(pos / ISO_BLOCK) + 1) * ISO_BLOCK;
      continue;
    }
    if (pos + recordLen > dirBytes.length) break;
    const nameLen = dirBytes[pos + 32];
    if (nameLen > 0 && 33 + nameLen <= recordLen) {
      let raw = dirBytes.subarray(pos + 33, pos + 33 + nameLen);
      const semi = raw.indexOf(0x3b); // ";"
      if (semi >= 0) raw = raw.subarray(0, semi);
      const entryName = new TextDecoder().decode(raw).toUpperCase();
      const isDotRecord = nameLen === 1 && (dirBytes[pos + 33] === 0 || dirBytes[pos + 33] === 1);
      if (!isDotRecord && entryName === wanted) {
        out.found = true;
        out.lba = view.getUint32(pos + 2, true);
        out.len = Number(view.getBigUint64(pos + 10, true));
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

  // Prefer the Rust validator; fall back to the TypeScript one.
  const wasm = await loadValidatorWasm();
  if (wasm) {
    report.engine = "rust-wasm";
  }
  const parsePvd = wasm ? (b: Uint8Array) => wasm.parse_pvd(b) : parsePvdTS;
  const findEntry = wasm ? (b: Uint8Array, n: string) => wasm.find_dir_entry(b, n) : findDirEntryTS;
  const parseCatalog = wasm ? (b: Uint8Array) => wasm.parse_boot_catalog(b) : parseBootCatalogTS;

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
    `label "${pvd.volumeLabel}", ${pvd.volumeBlocks.toLocaleString()} blocks × ${pvd.blockSize} B`,
  );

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

  // Stage 3: root directory — BOOTMGR + SOURCES.
  const rootBytes = await readRange(file, pvd.rootDirLba * pvd.blockSize, pvd.rootDirLen || ISO_BLOCK);
  const bootmgr = findEntry(rootBytes, "BOOTMGR");
  addCheck(
    "bootmgr",
    "BOOTMGR (Windows boot manager)",
    bootmgr.found,
    bootmgr.found ? `present, ${bootmgr.len.toLocaleString()} bytes` : "missing",
  );

  const sourcesDir = findEntry(rootBytes, "SOURCES");
  let installWim: ParsedDirEntry = { found: false, lba: 0, len: 0, isDir: false };
  let bootWim: ParsedDirEntry = { found: false, lba: 0, len: 0, isDir: false };
  if (sourcesDir.found && sourcesDir.isDir) {
    const sourcesBytes = await readRange(
      file,
      sourcesDir.lba * pvd.blockSize,
      Math.max(sourcesDir.len, ISO_BLOCK),
    );
    installWim = findEntry(sourcesBytes, "INSTALL.WIM");
    bootWim = findEntry(sourcesBytes, "BOOT.WIM");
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

  report.isWindows7Media =
    pvd.found &&
    bootmgr.found &&
    installWim.found &&
    bootWim.found &&
    report.bootable === true;

  return report;
}
