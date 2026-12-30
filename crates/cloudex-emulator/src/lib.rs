//! # cloudex-emulator
//!
//! The Rust integration seam between Cloudex-OS and the **Aero** Windows 7
//! emulator (`aero_machine::Machine` — the canonical full-system machine).
//!
//! The browser host runs Aero's WASM machine inside web workers; this crate is
//! the native, in-process entry point to the very same machine core. It exists
//! so that:
//!
//! 1. Cloudex-OS can verify, natively and in CI, that the pinned Aero
//!    submodule really boots code (see `tests/boot_smoke.rs`),
//! 2. launcher settings are translated into a typed, validated
//!    [`MachineConfig`](aero_machine::MachineConfig) in exactly one place, and
//! 3. future native tooling (image preparation, offline installation runs)
//!    has a place to grow without touching the browser host.
//!
//! Nothing in this crate re-implements emulation. It *drives* the genuine
//! Aero machine.

use std::fmt;

use aero_machine::{Machine, MachineConfig, RunExit};

/// Launcher-level machine settings, validated before reaching Aero.
///
/// Mirrors the subset of `MachineConfig` that the Cloudex-OS launcher exposes
/// in its UI. The mapping is deliberately explicit so that a change in Aero's
/// config surface breaks compilation here instead of silently changing guest
/// behaviour.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CloudexMachineSettings {
    /// Guest RAM in MiB. Aero's browser presets are 256..3072.
    pub ram_mib: u32,
    /// Legacy VGA/VBE device (boot display path).
    pub enable_vga: bool,
    /// AeroGPU WDDM device (the accelerated graphics path).
    pub enable_aerogpu: bool,
    /// COM1 16550 serial port (serial console output).
    pub enable_serial: bool,
    /// Full PC platform wiring (PIC/APIC/PIT/RTC/PCI/ACPI PM/HPET).
    pub enable_pc_platform: bool,
}

impl Default for CloudexMachineSettings {
    fn default() -> Self {
        CloudexMachineSettings {
            ram_mib: 512,
            enable_vga: true,
            enable_aerogpu: false,
            enable_serial: true,
            enable_pc_platform: false,
        }
    }
}

#[derive(Debug)]
pub enum SettingsError {
    RamOutOfRange { ram_mib: u32 },
}

impl fmt::Display for SettingsError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            SettingsError::RamOutOfRange { ram_mib } => write!(
                f,
                "guest RAM {ram_mib} MiB is outside the supported 16..=3072 MiB range"
            ),
        }
    }
}

impl std::error::Error for SettingsError {}

impl CloudexMachineSettings {
    pub fn validate(&self) -> Result<(), SettingsError> {
        if !(16..=3072).contains(&self.ram_mib) {
            return Err(SettingsError::RamOutOfRange {
                ram_mib: self.ram_mib,
            });
        }
        Ok(())
    }

    /// Translate launcher settings into Aero's canonical `MachineConfig`.
    ///
    /// The minimal-device profile matches Aero's own boot-fixture tests:
    /// CPU + RAM + firmware + VGA/VBE + serial, without the full PC platform,
    /// which keeps smoke boots fast and deterministic.
    pub fn to_machine_config(&self) -> Result<MachineConfig, SettingsError> {
        self.validate()?;
        Ok(MachineConfig {
            ram_size_bytes: self.ram_mib as u64 * 1024 * 1024,
            enable_pc_platform: self.enable_pc_platform,
            enable_vga: self.enable_vga,
            enable_aerogpu: self.enable_aerogpu,
            enable_serial: self.enable_serial,
            // Keep the smoke profile minimal and deterministic; these are the
            // same exclusions Aero's boot-fixture test uses.
            enable_i8042: false,
            enable_a20_gate: false,
            enable_reset_ctrl: false,
            ..MachineConfig::default()
        })
    }
}

/// Result of a boot-sector smoke run.
pub struct BootSmokeResult {
    pub serial_output: Vec<u8>,
    pub display_width: usize,
    pub display_height: usize,
    pub non_black_pixels: usize,
    /// True when the guest reached `HLT`.
    pub halted: bool,
    /// Number of 50k-instruction slices executed.
    pub slices: u32,
}

#[derive(Debug)]
pub enum BootSmokeError {
    Settings(SettingsError),
    Machine(String),
    NotHalted,
}

impl fmt::Display for BootSmokeError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            BootSmokeError::Settings(e) => write!(f, "invalid settings: {e}"),
            BootSmokeError::Machine(e) => write!(f, "machine error: {e}"),
            BootSmokeError::NotHalted => write!(f, "guest did not reach HLT in time"),
        }
    }
}

impl std::error::Error for BootSmokeError {}

impl From<SettingsError> for BootSmokeError {
    fn from(e: SettingsError) -> Self {
        BootSmokeError::Settings(e)
    }
}

/// Boot `boot_image` (a raw 512-byte MBR boot sector is enough) through a
/// fresh Aero machine and run it to HLT.
///
/// This is the genuine emulator core executing genuine guest code — the same
/// core the browser host runs. It is the "not a mock" guarantee for the
/// Cloudex-OS integration.
pub fn run_boot_sector_smoke(
    settings: &CloudexMachineSettings,
    boot_image: &[u8],
) -> Result<BootSmokeResult, BootSmokeError> {
    let cfg = settings.to_machine_config()?;
    let mut machine = Machine::new(cfg).map_err(|e| BootSmokeError::Machine(e.to_string()))?;
    machine
        .set_disk_image(boot_image.to_vec())
        .map_err(|e| BootSmokeError::Machine(e.to_string()))?;
    machine.reset();

    let mut halted = false;
    let mut slices = 0u32;
    for _ in 0..100 {
        slices += 1;
        match machine.run_slice(50_000) {
            RunExit::Halted { .. } => {
                halted = true;
                break;
            }
            RunExit::Completed { .. } => continue,
            other => return Err(BootSmokeError::Machine(format!("unexpected run exit: {other:?}"))),
        }
    }
    if !halted {
        return Err(BootSmokeError::NotHalted);
    }

    let serial_output = machine.take_serial_output();
    machine.display_present();
    let (w, h) = machine.display_resolution();
    let fb = machine.display_framebuffer();
    let non_black_pixels = fb.iter().filter(|p| (**p & 0x00FF_FFFF) as usize != 0).count();

    Ok(BootSmokeResult {
        serial_output,
        display_width: w as usize,
        display_height: h as usize,
        non_black_pixels,
        halted,
        slices,
    })
}

/// Construct the canonical **Windows 7 storage topology** machine
/// (AHCI ICH9 + PIIX3 IDE/ATAPI at the BDFs the Win7 inbox drivers expect),
/// with `ram_mib` of guest RAM. Used for native bring-up tooling and topology
/// verification; the browser host uses the same constructor.
pub fn win7_machine(ram_mib: u32) -> Result<Machine, BootSmokeError> {
    if !(16..=3072).contains(&ram_mib) {
        return Err(BootSmokeError::Settings(SettingsError::RamOutOfRange { ram_mib }));
    }
    Machine::new_with_win7_storage(ram_mib as u64 * 1024 * 1024)
        .map_err(|e| BootSmokeError::Machine(e.to_string()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn settings_map_to_machine_config() {
        let s = CloudexMachineSettings {
            ram_mib: 2048,
            ..Default::default()
        };
        let cfg = s.to_machine_config().unwrap();
        assert_eq!(cfg.ram_size_bytes, 2048 * 1024 * 1024);
        assert!(cfg.enable_vga);
        assert!(cfg.enable_serial);
        assert!(!cfg.enable_pc_platform);
    }

    #[test]
    fn rejects_out_of_range_ram() {
        let s = CloudexMachineSettings {
            ram_mib: 4096,
            ..Default::default()
        };
        assert!(s.validate().is_err());
        assert!(s.to_machine_config().is_err());
    }
}
