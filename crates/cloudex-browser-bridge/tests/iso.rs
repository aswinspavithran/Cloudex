//! Native tests for the ISO 9660 / El Torito parser, using a small fixture
//! ISO assembled in-memory with the exact on-disk structures a real Windows 7
//! installation ISO carries.

use cloudex_browser_bridge::{find_dir_entry, parse_boot_catalog, parse_pvd, probe_disk};

const ISO_BLOCK: usize = 2048;

fn dir_record(name: &str, lba: u32, len: u64, is_dir: bool) -> Vec<u8> {
    let mut name_bytes = name.as_bytes().to_vec();
    if !is_dir {
        name_bytes.extend_from_slice(b";1"); // mandatory version suffix for files
    }
    let mut rec = vec![0u8; 33];
    rec[1] = 0; // no extended attributes
    rec[2..6].copy_from_slice(&lba.to_le_bytes());
    rec[10..18].copy_from_slice(&len.to_le_bytes());
    rec[25] = if is_dir { 0x02 } else { 0x00 };
    rec[32] = name_bytes.len() as u8;
    rec.extend_from_slice(&name_bytes);
    // Record length must be even (pad byte after an odd identifier).
    if rec.len() % 2 == 1 {
        rec.push(0);
    }
    let record_len = rec.len() as u8;
    rec[0] = record_len;
    rec
}

fn pad_sector(mut sector: Vec<u8>) -> Vec<u8> {
    sector.resize(ISO_BLOCK, 0);
    sector
}

fn descriptor(kind: u8) -> Vec<u8> {
    let mut d = vec![0u8; ISO_BLOCK];
    d[0] = kind;
    d[1..6].copy_from_slice(b"CD001");
    d[6] = 1;
    d
}

fn build_fixture_iso() -> Vec<u8> {
    let label = b"CLOUDEX_TEST_MEDIA";
    let root_lba: u32 = 20;
    let sources_lba: u32 = 21;
    let bootmgr_lba: u32 = 30;
    let install_wim_lba: u32 = 31;
    let boot_wim_lba: u32 = 32;
    let catalog_lba: u32 = 19;

    // Root directory: self, parent, BOOTMGR, SOURCES.
    let mut root = dir_record("\0", root_lba, ISO_BLOCK as u64, true);
    root.extend(dir_record("\x01", root_lba, ISO_BLOCK as u64, true));
    root.extend(dir_record("BOOTMGR", bootmgr_lba, 406_720, false));
    root.extend(dir_record("SOURCES", sources_lba, ISO_BLOCK as u64, true));

    // SOURCES directory: self, parent, INSTALL.WIM, BOOT.WIM.
    let mut sources = dir_record("\0", sources_lba, ISO_BLOCK as u64, true);
    sources.extend(dir_record("\x01", sources_lba, ISO_BLOCK as u64, true));
    sources.extend(dir_record("INSTALL.WIM", install_wim_lba, 2_331_000_000, false));
    sources.extend(dir_record("BOOT.WIM", boot_wim_lba, 170_000_000, false));

    // Primary volume descriptor.
    let mut pvd = descriptor(1);
    let mut vol_id = [b' '; 32];
    vol_id[..label.len()].copy_from_slice(label);
    pvd[8..40].copy_from_slice(b"                                ");
    pvd[40..72].copy_from_slice(&vol_id);
    let volume_blocks: u32 = 2_100_000;
    pvd[80..84].copy_from_slice(&volume_blocks.to_le_bytes());
    pvd[84..88].copy_from_slice(&volume_blocks.to_be_bytes());
    pvd[120..124].copy_from_slice(&1u32.to_le_bytes());
    pvd[128..132].copy_from_slice(&1u32.to_le_bytes());
    let block_size: u16 = 2048;
    pvd[136..138].copy_from_slice(&block_size.to_le_bytes());
    pvd[138..140].copy_from_slice(&block_size.to_be_bytes());
    let root_rec = dir_record("\0", root_lba, ISO_BLOCK as u64, true);
    pvd[164..164 + root_rec.len()].copy_from_slice(&root_rec);

    // El Torito boot record (descriptor type 0).
    let mut br = descriptor(0);
    let mut sys_id = [b' '; 32];
    sys_id[.."EL TORITO SPECIFICATION".len()].copy_from_slice(b"EL TORITO SPECIFICATION");
    br[7..39].copy_from_slice(&sys_id);
    br[71..75].copy_from_slice(&catalog_lba.to_le_bytes());

    // Terminator.
    let term = descriptor(255);

    // Boot catalog: validation entry + initial entry (no-emulation, bootable).
    let mut cat = vec![0u8; 64];
    cat[0] = 0x01;
    cat[1] = 0x00; // platform: x86
    cat[4..28].copy_from_slice(b"CLOUDEX TEST CATALOG    ");
    cat[30] = 0x55;
    cat[31] = 0xAA;
    cat[32] = 0x88; // bootable
    cat[33] = 0x00; // media type: no emulation
    cat[34..36].copy_from_slice(&0u16.to_le_bytes()); // load segment
    cat[38..40].copy_from_slice(&8u16.to_le_bytes()); // sector count
    cat[40..44].copy_from_slice(&boot_wim_lba.to_le_bytes()); // load RBA

    // Assemble the ISO: 16 blank sectors, then descriptors at LBA 16+.
    let mut iso = vec![0u8; 16 * ISO_BLOCK];
    iso.extend(pvd); // LBA 16
    iso.extend(br); // LBA 17
    iso.extend(term); // LBA 18
    iso.extend(pad_sector(cat)); // LBA 19
    iso.extend(pad_sector(root)); // LBA 20
    iso.extend(pad_sector(sources)); // LBA 21
    iso
}

#[test]
fn parses_pvd_and_el_torito() {
    let iso = build_fixture_iso();
    let info = parse_pvd(&iso);
    assert!(info.found(), "PVD not found: {}", info.error());
    assert_eq!(info.volume_label(), "CLOUDEX_TEST_MEDIA");
    assert_eq!(info.volume_blocks(), 2_100_000);
    assert_eq!(info.block_size(), 2048);
    assert_eq!(info.root_dir_lba(), 20);
    assert_eq!(info.root_dir_len(), ISO_BLOCK as u64);
    assert!(info.has_el_torito());
    assert_eq!(info.el_torito_catalog_lba(), 19);
}

#[test]
fn finds_windows7_media_entries() {
    let iso = build_fixture_iso();
    let info = parse_pvd(&iso);
    assert!(info.found());

    let read_extent = |lba: u32| -> Vec<u8> {
        let start = lba as usize * ISO_BLOCK;
        iso[start..start + ISO_BLOCK].to_vec()
    };

    let root = read_extent(info.root_dir_lba());
    let bootmgr = find_dir_entry(&root, "bootmgr");
    assert!(bootmgr.found());
    assert!(!bootmgr.is_dir());
    assert_eq!(bootmgr.lba(), 30);
    assert_eq!(bootmgr.len(), 406_720);

    let sources = find_dir_entry(&root, "sources");
    assert!(sources.found());
    assert!(sources.is_dir());
    assert_eq!(sources.lba(), 21);

    let sources_dir = read_extent(sources.lba());
    let install_wim = find_dir_entry(&sources_dir, "install.wim");
    assert!(install_wim.found());
    assert!(!install_wim.is_dir());
    assert_eq!(install_wim.len(), 2_331_000_000);

    let boot_wim = find_dir_entry(&sources_dir, "boot.wim");
    assert!(boot_wim.found());
    assert_eq!(boot_wim.lba(), 32);

    // Case-insensitive lookup + missing entries.
    assert!(find_dir_entry(&root, "BootMgr").found());
    assert!(!find_dir_entry(&root, "setup.exe").found());
    assert!(!find_dir_entry(&root, "install.wim").found()); // not at root level
}

#[test]
fn parses_boot_catalog() {
    let iso = build_fixture_iso();
    let start = 19 * ISO_BLOCK;
    let cat = &iso[start..start + ISO_BLOCK];
    let info = parse_boot_catalog(cat);
    assert!(info.ok(), "catalog error: {}", info.error());
    assert!(info.bootable());
    assert_eq!(info.platform_id(), 0);
    assert_eq!(info.media_type(), 0);
    assert_eq!(info.load_segment(), 0);
    assert_eq!(info.sector_count(), 8);
    assert_eq!(info.load_lba(), 32);
}

#[test]
fn rejects_non_iso_input() {
    let junk = vec![0u8; 64 * 1024];
    let info = parse_pvd(&junk);
    assert!(!info.found());
    assert!(!info.error().is_empty());
}

#[test]
fn probes_disk_layouts() {
    let mut mbr = vec![0u8; 1024];
    mbr[510] = 0x55;
    mbr[511] = 0xAA;
    // One bootable NTFS partition.
    mbr[446] = 0x80;
    mbr[450] = 0x07;
    mbr[454..458].copy_from_slice(&2048u32.to_le_bytes());
    mbr[458..462].copy_from_slice(&41_940_992u32.to_le_bytes());
    let probe = probe_disk(&mbr);
    assert_eq!(probe.layout(), "mbr");
    assert_eq!(probe.partition_count(), 1);
    assert_eq!(probe.bootable_partition_index(), 0);

    let empty = probe_disk(&[0u8; 1024]);
    assert_eq!(empty.layout(), "empty");
    assert_eq!(empty.partition_count(), 0);

    let mut gpt = vec![0u8; 1024];
    gpt[510] = 0x55;
    gpt[511] = 0xAA;
    gpt[512..520].copy_from_slice(b"EFI PART");
    let probe = probe_disk(&gpt);
    assert_eq!(probe.layout(), "gpt");
}
