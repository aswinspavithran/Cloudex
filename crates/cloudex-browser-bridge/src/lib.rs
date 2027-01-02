//! # cloudex-browser-bridge
//!
//! The Rust→WASM bridge used by the Cloudex-OS Windows 7 launcher in the
//! browser. It validates **user-supplied installation media** before the
//! emulator touches it:
//!
//! * ISO 9660 primary volume descriptor parsing (label, size, block size),
//! * El Torito boot-catalog parsing (is the media bootable, what kind of
//!   boot image it carries),
//! * directory-entry lookup so the launcher can verify that a Windows 7 ISO
//!   actually contains `BOOTMGR`, `SOURCES/INSTALL.WIM` and `SOURCES/BOOT.WIM`,
//! * disk-image probing (MBR/GPT layout + partition table) for the virtual
//!   disk manager.
//!
//! The launcher drives this in stages because browsers only expose file
//! content asynchronously: it reads the first 32 KiB of the ISO, calls
//! [`parse_pvd`], reads the directory extents it points at, and calls
//! [`find_dir_entry`] on each. All parsing is pure and synchronous, which is
//! exactly what a WASM module in a web page wants.
//!
//! A TypeScript fallback implementation of the same checks lives in
//! `apps/web/src/windows7/iso/iso.ts`; the browser prefers this crate and
//! falls back when the WASM bundle has not been built.

use wasm_bindgen::prelude::*;

// ---------------------------------------------------------------------------
// ISO 9660 primary volume descriptor
// ---------------------------------------------------------------------------

const ISO_BLOCK: usize = 2048;
const PVD_TYPE: u8 = 1;
const TERMINATOR_TYPE: u8 = 255;

fn is_iso_descriptor(buf: &[u8]) -> bool {
    buf.len() >= 7 && &buf[1..6] == b"CD001"
}

/// Result of scanning the first sectors of a file for ISO 9660 descriptors.
#[wasm_bindgen]
pub struct IsoPvdInfo {
    found: bool,
    error: String,
    volume_label: String,
    /// Total volume size in logical blocks.
    volume_blocks: u32,
    /// Logical block size (2048 for standard ISOs; reported, not assumed).
    block_size: u32,
    /// LBA of the root directory extent.
    root_dir_lba: u32,
    /// Length in bytes of the root directory extent.
    root_dir_len: u64,
    has_el_torito: bool,
    el_torito_catalog_lba: u32,
}

#[wasm_bindgen]
impl IsoPvdInfo {
    #[wasm_bindgen(getter)]
    pub fn found(&self) -> bool {
        self.found
    }
    #[wasm_bindgen(getter)]
    pub fn error(&self) -> String {
        self.error.clone()
    }
    #[wasm_bindgen(getter)]
    pub fn volume_label(&self) -> String {
        self.volume_label.clone()
    }
    #[wasm_bindgen(getter)]
    pub fn volume_blocks(&self) -> u32 {
        self.volume_blocks
    }
    #[wasm_bindgen(getter)]
    pub fn block_size(&self) -> u32 {
        self.block_size
    }
    #[wasm_bindgen(getter)]
    pub fn root_dir_lba(&self) -> u32 {
        self.root_dir_lba
    }
    #[wasm_bindgen(getter)]
    pub fn root_dir_len(&self) -> u64 {
        self.root_dir_len
    }
    #[wasm_bindgen(getter)]
    pub fn has_el_torito(&self) -> bool {
        self.has_el_torito
    }
    #[wasm_bindgen(getter)]
    pub fn el_torito_catalog_lba(&self) -> u32 {
        self.el_torito_catalog_lba
    }
}

/// Scan the first ~32 KiB of a file for the ISO 9660 primary volume
/// descriptor (sector 16) and the El Torito boot record (usually sector 17).
///
/// The primary volume descriptor layout follows ECMA-119 §8.4 (the offsets
/// below are the standard ones used by every mastering tool — oscdimg,
/// genisoimage, pycdlib, xorriso — and are covered by the tests):
///
/// ```text
///   0   descriptor type (1 = PVD), 1..6 "CD001", 6 version
///   8   system identifier (32),  40 volume identifier (32)
///   80  volume space size (LE u32 @80 + BE u32 @84)
///   120 volume set size (LE u16 @120 + BE u16 @122)
///   124 volume sequence number (LE u16 @124 + BE u16 @126)
///   128 logical block size (LE u16 @128 + BE u16 @130)
///   132 path table size (LE u32 @132 + BE u32 @136)
///   140 type-L path table LBA (LE), 144 optional, 148 type-M (BE), 152
///   156 root directory record (34 bytes, a standard directory record)
/// ```
///
/// Both-endian fields are cross-checked; a mismatch is malformed media, not
/// a value to guess. Returns an `IsoPvdInfo`; check `.found` before using any
/// other field.
#[wasm_bindgen]
pub fn parse_pvd(first_bytes: &[u8]) -> IsoPvdInfo {
    let mut info = IsoPvdInfo {
        found: false,
        error: String::new(),
        volume_label: String::new(),
        volume_blocks: 0,
        block_size: 0,
        root_dir_lba: 0,
        root_dir_len: 0,
        has_el_torito: false,
        el_torito_catalog_lba: 0,
    };

    const PVD_SECTOR: usize = 16;

    if first_bytes.len() < (PVD_SECTOR + 1) * ISO_BLOCK {
        info.error = format!(
            "file too small for an ISO descriptor region (need at least {} bytes)",
            (PVD_SECTOR + 1) * ISO_BLOCK
        );
        return info;
    }

    for sector in PVD_SECTOR..(first_bytes.len() / ISO_BLOCK) {
        let off = sector * ISO_BLOCK;
        let desc = &first_bytes[off..off + ISO_BLOCK];
        if !is_iso_descriptor(desc) {
            break; // Not a descriptor region: stop scanning.
        }
        match desc[0] {
            PVD_TYPE if !info.found => {
                let label_raw = &desc[40..72];
                info.volume_label = a_string(label_raw);

                // Volume space size: both-endian u32 @80.
                let le = u32::from_le_bytes(desc[80..84].try_into().unwrap());
                let be = u32::from_be_bytes(desc[84..88].try_into().unwrap());
                if le == 0 {
                    info.error = "primary volume descriptor declares zero blocks".into();
                    return info;
                }
                if le != be {
                    info.error = format!(
                        "volume space size endianness mismatch (LE {le} vs BE {be})"
                    );
                    return info;
                }
                info.volume_blocks = le;

                // Logical block size: both-endian u16 @128.
                let bs_le = u16::from_le_bytes(desc[128..130].try_into().unwrap());
                let bs_be = u16::from_be_bytes(desc[130..132].try_into().unwrap());
                if bs_le == 0 || !bs_le.is_power_of_two() || bs_le != bs_be {
                    info.error = format!(
                        "logical block size is malformed (LE {bs_le} vs BE {bs_be})"
                    );
                    return info;
                }
                info.block_size = bs_le as u32;

                // Root directory record: at least the mandatory 34 bytes at
                // offset 156 (a record length is a u8, so it always fits in
                // the descriptor sector from there).
                let root = &desc[156..190];
                let record_len = root[0] as usize;
                if record_len < 34 {
                    info.error = "root directory record is malformed".into();
                    return info;
                }
                // The root record must describe a directory.
                if root[25] & 0x02 == 0 {
                    info.error = "root directory record is not a directory".into();
                    return info;
                }
                // Extent LBA: both-endian u32 at record bytes 2..10.
                let lba_le = u32::from_le_bytes(root[2..6].try_into().unwrap());
                let lba_be = u32::from_be_bytes(root[6..10].try_into().unwrap());
                if lba_le != lba_be {
                    info.error =
                        format!("root directory extent endianness mismatch (LE {lba_le} vs BE {lba_be})");
                    return info;
                }
                // Data length: both-endian u32 at record bytes 10..18 (a
                // directory record length field is a 32-bit both-endian
                // value, NOT a 64-bit field).
                let len_le = u32::from_le_bytes(root[10..14].try_into().unwrap());
                let len_be = u32::from_be_bytes(root[14..18].try_into().unwrap());
                if len_le != len_be {
                    info.error =
                        format!("root directory length endianness mismatch (LE {len_le} vs BE {len_be})");
                    return info;
                }
                if lba_le == 0 || len_le == 0 {
                    info.error = "root directory extent is empty".into();
                    return info;
                }
                // The root extent must lie inside the declared volume.
                let extent_blocks =
                    (len_le as u64 + info.block_size as u64 - 1) / info.block_size as u64;
                if lba_le as u64 + extent_blocks > info.volume_blocks as u64 {
                    info.error = format!(
                        "root directory extent ({lba_le}+{extent_blocks} blocks) lies outside the volume ({} blocks)",
                        info.volume_blocks
                    );
                    return info;
                }

                info.root_dir_lba = lba_le;
                info.root_dir_len = len_le as u64;
                info.found = true;
            }
            0 => {
                // Boot record. El Torito: bytes 7..39 carry the boot system
                // identifier; bytes 71..75 the catalog LBA.
                let sys_id = a_string(&desc[7..39]);
                if sys_id.starts_with("EL TORITO") && desc.len() >= 75 {
                    info.has_el_torito = true;
                    info.el_torito_catalog_lba = u32::from_le_bytes(desc[71..75].try_into().unwrap());
                }
            }
            TERMINATOR_TYPE => break,
            _ => {}
        }
    }

    if !info.found && info.error.is_empty() {
        info.error = "no ISO 9660 primary volume descriptor found".into();
    }
    info
}

/// ISO 9660 "a-characters": map to UTF-8 lossily and trim padding.
fn a_string(bytes: &[u8]) -> String {
    let s = String::from_utf8_lossy(bytes);
    s.trim_matches(|c| c == ' ' || c == '\0').to_string()
}

// ---------------------------------------------------------------------------
// Directory entries
// ---------------------------------------------------------------------------

/// Result of [`find_dir_entry`].
#[wasm_bindgen]
pub struct DirEntryLookup {
    found: bool,
    lba: u32,
    len: u64,
    is_dir: bool,
}

#[wasm_bindgen]
impl DirEntryLookup {
    #[wasm_bindgen(getter)]
    pub fn found(&self) -> bool {
        self.found
    }
    #[wasm_bindgen(getter)]
    pub fn lba(&self) -> u32 {
        self.lba
    }
    #[wasm_bindgen(getter)]
    pub fn len(&self) -> u64 {
        self.len
    }
    #[wasm_bindgen(getter)]
    pub fn is_dir(&self) -> bool {
        self.is_dir
    }
}

/// Look up `name` (case-insensitive, `;1` version suffix ignored) in the
/// bytes of an ISO 9660 directory extent.
///
/// `sector_size` is the volume's logical block size (from the PVD — 2048 for
/// all bootable CD/DVD media); directory records never cross a logical
/// sector boundary, so a zero length byte means "skip to the next sector".
///
/// Record layout (ECMA-119 §9.1): length @0, XA length @1, extent LBA
/// (both-endian u32) @2..10, data length (both-endian u32) @10..18, flags
/// @25, identifier length @32, identifier @33.. Records shorter than 34
/// bytes or crossing a sector boundary are malformed and stop the scan.
#[wasm_bindgen]
pub fn find_dir_entry(dir_bytes: &[u8], name: &str, sector_size: u32) -> DirEntryLookup {
    let mut out = DirEntryLookup {
        found: false,
        lba: 0,
        len: 0,
        is_dir: false,
    };
    let sector = if sector_size >= 512 { sector_size as usize } else { ISO_BLOCK };
    let wanted = name.to_ascii_uppercase();
    let mut pos = 0usize;
    while pos + 33 <= dir_bytes.len() {
        let record_len = dir_bytes[pos] as usize;
        if record_len == 0 {
            // Advance to the next sector boundary.
            let next = (pos / sector + 1) * sector;
            if next == pos {
                break; // Defensive: sector_size <= 0.
            }
            pos = next;
            continue;
        }
        if record_len < 34 {
            break; // Malformed: a directory record is at least 34 bytes.
        }
        if pos + record_len > dir_bytes.len() {
            break; // Truncated extent.
        }
        if pos / sector != (pos + record_len - 1) / sector {
            break; // Malformed: records never cross a sector boundary.
        }
        let rec = &dir_bytes[pos..pos + record_len];
        let name_len = rec[32] as usize;
        if name_len > 0 && 33 + name_len <= rec.len() {
            let raw_name = &rec[33..33 + name_len];
            // Strip the version suffix ";n" and the optional extension
            // separator dot before it — extension-less files are written
            // "BOOTMGR.;1" by mastering tools (ECMA-119 §7.5 allows the
            // trailing separator when the extension is empty).
            let base_len = raw_name
                .iter()
                .position(|&b| b == b';')
                .unwrap_or(raw_name.len());
            let mut base = &raw_name[..base_len];
            if base.last() == Some(&b'.') {
                base = &base[..base.len() - 1];
            }
            let entry_name = String::from_utf8_lossy(base).to_ascii_uppercase();
            // Skip the self (\0) and parent (\1) records.
            let is_dot_record = name_len == 1 && (raw_name[0] == 0 || raw_name[0] == 1);
            if !is_dot_record && entry_name == wanted {
                out.found = true;
                out.lba = u32::from_le_bytes(rec[2..6].try_into().unwrap());
                // Data length is a both-endian u32 pair (max 4 GiB − 1 per
                // extent; larger files use multi-extent records, which
                // Windows 7 media does not need for its < 4 GiB payloads).
                out.len = u32::from_le_bytes(rec[10..14].try_into().unwrap()) as u64;
                out.is_dir = rec[25] & 0x02 != 0;
                return out;
            }
        }
        pos += record_len;
    }
    out
}

// ---------------------------------------------------------------------------
// El Torito boot catalog
// ---------------------------------------------------------------------------

/// Result of [`parse_boot_catalog`].
#[wasm_bindgen]
pub struct BootCatalogInfo {
    ok: bool,
    error: String,
    bootable: bool,
    platform_id: u32,
    media_type: u32,
    load_segment: u32,
    sector_count: u32,
    load_lba: u32,
}

#[wasm_bindgen]
impl BootCatalogInfo {
    #[wasm_bindgen(getter)]
    pub fn ok(&self) -> bool {
        self.ok
    }
    #[wasm_bindgen(getter)]
    pub fn error(&self) -> String {
        self.error.clone()
    }
    #[wasm_bindgen(getter)]
    pub fn bootable(&self) -> bool {
        self.bootable
    }
    #[wasm_bindgen(getter)]
    pub fn platform_id(&self) -> u32 {
        self.platform_id
    }
    /// 0 = no emulation, 1/2/3 = floppy, 4 = hard disk, 5 = "hard disk (new)".
    #[wasm_bindgen(getter)]
    pub fn media_type(&self) -> u32 {
        self.media_type
    }
    #[wasm_bindgen(getter)]
    pub fn load_segment(&self) -> u32 {
        self.load_segment
    }
    #[wasm_bindgen(getter)]
    pub fn sector_count(&self) -> u32 {
        self.sector_count
    }
    #[wasm_bindgen(getter)]
    pub fn load_lba(&self) -> u32 {
        self.load_lba
    }
}

/// Parse the 2048-byte El Torito boot catalog.
#[wasm_bindgen]
pub fn parse_boot_catalog(bytes: &[u8]) -> BootCatalogInfo {
    let mut info = BootCatalogInfo {
        ok: false,
        error: String::new(),
        bootable: false,
        platform_id: 0,
        media_type: 0,
        load_segment: 0,
        sector_count: 0,
        load_lba: 0,
    };
    if bytes.len() < 64 {
        info.error = "boot catalog too short".into();
        return info;
    }
    // Validation entry.
    if bytes[0] != 0x01 {
        info.error = format!("unexpected validation entry header id {:#x}", bytes[0]);
        return info;
    }
    if bytes[30] != 0x55 || bytes[31] != 0xAA {
        info.error = "validation entry key bytes are not 55 AA".into();
        return info;
    }
    // Initial/default entry at offset 32.
    info.platform_id = bytes[1] as u32;
    info.bootable = bytes[32] == 0x88;
    info.media_type = bytes[33] as u32;
    info.load_segment = u16::from_le_bytes([bytes[34], bytes[35]]) as u32;
    info.sector_count = u16::from_le_bytes([bytes[38], bytes[39]]) as u32;
    info.load_lba = u32::from_le_bytes(bytes[40..44].try_into().unwrap());
    info.ok = true;
    info
}

// ---------------------------------------------------------------------------
// UDF (ECMA-167 / OSTA) — the file system Windows 7/8/10 media actually uses
// ---------------------------------------------------------------------------

// Windows installation media is mastered with a UDF file system; the ISO 9660
// descriptors are present (mandatory) but their directory tree may be empty.
// The launcher therefore falls back to this UDF layer for file lookups. The
// staged reading protocol (browser reads sectors, Rust parses them):
//
//   1. `parse_udf_anchor` on sector 256 (2048 bytes)  → main VDS extent
//   2. `parse_udf_volume_descriptors` on the VDS bytes → FSD location +
//      partition base + logical block size
//   3. `parse_udf_fsd` on the FSD sector              → root directory ICB
//   4. `parse_udf_file_entry` on the root FE sector   → directory extents
//   5. read the extents, `find_udf_entry` on them    → children ICBs
//   6. `parse_udf_file_entry` on a child FE           → size / is_dir
//
// All offsets below are the ECMA-167 field positions, cross-checked against
// pycdlib's UDF implementation and a hexdump of a pycdlib-generated image
// (see tests/fixtures/win7_udf_like.iso). Descriptor tag CRCs and locations
// are NOT validated: real-world writers disagree on the tag location field
// (pycdlib writes partition-relative locations, oscdimg absolute ones), so
// the parser walks structure only.

const UDF_BLOCK: usize = 2048;

fn udf_tag(bytes: &[u8]) -> u16 {
    if bytes.len() < 2 {
        return 0;
    }
    u16::from_le_bytes([bytes[0], bytes[1]])
}

/// Result of [`parse_udf_anchor`].
#[wasm_bindgen]
pub struct UdfAnchor {
    found: bool,
    error: String,
    /// Volume-relative sector of the main volume descriptor sequence.
    vds_lba: u32,
    /// Length of the main volume descriptor sequence, in bytes.
    vds_len: u32,
}

#[wasm_bindgen]
impl UdfAnchor {
    #[wasm_bindgen(getter)]
    pub fn found(&self) -> bool {
        self.found
    }
    #[wasm_bindgen(getter)]
    pub fn error(&self) -> String {
        self.error.clone()
    }
    #[wasm_bindgen(getter)]
    pub fn vds_lba(&self) -> u32 {
        self.vds_lba
    }
    #[wasm_bindgen(getter)]
    pub fn vds_len(&self) -> u32 {
        self.vds_len
    }
}

/// Parse the Anchor Volume Descriptor Pointer (tag 2) — the sector at
/// volume LBA 256 of every UDF image.
#[wasm_bindgen]
pub fn parse_udf_anchor(sector: &[u8]) -> UdfAnchor {
    let mut out = UdfAnchor {
        found: false,
        error: String::new(),
        vds_lba: 0,
        vds_len: 0,
    };
    if sector.len() < UDF_BLOCK {
        out.error = "anchor sector too short".into();
        return out;
    }
    if udf_tag(sector) != 2 {
        out.error = format!("no UDF anchor descriptor (tag {})", udf_tag(sector));
        return out;
    }
    // Main volume descriptor sequence extent: length @16, location @20.
    let len = u32::from_le_bytes(sector[16..20].try_into().unwrap());
    let lba = u32::from_le_bytes(sector[20..24].try_into().unwrap());
    if len == 0 || lba == 0 || len > 1 << 20 {
        out.error = format!("UDF anchor points at a nonsensical descriptor sequence ({len} bytes at {lba})");
        return out;
    }
    out.vds_len = len;
    out.vds_lba = lba;
    out.found = true;
    out
}

/// Result of [`parse_udf_volume_descriptors`].
#[wasm_bindgen]
pub struct UdfVolume {
    ok: bool,
    error: String,
    /// Logical block size of the volume (2048 for all optical media).
    logical_block_size: u32,
    /// Partition-relative LBN of the File Set Descriptor.
    fsd_lba: u32,
    /// Partition reference number of the File Set Descriptor.
    fsd_partition: u16,
    /// Absolute volume sector where the referenced partition starts.
    partition_start: u32,
    /// Number of partition maps in the logical volume descriptor.
    partition_maps: u32,
}

#[wasm_bindgen]
impl UdfVolume {
    #[wasm_bindgen(getter)]
    pub fn ok(&self) -> bool {
        self.ok
    }
    #[wasm_bindgen(getter)]
    pub fn error(&self) -> String {
        self.error.clone()
    }
    #[wasm_bindgen(getter)]
    pub fn logical_block_size(&self) -> u32 {
        self.logical_block_size
    }
    #[wasm_bindgen(getter)]
    pub fn fsd_lba(&self) -> u32 {
        self.fsd_lba
    }
    #[wasm_bindgen(getter)]
    pub fn fsd_partition(&self) -> u16 {
        self.fsd_partition
    }
    #[wasm_bindgen(getter)]
    pub fn partition_start(&self) -> u32 {
        self.partition_start
    }
    #[wasm_bindgen(getter)]
    pub fn partition_maps(&self) -> u32 {
        self.partition_maps
    }
}

/// Parse the main volume descriptor sequence: the Logical Volume Descriptor
/// (tag 6 — logical block size @212, File Set Descriptor long_ad @248) and
/// the Partition Descriptors (tag 5 — partition number @22, start @188).
///
/// Only type-1 partition maps (the kind every Windows installation image
/// uses) are supported; metadata partitions (UDF ≥ 2.50 type-2 maps) are an
/// honest error.
#[wasm_bindgen]
pub fn parse_udf_volume_descriptors(vds_bytes: &[u8]) -> UdfVolume {
    let mut out = UdfVolume {
        ok: false,
        error: String::new(),
        logical_block_size: 0,
        fsd_lba: 0,
        fsd_partition: 0,
        partition_start: 0,
        partition_maps: 0,
    };
    if vds_bytes.is_empty() || vds_bytes.len() % UDF_BLOCK != 0 {
        out.error = "volume descriptor sequence is not whole sectors".into();
        return out;
    }

    let mut fsd: Option<(u32, u16)> = None;
    let mut lvd_seen = false;
    // Partition starts, keyed by partition number.
    let mut part_starts: Vec<(u16, u32)> = Vec::new();
    // Partition map list (in reference order): partition number per ref.
    let mut map_part_nums: Vec<u16> = Vec::new();
    let mut maps_seen = false;

    for sector in vds_bytes.chunks_exact(UDF_BLOCK) {
        match udf_tag(sector) {
            5 => {
                // Partition Descriptor: number @22, start location @188.
                let num = u16::from_le_bytes(sector[22..24].try_into().unwrap());
                let start = u32::from_le_bytes(sector[188..192].try_into().unwrap());
                if !part_starts.iter().any(|(n, _)| *n == num) {
                    part_starts.push((num, start));
                }
            }
            6 => {
                // Logical Volume Descriptor.
                let bs = u32::from_le_bytes(sector[212..216].try_into().unwrap());
                if bs != UDF_BLOCK as u32 {
                    out.error = format!("UDF logical block size is {bs}, only 2048-byte media are supported");
                    return out;
                }
                out.logical_block_size = bs;
                // Logical Volume Contents Use: long_ad @248 → the File Set
                // Descriptor's extent length, LBN @252 and partition ref @256.
                let lbn = u32::from_le_bytes(sector[252..256].try_into().unwrap());
                let part = u16::from_le_bytes(sector[256..258].try_into().unwrap());
                fsd = Some((lbn, part));
                lvd_seen = true;
                // Partition maps start at offset 440; map_table_length @264,
                // number of maps @268.
                let map_table_len = u32::from_le_bytes(sector[264..268].try_into().unwrap()) as usize;
                let num_maps = u32::from_le_bytes(sector[268..272].try_into().unwrap());
                if !maps_seen {
                    let mut offset = 440usize;
                    for _ in 0..num_maps {
                        if offset + 2 > UDF_BLOCK {
                            break;
                        }
                        let map_type = sector[offset];
                        let map_len = sector[offset + 1] as usize;
                        if map_type != 1 {
                            out.error = format!(
                                "unsupported partition map type {map_type} (only type-1 partitions are supported)"
                            );
                            return out;
                        }
                        if map_len < 6 || offset + map_len > UDF_BLOCK {
                            out.error = "partition map is malformed".into();
                            return out;
                        }
                        // Type 1 map: volume sequence number u16 @+2, partition number u16 @+4.
                        let part_num =
                            u16::from_le_bytes(sector[offset + 4..offset + 6].try_into().unwrap());
                        map_part_nums.push(part_num);
                        offset += map_len;
                    }
                    out.partition_maps = num_maps;
                    maps_seen = true;
                    let _ = map_table_len;
                }
            }
            8 => break, // Terminating descriptor: end of the sequence.
            _ => {}
        }
    }

    if !lvd_seen || fsd.is_none() {
        out.error = "no UDF logical volume descriptor found".into();
        return out;
    }
    let (fsd_lba, fsd_part) = fsd.unwrap();
    let part_num = match map_part_nums.get(fsd_part as usize) {
        Some(n) => *n,
        None => {
            out.error = format!("partition reference {fsd_part} has no partition map");
            return out;
        }
    };
    let start = match part_starts.iter().find(|(n, _)| *n == part_num) {
        Some((_, s)) => *s,
        None => {
            out.error = format!("partition {part_num} has no partition descriptor");
            return out;
        }
    };
    out.fsd_lba = fsd_lba;
    out.fsd_partition = fsd_part;
    out.partition_start = start;
    out.ok = true;
    out
}

/// Result of [`parse_udf_fsd`].
#[wasm_bindgen]
pub struct UdfFsd {
    ok: bool,
    error: String,
    /// Partition-relative LBN of the root directory's File Entry.
    root_lba: u32,
    root_partition: u16,
}

#[wasm_bindgen]
impl UdfFsd {
    #[wasm_bindgen(getter)]
    pub fn ok(&self) -> bool {
        self.ok
    }
    #[wasm_bindgen(getter)]
    pub fn error(&self) -> String {
        self.error.clone()
    }
    #[wasm_bindgen(getter)]
    pub fn root_lba(&self) -> u32 {
        self.root_lba
    }
    #[wasm_bindgen(getter)]
    pub fn root_partition(&self) -> u16 {
        self.root_partition
    }
}

/// Parse the File Set Descriptor (tag 256): the root directory ICB is a
/// long_ad at offset 400 (LBN @404, partition reference @408).
#[wasm_bindgen]
pub fn parse_udf_fsd(bytes: &[u8]) -> UdfFsd {
    let mut out = UdfFsd {
        ok: false,
        error: String::new(),
        root_lba: 0,
        root_partition: 0,
    };
    if bytes.len() < UDF_BLOCK {
        out.error = "file set descriptor too short".into();
        return out;
    }
    if udf_tag(bytes) != 256 {
        out.error = format!("expected a file set descriptor (tag 256), found tag {}", udf_tag(bytes));
        return out;
    }
    out.root_lba = u32::from_le_bytes(bytes[404..408].try_into().unwrap());
    out.root_partition = u16::from_le_bytes(bytes[408..410].try_into().unwrap());
    if out.root_lba == 0 {
        out.error = "file set descriptor has an empty root directory".into();
        return out;
    }
    out.ok = true;
    out
}

/// A parsed UDF File Entry (tag 261). The allocation descriptors give the
/// file's extents as partition-relative LBNs — or, when the AD type is
/// "embedded", the content itself (small directories are stored inline).
#[wasm_bindgen]
pub struct UdfFileEntry {
    ok: bool,
    error: String,
    is_dir: bool,
    /// File size in bytes (Information Length).
    info_len: u64,
    /// Allocation descriptor type from the ICB tag flags (0 = short_ad,
    /// 1 = long_ad, 3 = embedded).
    ad_type: u32,
    extents: Vec<(u32, u32)>,
    embedded: Vec<u8>,
}

#[wasm_bindgen]
impl UdfFileEntry {
    #[wasm_bindgen(getter)]
    pub fn ok(&self) -> bool {
        self.ok
    }
    #[wasm_bindgen(getter)]
    pub fn error(&self) -> String {
        self.error.clone()
    }
    #[wasm_bindgen(getter)]
    pub fn is_dir(&self) -> bool {
        self.is_dir
    }
    #[wasm_bindgen(getter)]
    pub fn info_len(&self) -> u64 {
        self.info_len
    }
    #[wasm_bindgen(getter)]
    pub fn ad_type(&self) -> u32 {
        self.ad_type
    }
    #[wasm_bindgen(getter)]
    pub fn extent_count(&self) -> u32 {
        self.extents.len() as u32
    }
    /// Length in bytes of extent `i`.
    pub fn extent_len(&self, i: u32) -> u32 {
        self.extents.get(i as usize).map(|(l, _)| *l).unwrap_or(0)
    }
    /// Partition-relative LBN of extent `i`.
    pub fn extent_lba(&self, i: u32) -> u32 {
        self.extents.get(i as usize).map(|(_, p)| *p).unwrap_or(0)
    }
    #[wasm_bindgen(getter)]
    pub fn embedded_len(&self) -> u32 {
        self.embedded.len() as u32
    }
    pub fn embedded_bytes(&self) -> Vec<u8> {
        self.embedded.clone()
    }
}

/// Parse a File Entry (tag 261) — the kind of file structure record every
/// UDF 1.02 (Windows media) volume uses. Extended File Entries (tag 266,
/// UDF ≥ 2.00) are an honest error.
#[wasm_bindgen]
pub fn parse_udf_file_entry(bytes: &[u8]) -> UdfFileEntry {
    let mut out = UdfFileEntry {
        ok: false,
        error: String::new(),
        is_dir: false,
        info_len: 0,
        ad_type: 0,
        extents: Vec::new(),
        embedded: Vec::new(),
    };
    if bytes.len() < UDF_BLOCK {
        out.error = "file entry too short".into();
        return out;
    }
    let tag = udf_tag(bytes);
    if tag == 266 {
        out.error = "extended file entries (UDF ≥ 2.00) are not supported".into();
        return out;
    }
    if tag != 261 {
        out.error = format!("expected a file entry (tag 261), found tag {tag}");
        return out;
    }
    // ICB tag @16: file type @16+11 (4 = directory, 5 = regular file),
    // flags @16+18 (low 3 bits = allocation descriptor type).
    let file_type = bytes[16 + 11];
    let flags = u16::from_le_bytes(bytes[16 + 18..16 + 20].try_into().unwrap());
    out.ad_type = (flags & 7) as u32;
    out.is_dir = file_type == 4;
    out.info_len = u64::from_le_bytes(bytes[56..64].try_into().unwrap());
    let len_extended = u32::from_le_bytes(bytes[168..172].try_into().unwrap()) as usize;
    let len_alloc = u32::from_le_bytes(bytes[172..176].try_into().unwrap()) as usize;
    if len_extended > UDF_BLOCK || 176 + len_extended + len_alloc > UDF_BLOCK {
        out.error = "file entry allocation descriptors are malformed".into();
        return out;
    }

    match out.ad_type {
        0 | 1 => {
            let step = if out.ad_type == 0 { 8 } else { 16 };
            let start = 176 + len_extended;
            let mut pos = start;
            while pos + step <= start + len_alloc {
                let raw = u32::from_le_bytes(bytes[pos..pos + 4].try_into().unwrap());
                let lbn = u32::from_le_bytes(bytes[pos + 4..pos + 8].try_into().unwrap());
                let kind = raw >> 30;
                let length = raw & 0x3FFF_FFFF;
                // Allocation extent (kind 1) chains to more descriptors;
                // read-only media never needs that — treat it as malformed.
                if kind == 1 {
                    out.error = "allocation extent chains are not supported".into();
                    return out;
                }
                if kind == 0 && length > 0 {
                    out.extents.push((length, lbn));
                }
                pos += step;
            }
        }
        3 => {
            // Embedded: the allocation descriptor bytes ARE the content.
            let start = 176 + len_extended;
            out.embedded = bytes[start..start + len_alloc].to_vec();
        }
        other => {
            out.error = format!("unsupported allocation descriptor type {other}");
            return out;
        }
    }
    out.ok = true;
    out
}

/// Result of [`find_udf_entry`].
#[wasm_bindgen]
pub struct UdfDirEntry {
    found: bool,
    /// Partition-relative LBN of the entry's file entry.
    lba: u32,
    partition: u16,
    is_dir: bool,
}

#[wasm_bindgen]
impl UdfDirEntry {
    #[wasm_bindgen(getter)]
    pub fn found(&self) -> bool {
        self.found
    }
    #[wasm_bindgen(getter)]
    pub fn lba(&self) -> u32 {
        self.lba
    }
    #[wasm_bindgen(getter)]
    pub fn partition(&self) -> u16 {
        self.partition
    }
    #[wasm_bindgen(getter)]
    pub fn is_dir(&self) -> bool {
        self.is_dir
    }
}

/// Look up `name` (case-insensitive) in a UDF directory extent — a sequence
/// of File Identifier Descriptors (tag 257) padded to 4-byte boundaries.
///
/// FID layout: tag @0, file version number @16, file characteristics @18
/// (bit 1 = directory, bit 3 = the parent entry), file identifier length
/// @19, ICB long_ad @20 (LBN @24, partition @28), implementation-use length
/// @36, then the identifier: a 1-byte compression ID (8 = one byte per
/// character, 16 = UTF-16BE) followed by the name.
#[wasm_bindgen]
pub fn find_udf_entry(dir_bytes: &[u8], name: &str) -> UdfDirEntry {
    let mut out = UdfDirEntry {
        found: false,
        lba: 0,
        partition: 0,
        is_dir: false,
    };
    let wanted = name.to_uppercase();
    let mut pos = 0usize;
    while pos + 38 <= dir_bytes.len() {
        if udf_tag(&dir_bytes[pos..]) != 257 {
            break; // Zero padding or garbage: end of the directory.
        }
        let version = u16::from_le_bytes(dir_bytes[pos + 16..pos + 18].try_into().unwrap());
        if version != 1 {
            break; // Malformed descriptor.
        }
        let characteristics = dir_bytes[pos + 18];
        let name_len = dir_bytes[pos + 19] as usize;
        let icb_lbn = u32::from_le_bytes(dir_bytes[pos + 24..pos + 28].try_into().unwrap());
        let icb_part = u16::from_le_bytes(dir_bytes[pos + 28..pos + 30].try_into().unwrap());
        let impl_len = u16::from_le_bytes(dir_bytes[pos + 36..pos + 38].try_into().unwrap()) as usize;
        let name_start = pos + 38 + impl_len;
        let name_end = name_start + name_len;
        if name_end > dir_bytes.len() {
            break; // Truncated descriptor.
        }
        let is_parent = characteristics & 0x08 != 0;
        if name_len > 0 && !is_parent {
            let raw = &dir_bytes[name_start..name_end];
            let decoded = if raw[0] == 16 {
                // UTF-16BE after the compression ID byte.
                let units: Vec<u16> = raw[1..]
                    .chunks_exact(2)
                    .map(|c| u16::from_be_bytes([c[0], c[1]]))
                    .collect();
                String::from_utf16_lossy(&units)
            } else {
                // OSTA "8": one byte per character (latin-1 compatible).
                String::from_utf8_lossy(&raw[1..]).to_string()
            };
            if decoded.to_uppercase() == wanted {
                out.found = true;
                out.lba = icb_lbn;
                out.partition = icb_part;
                out.is_dir = characteristics & 0x02 != 0;
                return out;
            }
        }
        pos = name_end;
        pos = (pos + 3) & !3; // FIDs are padded to 4-byte boundaries.
    }
    out
}

// ---------------------------------------------------------------------------
// Disk image probing (MBR / GPT)
// ---------------------------------------------------------------------------

/// Result of [`probe_disk`].
#[wasm_bindgen]
pub struct DiskProbe {
    layout: String,
    partition_count: u32,
    /// Index of the bootable partition, or -1.
    bootable_partition_index: i32,
}

#[wasm_bindgen]
impl DiskProbe {
    #[wasm_bindgen(getter)]
    pub fn layout(&self) -> String {
        self.layout.clone()
    }
    #[wasm_bindgen(getter)]
    pub fn partition_count(&self) -> u32 {
        self.partition_count
    }
    #[wasm_bindgen(getter)]
    pub fn bootable_partition_index(&self) -> i32 {
        self.bootable_partition_index
    }
}

/// Classify a disk image (MBR / GPT / empty / unknown) from its first
/// kilobyte and summarize its partition table.
#[wasm_bindgen]
pub fn probe_disk(first_1k: &[u8]) -> DiskProbe {
    let mut out = DiskProbe {
        layout: "unknown".into(),
        partition_count: 0,
        bootable_partition_index: -1,
    };
    if first_1k.len() < 512 {
        return out;
    }
    let gpt = first_1k.len() >= 520 && &first_1k[512..520] == b"EFI PART";
    let mbr_sig = first_1k[510] == 0x55 && first_1k[511] == 0xAA;
    if gpt {
        out.layout = "gpt".into();
        return out;
    }
    if !mbr_sig {
        out.layout = if first_1k[..512].iter().all(|&b| b == 0) {
            "empty".into()
        } else {
            "unknown".into()
        };
        return out;
    }
    out.layout = "mbr".into();
    for i in 0..4u32 {
        let e = &first_1k[446 + i as usize * 16..446 + i as usize * 16 + 16];
        if e[4] == 0 {
            continue;
        }
        out.partition_count += 1;
        if e[0] == 0x80 && out.bootable_partition_index < 0 {
            out.bootable_partition_index = i as i32;
        }
    }
    out
}

/// Bridge version marker, exposed so the launcher can log which validator
/// implementation answered.
#[wasm_bindgen]
pub fn bridge_version() -> String {
    concat!("cloudex-browser-bridge ", env!("CARGO_PKG_VERSION")).into()
}
