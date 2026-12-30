//! Boot the genuine Aero machine through the Cloudex integration seam.
//!
//! The boot sector fixture is Aero's own (a real 16-bit boot sector that
//! programs VGA mode 13h, fills VRAM, and writes a marker over COM1). It is
//! read from the pinned submodule, so this test only compiles once the
//! submodule is initialized (`bash scripts/setup.sh`).

use cloudex_emulator::{run_boot_sector_smoke, win7_machine, CloudexMachineSettings};

const AERO_BOOTSECTOR: &[u8] = include_bytes!(
    "../../../infrastructure/windows7/aero/tests/fixtures/bootsector.bin"
);

#[test]
fn boots_real_boot_sector_through_canonical_machine() {
    let settings = CloudexMachineSettings::default();
    let result = run_boot_sector_smoke(&settings, AERO_BOOTSECTOR)
        .expect("the pinned Aero machine must boot its own boot-sector fixture");

    let serial = String::from_utf8_lossy(&result.serial_output);
    assert!(
        serial.contains("AERO_BOOTSECTOR_OK"),
        "serial output did not contain the expected marker: {serial:?}"
    );
    assert!(result.halted);

    // Mode 13h: 320x200, and the fixture fills VRAM with two palette colours.
    assert_eq!(result.display_width, 320);
    assert_eq!(result.display_height, 200);
    assert!(
        result.non_black_pixels > 0,
        "VGA framebuffer rendered no non-black pixels"
    );
}

#[test]
fn win7_storage_topology_machine_constructs() {
    // The exact machine topology Windows 7 expects (AHCI + IDE at canonical
    // BDFs) must construct and reset. 512 MiB keeps the test light.
    let mut machine = win7_machine(512).expect("Win7 storage topology machine must construct");
    machine.reset();
    // Run one small slice: without a boot disk the BIOS takes its
    // no-bootable-device path, which must not fault.
    let _ = machine.run_slice(1_000);
}
