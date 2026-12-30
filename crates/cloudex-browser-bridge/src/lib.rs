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
/// Returns an `IsoPvdInfo`; check `.found` before using any other field.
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

    if first_bytes.len() < (PVD_SECTOR + 1) * ISO_BLOCK {
        info.error = format!(
            "file too small for an ISO descriptor region (need at least {} bytes)",
            (PVD_SECTOR + 1) * ISO_BLOCK
        );
        return info;
    }

    const PVD_SECTOR: usize = 16;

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
                info.volume_blocks = u32::from_le_bytes(desc[80..84].try_into().unwrap());
                info.block_size = u16::from_le_bytes(desc[136..138].try_into().unwrap()) as u32;
                if info.block_size == 0 {
                    info.block_size = ISO_BLOCK as u32;
                }
                let root = &desc[164..198];
                if root[0] < 34 {
                    info.error = "root directory record is malformed".into();
                    return info;
                }
                info.root_dir_lba = u32::from_le_bytes(root[2..6].try_into().unwrap());
                info.root_dir_len = u64::from_le_bytes(root[10..18].try_into().unwrap());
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
/// The extent is a sequence of directory records; a record never crosses a
/// 2048-byte boundary, so a zero length byte means "skip to the next sector".
#[wasm_bindgen]
pub fn find_dir_entry(dir_bytes: &[u8], name: &str) -> DirEntryLookup {
    let mut out = DirEntryLookup {
        found: false,
        lba: 0,
        len: 0,
        is_dir: false,
    };
    let wanted = name.to_ascii_uppercase();
    let mut pos = 0usize;
    while pos + 33 <= dir_bytes.len() {
        let record_len = dir_bytes[pos] as usize;
        if record_len == 0 {
            // Advance to the next sector boundary.
            pos = ((pos / ISO_BLOCK) + 1) * ISO_BLOCK;
            continue;
        }
        if pos + record_len > dir_bytes.len() {
            break; // Truncated extent.
        }
        let rec = &dir_bytes[pos..pos + record_len];
        let name_len = rec[32] as usize;
        if name_len > 0 && 33 + name_len <= rec.len() {
            let raw_name = &rec[33..33 + name_len];
            // Strip the version suffix ";n".
            let base_len = raw_name
                .iter()
                .position(|&b| b == b';')
                .unwrap_or(raw_name.len());
            let entry_name = String::from_utf8_lossy(&raw_name[..base_len]).to_ascii_uppercase();
            // Skip the self (\0) and parent (\1) records.
            let is_dot_record = name_len == 1 && (raw_name[0] == 0 || raw_name[0] == 1);
            if !is_dot_record && entry_name == wanted {
                out.found = true;
                out.lba = u32::from_le_bytes(rec[2..6].try_into().unwrap());
                out.len = u64::from_le_bytes(rec[10..18].try_into().unwrap());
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
