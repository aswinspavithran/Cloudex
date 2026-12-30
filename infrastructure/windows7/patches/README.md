# Carried Aero patches

The Aero emulator (`infrastructure/windows7/aero`) is consumed as a **pinned
git submodule** — its repository is deliberately unlicensed by its author and
is never forked or vendored. Fixes we need that touch Aero source live here as
patch files and are applied to the submodule working tree by
`scripts/setup.sh` (and must be re-applied after any `git submodule update`).

`scripts/setup.sh` is idempotent: it applies every `*.patch` in this
directory unless it is already applied.

## 0001 — Fix the seven known-failing IDE/ATAPI interrupt tests

**Test-only.** No device-model or library code is touched, so emulator
builds are unaffected; this patch only makes the upstream Rust test suite
green at the pinned commit. Root causes (verified empirically; full analysis
in `docs/WINDOWS7_BROWSER_BOOT_REPORT.md`):

| # | Test | Root cause | Fix |
|---|------|-----------|-----|
| 1–3 | `machine_ide_irq15_is_delivered_via_ioapic_in_apic_mode`, `machine_ide_secondary_identify_packet_raises_irq15_and_wakes_halted_cpu`, `imcr_port_switch_to_apic_mode_delivers_ide_irq15_programmed_via_mmio` | The ATAPI model deliberately reports IDENTIFY word 0 = `0x85C0` (interrupt-DRQ form, matching QEMU — Win7 `atapi.sys` requires it; see `atapi.rs identify_packet_data`). The assertions still expected the pre-change value `0x8580`. | Update the three assertions to `0x85C0`. |
| 4–5 | `machine_ide_secondary_atapi_read10_dma_*` (PIC + IOAPIC variants) | The TEST UNIT READY and packet-request completions each raise IRQ15 before the test's "should not fire until DMA completes" assertions. IOAPIC edge delivery is host-side and immediate; in the PIC the edge is latched in IRR at `set_irq` time. The STATUS reads only clear the IDE channel line — an already-delivered/latched interrupt cannot be retracted, so the handler fires during the gating loop. Additionally the handler never EOIs, so the first delivered interrupt would block the DMA-completion interrupt at in-service priority. | After the pre-DMA STATUS read: drain the interrupt (run slices until the handler writes the flag), EOI it test-side via `InterruptController::eoi`, and clear the flag byte. The gating assertions then observe only *new* interrupts. |
| 6–7 | `aero_snapshot_roundtrip_preserves_ide_inflight_pio_and_allows_resume`, `st010_ide_snapshot_roundtrip_preserves_irq14_level` | `Piix3IdePciDevice::restore_state` correctly re-drives the restored channel IRQ line (`sync_irq_pin`), which latches the PIC edge while it is still masked. The shared test helper `unmask_pic_irq` then re-ran the full ICW1–ICW4 sequence on **every** unmask — and **ICW1 clears IRR**, destroying the just-restored edge. The platform's poll re-drive cannot recover it: `PlatformIrqLine`'s cached level (and the router's ref-counted GSI assert count) already say the line is high, and on real hardware a held-high edge-triggered line produces no new edge after a PIC re-init either. The model is hardware-faithful; the helper's ICW re-run created an unphysical sequence (a real BIOS programs the PIC during boot, not while device IRQs are pending). | `unmask_pic_irq` programs the legacy vector bases only when they are not already programmed (the power-on bases are `0x08/0x70`), making a repeat unmask a pure OCW1 mask write that cannot clear latched edges. The two snapshot tests program the bases explicitly right after platform construction, before any IRQ can latch. |

**Verification** (2026-12-30, pinned Aero commit `a9c2859`):

- Upstream, with this patch applied:
  - `aero-pc-platform` — all 8 test binaries that use `tests/helpers/mod.rs`
    plus `piix3_dma` and `windows7_storage_topology_ide_dma` (13 tests) and
    the four MSI/MSI-X snapshot binaries (15 tests): **green**.
  - `aero-machine` — `machine_ide_identify_irq14` + `machine_mmio_pci_and_imcr`
    (25 tests): **green**.
- Locally carried copies of the same test files (with the same fixes) live in
  `crates/cloudex-emulator/tests/upstream_tests/` so the fixes are exercised by
  `pnpm test:crates:emulator` without touching the submodule: **39 tests green**.

## 0002 — Bring-up host URL boot-disk mount hints (`?hddDisk=` / `?cdDisk=`)

**Product code** (`apps/web/src/bringup_main.ts`). The legacy single-disk
`?disk=` hint selects only one mount slot by the file's kind, so an embedding
page cannot express "blank HDD + install ISO mounted simultaneously" — exactly
what an OS-install flow needs. The patch adds two independent hints (resolved
by disk id, name, or local file name, like the legacy hint) applied in
`getBootDiskSelection`, `openBootDisks` **and the disks-panel refresh**, so the
UI, the worker coordinator and the actual boot all see the same pinned
mounts. Best-effort: unresolvable refs leave the corresponding mount
untouched.

Verified in Chromium by `scripts/probe_install_handoff.py` — both mounts
pinned, and persisted across a reload without hints.

## 0003 — OPFS backend auto-selection must probe in a worker

**Product code** (`apps/web/src/storage/metadata.ts`,
`apps/web/src/storage/disk_manager.ts`). The File System standard exposes
`createSyncAccessHandle` only in dedicated/shared workers, and Chromium 143+
no longer exposes it on the **main-thread** `FileSystemFileHandle` prototype.
The original main-thread feature check therefore reported the capability as
missing on exactly the browsers whose disk workers fully support it, which
made `DiskManager.create()` fall back to the IndexedDB backend — silently
disabling the machine runtime's local-disk boot (it only attaches OPFS-backed
disks) and legacy `images/` adoption.

The patch adds `hasOpfsSyncAccessHandleInWorker()` — a cached, 3-second-timeout
probe that opens a dot-file at the OPFS root in a short-lived worker — and
selects OPFS when either the (fast-path) main-thread check or the worker
probe passes. Verified in Chromium: the host selects `opfs`, adopts seeded
`images/` files, and mounts them (`scripts/probe_install_handoff.py`).
