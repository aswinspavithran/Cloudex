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
 * The installer files are looked up in the ISO 9660 tree first, then —
 * because real Windows 7 retail media is mastered with UDF and often
 * carries an EMPTY ISO 9660 bridge tree — in the UDF file system
 * (anchor at sector 256, ECMA-167 descriptor walk).
 *
 * Parsing is pure and synchronous; file reads are staged because browsers
 * only expose file content asynchronously (`File.slice` + `arrayBuffer`).
 * The primary implementation is the Rust→WASM module in
 * crates/cloudex-browser-bridge; an equivalent TypeScript fallback keeps the
 * launcher working when that artifact has not been built.
 */
import type {
  ParsedBootCatalog,
  ParsedDirEntry,
  ParsedPvd,
  ParsedUdfAnchor,
  ParsedUdfDirEntry,
  ParsedUdfFileEntry,
  ParsedUdfFsd,
  ParsedUdfVolume,
} from "./validatorWasm";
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
// UDF (ECMA-167 / OSTA) — pure TypeScript fallback for when the Rust→WASM
// module is absent. Mirrors the Rust implementation exactly.
// ---------------------------------------------------------------------------

export function parseUdfAnchorTS(sector: Uint8Array): ParsedUdfAnchor {
  const out: ParsedUdfAnchor = { found: false, error: "", vdsLba: 0, vdsLen: 0 };
  if (sector.length < ISO_BLOCK) {
    out.error = "anchor sector too short";
    return out;
  }
  const view = new DataView(sector.buffer, sector.byteOffset, sector.byteLength);
  if (view.getUint16(0, true) !== 2) {
    out.error = `no UDF anchor descriptor (tag ${view.getUint16(0, true)})`;
    return out;
  }
  const len = view.getUint32(16, true);
  const lba = view.getUint32(20, true);
  if (len === 0 || lba === 0 || len > 1 << 20) {
    out.error = `UDF anchor points at a nonsensical descriptor sequence (${len} bytes at ${lba})`;
    return out;
  }
  out.vdsLen = len;
  out.vdsLba = lba;
  out.found = true;
  return out;
}

export function parseUdfVolumeDescriptorsTS(vdsBytes: Uint8Array): ParsedUdfVolume {
  const out: ParsedUdfVolume = {
    ok: false,
    error: "",
    logicalBlockSize: 0,
    fsdLba: 0,
    fsdPartition: 0,
    partitionStart: 0,
    partitionMaps: 0,
  };
  if (vdsBytes.length === 0 || vdsBytes.length % ISO_BLOCK !== 0) {
    out.error = "volume descriptor sequence is not whole sectors";
    return out;
  }
  const view = new DataView(vdsBytes.buffer, vdsBytes.byteOffset, vdsBytes.byteLength);
  let fsd: { lba: number; part: number } | null = null;
  const partStarts = new Map<number, number>();
  const mapPartNums: number[] = [];
  let mapsSeen = false;

  for (let off = 0; off < vdsBytes.length; off += ISO_BLOCK) {
    const tag = view.getUint16(off, true);
    if (tag === 8) break; // terminating descriptor
    if (tag === 5) {
      // Partition Descriptor: number @22, start @188.
      const num = view.getUint16(off + 22, true);
      if (!partStarts.has(num)) partStarts.set(num, view.getUint32(off + 188, true));
    } else if (tag === 6) {
      const bs = view.getUint32(off + 212, true);
      if (bs !== ISO_BLOCK) {
        out.error = `UDF logical block size is ${bs}, only 2048-byte media are supported`;
        return out;
      }
      out.logicalBlockSize = bs;
      fsd = { lba: view.getUint32(off + 252, true), part: view.getUint16(off + 256, true) };
      if (!mapsSeen) {
        const numMaps = view.getUint32(off + 268, true);
        let offset = 440;
        for (let m = 0; m < numMaps; m += 1) {
          if (offset + 2 > ISO_BLOCK) break;
          const mapType = vdsBytes[off + offset];
          const mapLen = vdsBytes[off + offset + 1];
          if (mapType !== 1) {
            out.error = `unsupported partition map type ${mapType} (only type-1 partitions are supported)`;
            return out;
          }
          if (mapLen < 6 || offset + mapLen > ISO_BLOCK) {
            out.error = "partition map is malformed";
            return out;
          }
          mapPartNums.push(view.getUint16(off + offset + 4, true));
          offset += mapLen;
        }
        out.partitionMaps = numMaps;
        mapsSeen = true;
      }
    }
  }
  if (!fsd) {
    out.error = "no UDF logical volume descriptor found";
    return out;
  }
  const partNum = mapPartNums[fsd.part];
  if (partNum === undefined) {
    out.error = `partition reference ${fsd.part} has no partition map`;
    return out;
  }
  const start = partStarts.get(partNum);
  if (start === undefined) {
    out.error = `partition ${partNum} has no partition descriptor`;
    return out;
  }
  out.fsdLba = fsd.lba;
  out.fsdPartition = fsd.part;
  out.partitionStart = start;
  out.ok = true;
  return out;
}

export function parseUdfFsdTS(bytes: Uint8Array): ParsedUdfFsd {
  const out: ParsedUdfFsd = { ok: false, error: "", rootLba: 0, rootPartition: 0 };
  if (bytes.length < ISO_BLOCK) {
    out.error = "file set descriptor too short";
    return out;
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const tag = view.getUint16(0, true);
  if (tag !== 256) {
    out.error = `expected a file set descriptor (tag 256), found tag ${tag}`;
    return out;
  }
  out.rootLba = view.getUint32(404, true);
  out.rootPartition = view.getUint16(408, true);
  if (out.rootLba === 0) {
    out.error = "file set descriptor has an empty root directory";
    return out;
  }
  out.ok = true;
  return out;
}

export function parseUdfFileEntryTS(bytes: Uint8Array): ParsedUdfFileEntry {
  const out: ParsedUdfFileEntry = {
    ok: false,
    error: "",
    isDir: false,
    infoLen: 0,
    adType: 0,
    extents: [],
    embedded: new Uint8Array(0),
  };
  if (bytes.length < ISO_BLOCK) {
    out.error = "file entry too short";
    return out;
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const tag = view.getUint16(0, true);
  if (tag === 266) {
    out.error = "extended file entries (UDF ≥ 2.00) are not supported";
    return out;
  }
  if (tag !== 261) {
    out.error = `expected a file entry (tag 261), found tag ${tag}`;
    return out;
  }
  out.isDir = bytes[16 + 11] === 4;
  out.adType = view.getUint16(16 + 18, true) & 7;
  out.infoLen = Number(view.getBigUint64(56, true));
  const lenExtended = view.getUint32(168, true);
  const lenAlloc = view.getUint32(172, true);
  if (lenExtended > ISO_BLOCK || 176 + lenExtended + lenAlloc > ISO_BLOCK) {
    out.error = "file entry allocation descriptors are malformed";
    return out;
  }
  if (out.adType === 3) {
    out.embedded = bytes.subarray(176 + lenExtended, 176 + lenExtended + lenAlloc);
  } else if (out.adType === 0 || out.adType === 1) {
    const step = out.adType === 0 ? 8 : 16;
    const start = 176 + lenExtended;
    for (let pos = start; pos + step <= start + lenAlloc; pos += step) {
      const raw = view.getUint32(pos, true);
      const lbn = view.getUint32(pos + 4, true);
      const kind = raw >>> 30;
      const length = raw & 0x3fffffff;
      if (kind === 1) {
        out.error = "allocation extent chains are not supported";
        return out;
      }
      if (kind === 0 && length > 0) out.extents.push({ len: length, lba: lbn });
    }
  } else {
    out.error = `unsupported allocation descriptor type ${out.adType}`;
    return out;
  }
  out.ok = true;
  return out;
}

export function findUdfEntryTS(dirBytes: Uint8Array, name: string): ParsedUdfDirEntry {
  const out: ParsedUdfDirEntry = { found: false, lba: 0, partition: 0, isDir: false };
  const view = new DataView(dirBytes.buffer, dirBytes.byteOffset, dirBytes.byteLength);
  const wanted = name.toUpperCase(); // Unicode-aware, like the Rust side.
  let pos = 0;
  while (pos + 38 <= dirBytes.length) {
    if (view.getUint16(pos, true) !== 257) break;
    if (view.getUint16(pos + 16, true) !== 1) break;
    const characteristics = dirBytes[pos + 18];
    const nameLen = dirBytes[pos + 19];
    const icbLbn = view.getUint32(pos + 24, true);
    const icbPart = view.getUint16(pos + 28, true);
    const implLen = view.getUint16(pos + 36, true);
    const nameStart = pos + 38 + implLen;
    const nameEnd = nameStart + nameLen;
    if (nameEnd > dirBytes.length) break;
    const isParent = (characteristics & 0x08) !== 0;
    if (nameLen > 0 && !isParent) {
      const comp = dirBytes[nameStart];
      let decoded: string;
      if (comp === 16) {
        let s = "";
        for (let i = nameStart + 1; i + 1 < nameEnd; i += 2) {
          s += String.fromCharCode((dirBytes[i] << 8) | dirBytes[i + 1]);
        }
        decoded = s;
      } else {
        decoded = new TextDecoder("latin1").decode(dirBytes.subarray(nameStart + 1, nameEnd));
      }
      if (decoded.toUpperCase() === wanted) {
        out.found = true;
        out.lba = icbLbn;
        out.partition = icbPart;
        out.isDir = (characteristics & 0x02) !== 0;
        return out;
      }
    }
    pos = (nameEnd + 3) & ~3;
  }
  return out;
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
  /** Which file system actually carries the Windows installer files. */
  fileLayer: "ISO 9660" | "UDF" | null;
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
    fileLayer: null,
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
  const parseUdfAnchor = wasm
    ? (b: Uint8Array): ParsedUdfAnchor => {
        const r = wasm.parse_udf_anchor(b);
        return { found: r.found, error: r.error, vdsLba: r.vds_lba, vdsLen: r.vds_len };
      }
    : parseUdfAnchorTS;
  const parseUdfVolume = wasm
    ? (b: Uint8Array): ParsedUdfVolume => {
        const r = wasm.parse_udf_volume_descriptors(b);
        return {
          ok: r.ok,
          error: r.error,
          logicalBlockSize: r.logical_block_size,
          fsdLba: r.fsd_lba,
          fsdPartition: r.fsd_partition,
          partitionStart: r.partition_start,
          partitionMaps: r.partition_maps,
        };
      }
    : parseUdfVolumeDescriptorsTS;
  const parseUdfFsd = wasm
    ? (b: Uint8Array): ParsedUdfFsd => {
        const r = wasm.parse_udf_fsd(b);
        return { ok: r.ok, error: r.error, rootLba: r.root_lba, rootPartition: r.root_partition };
      }
    : parseUdfFsdTS;
  const parseUdfFe = wasm
    ? (b: Uint8Array): ParsedUdfFileEntry => {
        const r = wasm.parse_udf_file_entry(b);
        const extents: Array<{ len: number; lba: number }> = [];
        for (let i = 0; i < r.extent_count; i += 1) {
          extents.push({ len: r.extent_len(i), lba: r.extent_lba(i) });
        }
        return {
          ok: r.ok,
          error: r.error,
          isDir: r.is_dir,
          infoLen: Number(r.info_len),
          adType: r.ad_type,
          extents,
          embedded: r.embedded_bytes(),
        };
      }
    : parseUdfFileEntryTS;
  const findUdfEntry = wasm
    ? (b: Uint8Array, n: string): ParsedUdfDirEntry => {
        const r = wasm.find_udf_entry(b, n);
        return { found: r.found, lba: r.lba, partition: r.partition, isDir: r.is_dir };
      }
    : findUdfEntryTS;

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

  // Stage 3: locate the Windows installer files. Windows media carries a
  // UDF file system; the ISO 9660 layer is sometimes just a bridge whose
  // directory tree is empty (real Windows 7 retail media is mastered this
  // way). Look in the ISO 9660 tree first, then fall back to UDF.
  const rootBytes = await readRange(file, pvd.rootDirLba * pvd.blockSize, pvd.rootDirLen || ISO_BLOCK);
  let bootmgr = findEntry(rootBytes, "BOOTMGR", pvd.blockSize);
  let bootDir = findEntry(rootBytes, "BOOT", pvd.blockSize);
  let sourcesDir = findEntry(rootBytes, "SOURCES", pvd.blockSize);

  let bcd: ParsedDirEntry = { found: false, lba: 0, len: 0, isDir: false };
  if (bootDir.found && bootDir.isDir) {
    const bootBytes = await readRange(
      file,
      bootDir.lba * pvd.blockSize,
      Math.max(bootDir.len, ISO_BLOCK),
    );
    bcd = findEntry(bootBytes, "BCD", pvd.blockSize);
  }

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

  let fileLayer: "ISO 9660" | "UDF" | null =
    bootmgr.found && bcd.found && installWim.found && bootWim.found ? "ISO 9660" : null;

  // Stage 3b: UDF fallback. Windows 7 SP1 retail media (oscdimg with UDF,
  // no ISO bridge) only lists its files here.
  if (!fileLayer) {
    // The anchor lives at volume sector 256 (and mirrored at the last
    // sectors); 256 is where every real image carries it.
    const anchorSector = await readRange(file, 256 * ISO_BLOCK, ISO_BLOCK);
    const anchor = parseUdfAnchor(anchorSector);
    if (anchor.found) {
      const vds = await readRange(file, anchor.vdsLba * ISO_BLOCK, anchor.vdsLen);
      const volume = parseUdfVolume(vds);
      if (volume.ok) {
        const fsdBytes = await readRange(
          file,
          (volume.partitionStart + volume.fsdLba) * ISO_BLOCK,
          ISO_BLOCK,
        );
        const fsd = parseUdfFsd(fsdBytes);
        if (fsd.ok && fsd.rootPartition === volume.fsdPartition) {
          const partBase = volume.partitionStart;
          const readFe = async (lba: number): Promise<ParsedUdfFileEntry> =>
            parseUdfFe(await readRange(file, (partBase + lba) * ISO_BLOCK, ISO_BLOCK));
          const dirContent = async (fe: ParsedUdfFileEntry): Promise<Uint8Array> => {
            if (fe.adType === 3) return fe.embedded;
            const chunks: Uint8Array[] = [];
            for (const ext of fe.extents) {
              chunks.push(await readRange(file, (partBase + ext.lba) * ISO_BLOCK, ext.len));
            }
            const total = chunks.reduce((n, c) => n + c.length, 0);
            const out = new Uint8Array(total);
            let off = 0;
            for (const c of chunks) {
              out.set(c, off);
              off += c.length;
            }
            return out;
          };

          const rootFe = await readFe(fsd.rootLba);
          if (rootFe.ok && rootFe.isDir) {
            const root = await dirContent(rootFe);
            const udfBootmgr = findUdfEntry(root, "BOOTMGR");
            const udfBoot = findUdfEntry(root, "BOOT");
            const udfSources = findUdfEntry(root, "SOURCES");
            let udfBcd: ParsedUdfDirEntry = { found: false, lba: 0, partition: 0, isDir: false };
            let udfInstall: ParsedUdfDirEntry = { found: false, lba: 0, partition: 0, isDir: false };
            let udfBootWim: ParsedUdfDirEntry = { found: false, lba: 0, partition: 0, isDir: false };

            if (udfBoot.found && udfBoot.isDir) {
              const bootFe = await readFe(udfBoot.lba);
              if (bootFe.ok && bootFe.isDir) {
                udfBcd = findUdfEntry(await dirContent(bootFe), "BCD");
              }
            }
            if (udfSources.found && udfSources.isDir) {
              const sourcesFe = await readFe(udfSources.lba);
              if (sourcesFe.ok && sourcesFe.isDir) {
                const sourcesContent = await dirContent(sourcesFe);
                udfInstall = findUdfEntry(sourcesContent, "INSTALL.WIM");
                udfBootWim = findUdfEntry(sourcesContent, "BOOT.WIM");
              }
            }

            if (udfBootmgr.found && udfBcd.found && udfInstall.found && udfBootWim.found) {
              fileLayer = "UDF";
              // File sizes come from the UDF File Entries.
              const [bm, bcdFe, iw, bw] = await Promise.all([
                readFe(udfBootmgr.lba),
                readFe(udfBcd.lba),
                readFe(udfInstall.lba),
                readFe(udfBootWim.lba),
              ]);
              bootmgr = {
                found: bm.ok,
                lba: udfBootmgr.lba,
                len: bm.ok ? bm.infoLen : 0,
                isDir: false,
              };
              bcd = { found: bcdFe.ok, lba: udfBcd.lba, len: bcdFe.ok ? bcdFe.infoLen : 0, isDir: false };
              installWim = {
                found: iw.ok,
                lba: udfInstall.lba,
                len: iw.ok ? iw.infoLen : 0,
                isDir: false,
              };
              bootWim = {
                found: bw.ok,
                lba: udfBootWim.lba,
                len: bw.ok ? bw.infoLen : 0,
                isDir: false,
              };
            }
          }
        }
      }
    }
  }

  addCheck("bootmgr", "BOOTMGR (Windows boot manager)", bootmgr.found, bootmgr.found
    ? `present, ${bootmgr.len.toLocaleString()} bytes`
    : "missing");
  addCheck("boot-bcd", "BOOT/BCD (boot configuration)", bcd.found, bcd.found
    ? `present, ${bcd.len.toLocaleString()} bytes`
    : "missing");
  addCheck("install-wim", "SOURCES/INSTALL.WIM (installer payload)", installWim.found, installWim.found
    ? `present, ${(installWim.len / (1024 * 1024 * 1024)).toFixed(2)} GiB`
    : "missing");
  addCheck("boot-wim", "SOURCES/BOOT.WIM (boot environment)", bootWim.found, bootWim.found
    ? `present, ${(bootWim.len / (1024 * 1024)).toFixed(0)} MiB`
    : "missing");
  addCheck(
    "file-layer",
    "Windows installer files",
    fileLayer !== null,
    fileLayer === "UDF"
      ? "found in the UDF file system — the ISO 9660 bridge tree is empty, which is normal for Windows 7 retail media"
      : fileLayer === "ISO 9660"
        ? "found in the ISO 9660 file system"
        : "not found in either the ISO 9660 or the UDF file system",
  );
  report.fileLayer = fileLayer;

  // Windows 7 installation media = bootable image + the full installer
  // layout in either file system. A truncated file (smaller than its
  // declared volume) never qualifies, even when every directory entry
  // looks right.
  report.isWindows7Media =
    pvd.found &&
    bootmgr.found &&
    bcd.found &&
    installWim.found &&
    bootWim.found &&
    fileLayer !== null &&
    report.bootable === true &&
    report.volumeSizeBytes !== null &&
    file.size >= report.volumeSizeBytes;

  if (report.isWindows7Media) {
    report.error = null;
  }

  return report;
}
