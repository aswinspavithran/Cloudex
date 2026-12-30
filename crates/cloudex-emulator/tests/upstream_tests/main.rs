// Upstream test harnesses carried locally to reproduce the pinned submodule
// known-failing device tests (see docs/WINDOWS7_BROWSER_BOOT_REPORT.md).
// Files are copies from the Aero submodule at the pinned commit, updated with
// the fixes carried in infrastructure/windows7/patches/.
#[cfg(test)]
mod machine_ide_identify_irq14;
#[cfg(test)]
mod machine_mmio_pci_and_imcr;
#[cfg(test)]
mod aero_snapshot_storage_controllers;
#[cfg(test)]
mod storage_controllers_st010;
#[cfg(test)]
mod helpers;
