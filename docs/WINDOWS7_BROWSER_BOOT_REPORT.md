# Windows 7 browser-boot technical report

**Scope:** Phase 1 — browser boot investigation of the pinned Aero emulator, and the
state of the automatic installation system built on top of it.
**Date:** 2026-12-30 · **Pinned Aero commit:** `a9c2859` (`origin/main` at the time of pinning)

> **Honest headline:** a genuine Windows 7 desktop has **not** booted in the
> browser yet — not by Cloudex-OS, and not by anyone. What this report adds:
> the seven known-failing IDE/ATAPI interrupt tests are fixed and verified
> (upstream and locally), the full browser installation pipeline exists
> end-to-end, and the exact remaining blockers are enumerated. No screenshot,
> mock desktop or simulated boot is counted as progress anywhere in this
> document.

---

## 1. The seven known IDE/ATAPI interrupt test failures — fixed

All seven are **test-side defects**; the device model is hardware-faithful and
was **not modified**. Fixes are carried as
`infrastructure/windows7/patches/0001-fix-known-ide-atapi-interrupt-test-failures.patch`
(applied by `scripts/setup.sh` and `infrastructure/windows7/build/build-emulator.sh`;
full analysis in `infrastructure/windows7/patches/README.md`).

### 1.1 Three stale IDENTIFY assertions

- `machine_ide_irq15_is_delivered_via_ioapic_in_apic_mode`
- `machine_ide_secondary_identify_packet_raises_irq15_and_wakes_halted_cpu`
- `imcr_port_switch_to_apic_mode_delivers_ide_irq15_programmed_via_mmio`

The ATAPI model deliberately reports IDENTIFY PACKET DEVICE word 0 =
`0x85C0` (interrupt-DRQ form) rather than `0x8580`, matching QEMU — Win7's
`atapi.sys` requires it (see `aero-devices-storage/src/atapi.rs`,
`identify_packet_data`). The assertions predated that change. **Fix: assert
`0x85C0`.**

### 1.2 Two "IRQ15 fires before DMA completes" tests

- `machine_ide_secondary_atapi_read10_dma_wakes_halted_cpu_via_ioapic_in_apic_mode`
- `machine_ide_secondary_atapi_read10_dma_fills_memory_and_wakes_halted_cpu_via_irq15`

The TEST UNIT READY and packet-request completions each raise IRQ15 *before*
the test's "should not fire until DMA completes" loop. IOAPIC edge delivery
happens host-side at `set_irq` time and is architecturally unretractable; in
PIC mode the edge is latched into IRR at the same moment. The STATUS reads in
the tests only clear the IDE channel line — an already-delivered interrupt
cannot be recalled, so the handler runs during the gating loop and trips the
assertion. Additionally the tests' real-mode handler never EOIs, so the first
delivered interrupt would block the DMA-completion interrupt at in-service
priority. **Fix: after the pre-DMA STATUS read, drain the interrupt (run slices
until the handler flag sets), EOI it test-side, clear the flag** — the gating
assertions then observe only *new* interrupts, which is their actual purpose
(bus-master-enable gating of ATAPI DMA completion).

### 1.3 Two snapshot-restore IRQ-loss tests

- `aero_snapshot_roundtrip_preserves_ide_inflight_pio_and_allows_resume`
- `st010_ide_snapshot_roundtrip_preserves_irq14_level`

Complete causal chain (verified empirically with a probe harness):

1. `Piix3IdePciDevice::restore_state` correctly re-drives the restored channel
   IRQ line (`sync_irq_pin`) → the edge latches into the PIC's IRR while the
   line is still masked.
2. The shared test helper `unmask_pic_irq` re-ran the full ICW1–ICW4 PIC
   initialization on **every** unmask — and **ICW1 clears IRR**, destroying the
   just-restored edge.
3. The platform's poll re-drive (`poll_pci_intx_lines`) cannot recover it:
   `PlatformIrqLine`'s cached level and the router's ref-counted GSI assert
   count both already say the line is high. This matches real hardware — a
   held-high edge-triggered line produces no new rising edge after a PIC
   re-init, so a guest that reprograms its PIC mid-interrupt loses it. The
   model is faithful; the helper manufactured an unphysical sequence (a real
   BIOS programs the PIC during boot, not while device IRQs are pending).

**Fix:** `unmask_pic_irq` programs the legacy vector bases only when they are
not already programmed (the power-on bases are `0x08/0x70`), making a repeat
unmask a pure OCW1 mask write; the two snapshot tests program the bases
explicitly at construction, before any IRQ can latch. One initially-missed
dependency (`piix3_dma`'s ATAPI test relied on the old destructive unmask to
clear stale masked edges) is covered by the same rule.

### 1.4 Verification

| Suite | Result |
|---|---|
| Aero submodule, with the patch applied — all 8 `aero-pc-platform` test binaries that use `tests/helpers/mod.rs` (13 tests) | **green** |
| Aero submodule — `aero-machine`: `machine_ide_identify_irq14` + `machine_mmio_pci_and_imcr` (25 tests) | **green** |
| Cloudex-OS carried copies (`crates/cloudex-emulator/tests/upstream_tests/`, same fixes) | **39 tests green** |
| Device model (`crates/devices`, `aero-devices-storage`, `aero-pc-platform`, `aero-machine` library code) | **unchanged** |

The patch applies cleanly to the pinned commit (`git apply --check` verified;
`scripts/setup.sh` and `build-emulator.sh` apply it idempotently).

---

## 2. What a browser Windows 7 installation actually requires — and what exists

The complete storage/interrupt topology for installing Windows 7 in the
browser exists in the pinned emulator **by design**:

| Component | Status | Where |
|---|---|---|
| x86-64 CPU (WASM), BIOS/POST, PIC/IOAPIC/LAPIC, PCI | present, tested | `aero-machine`, `aero-pc-platform` |
| IDE PIIX3 controller: PIO, DMA, ATAPI (install media on IDE secondary master, El Torito) | present, tested (§1) | `aero-devices-storage/pci_ide.rs` |
| Install flow: CD-first boot with blank HDD mounted; coordinator auto-switches CD→HDD on the guest's first setup reboot | present | `coordinator.ts` (`defaultBootDevice`, `resetRequest` handling) |
| HDD attach: OPFS base image + copy-on-write overlay (`*.overlay.aerospar`) so guest writes persist across refreshes without mutating the base | present | `machine_disk_attach.ts`, `boot_disks_protocol.ts` |
| VGA/VBE scanout (the "basic display first" path) | present | machine scanout / VGA mode |
| WDDM 1.1 guest driver (AeroGPU, accelerated) | **not compiled** — requires the Windows-only WDK; D3D11/WebGPU translation packages exist but are unverifiable here | `aero-gpu*` crates |

Cloudex-OS now supplies the launcher-side machinery (all verified by unit
tests, `pnpm test:web`):

- **Sparse blank-disk creation** — `createBlankDisk` extends the file logically
  with a single positional write (no full allocation); falls back to chunked
  zero-fill. Disks are named `.img` so the host's disk manager adopts them as
  `format: raw, kind: hdd` (the machine runtime rejects `format: unknown`).
- **Automatic installation wizard** (`InstallWizard.tsx`) — ISO selection +
  local validation (Rust→WASM ISO 9660/El Torito parser), OPFS import with
  progress, disk size/RAM selection, session launch.
- **Install-session persistence** (`installStore.ts`) — the phase record
  survives refreshes; resuming re-mounts both disks (Windows setup continues an
  in-progress installation it finds on disk; every guest write lives in the
  persistent COW overlay, so a refresh cannot corrupt or restart the install).
- **Progress observation** — the launcher reads disk block 0 *through the COW
  overlay* (minimal read-only AEROSPAR parser) and reports real guest state:
  blank → partitioned (MBR signature) → bootable (active partition). No
  progress is simulated; final "installed" confirmation is the probe's
  bootable state plus the user's confirmation that Windows booted.
- **Host mount bridge** — carried patch
  `0002-bringup-url-boot-disk-mount-hints.patch` adds `?hddDisk=` / `?cdDisk=`
  mount hints to the bring-up host, so the launcher can pin both disks
  simultaneously (the legacy `?disk=` hint selects only one slot). The
  `build-emulator.sh` build applies the patch before building the host.
- **OPFS backend on current Chromium** — carried patch
  `0003-opfs-backend-worker-aware-capability-probe.patch` fixes a real
  upstream bug found during this investigation: the host's
  `createSyncAccessHandle` capability check runs on the **main thread**, where
  current Chromium (143+) no longer exposes the method (per the File System
  standard it is worker-only). The check therefore disabled the OPFS backend
  on exactly the browsers whose disk workers fully support it — silently
  breaking the machine runtime's local-disk boot (it only attaches OPFS-backed
  disks) and `images/` adoption. The patch probes in a short-lived worker
  (3 s timeout, cached) and enables OPFS when either check passes.

**Browser-level verification of the hand-off** (`scripts/probe_install_handoff.py`,
real Chromium against the built app): the host selects the `opfs` backend,
adopts disks the launcher seeded into OPFS `images/`, mounts **both** the HDD
(`probe.img`) and the CD (`probe.iso`) from the `?hddDisk=`/`?cdDisk=` hints,
and the mounts persist across a reload without hints. Combined with the
canonical-machine VGA specs (4/4 green on the rebuilt core), every browser-side
stage of the installation pipeline except "Windows setup actually runs" is
now verified — that last stage requires a real Windows ISO, which only the
user can supply.

## 3. Confirmed blockers between here and a genuine interactive desktop

1. **No Windows 7 media in this development sandbox.** Nothing here can even
   attempt a real installation; a legally obtained Windows 7 SP1 ISO must be
   selected by the user in the wizard (it stays in the browser, never
   uploaded). **This is now the primary missing input, not code.**
2. **Performance is unknown in-browser.** Aero's authors measure ~19 billion
   instructions to the Win7 logon screen natively. In a WASM interpreter this
   is hours, not minutes; there is no published measurement of a full browser
   install. The wizard is built for that reality (resume, refresh-safety).
3. **Guest drivers:** AeroGPU's WDDM driver needs the Windows-only WDK to
   compile; until someone cross-compiles it, the browser path is VGA/VBE
   (basic display). Windows 7 does install and boot on VGA — the Aero
   authors' native demo runs VGA-mode guests — but the accelerated path is
   unverified.
4. **Browser verification of the full boot chain** (Playwright against the
   real guest) requires the ISO from (1).

## 4. Next implementation tasks (in order)

1. With a real ISO: run the wizard end-to-end in Chromium, capture
   BIOS → Windows setup → first boot with Playwright; measure instructions,
   wall time and memory.
2. If setup stalls, trace via `AERO_IDE_TRACE`/Aero's watchpoint tooling
   (wiki/areas/debugging.md) — the interrupt layer is now fully covered by
   the green suite in §1.
3. Attempt VGA-mode boot to desktop (Phase 3 interaction checklist), then
   evaluate the WDK cross-compile path for AeroGPU.

## 5. Evidence index

- §1 fixes + verification: `infrastructure/windows7/patches/README.md`,
  `crates/cloudex-emulator/tests/upstream_tests/` (carried, 39 green),
  patches `0001`/`0002`.
- Launcher machinery: `apps/web/src/windows7/InstallWizard.tsx`,
  `storage/installStore.ts`, `storage/diskStore.ts`, `settings.ts`
  (`installHostUrl`), `emulator-entry.tsx` (`?mode=install|boot`).
- Unit tests: 25 web tests green (`pnpm test:web`), 39 emulator crate tests
  green (`pnpm test:crates:emulator`), boot smoke test green.
