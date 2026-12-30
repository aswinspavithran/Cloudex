//! MBR / GPT inspection for virtual disk images.
//!
//! Used to summarise a user's disk image in the Cloudex-OS launcher (e.g. show
//! the guest's partitions before booting it).

/// A parsed MBR partition entry.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MbrPartition {
    /// Zero-based position of the entry in the table (0-3).
    pub index: u8,
    /// true when the entry is marked bootable (status 0x80).
    pub bootable: bool,
    /// MBR partition type byte (e.g. 0x07 = NTFS/exFAT, 0x0B = FAT32,
    /// 0xEE = GPT protective).
    pub partition_type: u8,
    pub start_lba: u64,
    pub sectors: u64,
}

impl MbrPartition {
    pub fn size_bytes(&self) -> u64 {
        self.sectors * 512
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DiskLayout {
    /// Classic MBR with a valid 0x55AA signature.
    Mbr,
    /// GPT (protective MBR or "EFI PART" at LBA 1).
    Gpt,
    /// All-zero first sector.
    Empty,
    /// Something else (raw filesystem image, compressed, random data...).
    Unknown,
}

/// Parse the MBR partition table out of a 512-byte first sector.
/// Returns `None` when the sector does not carry the 0x55AA signature.
pub fn parse_mbr(sector: &[u8]) -> Option<Vec<MbrPartition>> {
    if sector.len() < 512 {
        return None;
    }
    if sector[510] != 0x55 || sector[511] != 0xAA {
        return None;
    }
    let mut out = Vec::new();
    for i in 0..4u8 {
        let e = &sector[446 + i as usize * 16..446 + i as usize * 16 + 16];
        let partition_type = e[4];
        if partition_type == 0 {
            continue;
        }
        out.push(MbrPartition {
            index: i,
            bootable: e[0] == 0x80,
            partition_type,
            start_lba: u32::from_le_bytes([e[8], e[9], e[10], e[11]]) as u64,
            sectors: u32::from_le_bytes([e[12], e[13], e[14], e[15]]) as u64,
        });
    }
    Some(out)
}

/// Classify the layout of a disk image from its first kilobyte.
pub fn detect_layout(first_1k: &[u8]) -> DiskLayout {
    if first_1k.len() < 512 {
        return DiskLayout::Unknown;
    }
    let gpt = first_1k.len() >= 520 && &first_1k[512..520] == b"EFI PART";
    let mbr_sig = first_1k[510] == 0x55 && first_1k[511] == 0xAA;
    if gpt {
        return DiskLayout::Gpt;
    }
    if mbr_sig {
        return DiskLayout::Mbr;
    }
    if first_1k[..512].iter().all(|&b| b == 0) {
        return DiskLayout::Empty;
    }
    DiskLayout::Unknown
}

#[cfg(test)]
mod tests {
    use super::*;

    fn mbr_sector(entries: &[(u8, u32, u32)]) -> [u8; 512] {
        // entries: (type, start_lba, sectors)
        let mut s = [0u8; 512];
        s[510] = 0x55;
        s[511] = 0xAA;
        for (i, e) in entries.iter().enumerate() {
            let off = 446 + i * 16;
            s[off] = if i == 0 { 0x80 } else { 0x00 };
            s[off + 4] = e.0;
            s[off + 8..off + 12].copy_from_slice(&e.1.to_le_bytes());
            s[off + 12..off + 16].copy_from_slice(&e.2.to_le_bytes());
        }
        s
    }

    #[test]
    fn parses_typical_windows7_layout() {
        // One bootable NTFS partition starting at LBA 2048.
        let sector = mbr_sector(&[(0x07, 2048, 41_940_992)]);
        let parts = parse_mbr(&sector).unwrap();
        assert_eq!(parts.len(), 1);
        assert_eq!(parts[0].bootable, true);
        assert_eq!(parts[0].partition_type, 0x07);
        assert_eq!(parts[0].start_lba, 2048);
        assert_eq!(parts[0].sectors, 41_940_992);
        assert_eq!(parts[0].size_bytes(), 41_940_992 * 512);
    }

    #[test]
    fn rejects_non_mbr() {
        assert!(parse_mbr(&[0u8; 512]).is_none());
    }

    #[test]
    fn classifies_layouts() {
        let empty = [0u8; 1024];
        assert_eq!(detect_layout(&empty), DiskLayout::Empty);

        let mut mbr = [0u8; 1024];
        mbr[..512].copy_from_slice(&mbr_sector(&[(0x07, 2048, 100)]));
        assert_eq!(detect_layout(&mbr), DiskLayout::Mbr);

        let mut gpt = [0u8; 1024];
        gpt[..512].copy_from_slice(&mbr_sector(&[(0xEE, 1, 0xFFFF_FFFF)])); // protective MBR
        gpt[512..520].copy_from_slice(b"EFI PART");
        assert_eq!(detect_layout(&gpt), DiskLayout::Gpt);

        let mut other = [0u8; 1024];
        other[0] = 0x33;
        other[0x36] = b'F'; // FAT-ish boot sector lookalike
        assert_eq!(detect_layout(&other), DiskLayout::Unknown);
    }
}
