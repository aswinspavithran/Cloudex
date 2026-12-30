# Cloudex-OS — Windows 7 Architecture

This document explains how the Windows 7 environment in Cloudex-OS is put
together, what is real, what is proven, and what is still open. It is written
to be honest first and impressive second.

---

## 1. The one-paragraph summary

Cloudex-OS embeds **Aero** — a genuine, full-system x86-64 PC emulator written
in Rust and compiled to WebAssembly — inside a dedicated, cross-origin-isolated
browser page. Your browser supplies the CPU, RAM and storage. The Cloudex-OS
shell around it (sign-in, launcher, settings, disk manager, ISO validation) is
our own code. Windows 7 itself is **not included** and never will be: you bring
your own legally obtained installation media and license. As of this milestone
the emulator genuinely boots real machines in the browser (verified
automatically in Chromium), and Windows 7 SP1 x64 has been proven to boot to an
interactive desktop **natively** by the Aero authors — but the **Windows 7
desktop in the browser is not yet achieved**. Section 5 lists the exact
blockers.

## 2. Repository layout

```text
cloudex-os/
├── apps/web/                    Cloudex-OS web app (React + Vite + Firebase)
│   ├── index.html               main SPA (NOT cross-origin isolated → auth popups work)
│   ├── emulator.html            dedicated emulator page (isolated: COOP/COEP)
│   └── src/
│       ├── lib/                 firebase, compat detection, formatting
│       ├── pages/               Home, Sign-in, Windows 7 section
│       └── windows7/            the Windows 7 module
│           ├── Windows7Launcher   start/stop entry, disk manager, ISO panel
│           ├── EmulatorViewport  full-size iframe hosting the real Aero host
│           ├── EmulatorControls   fullscreen / restart / keyboard capture
│           ├── EmulatorStatus     environment & capability report
│           ├── EmulatorSettings   RAM / VRAM / runtime / disk configuration
│           ├── storage/           OPFS virtual disk manager (+ tests)
│           ├── iso/               Windows 7 ISO validation (TS + WASM)
│           └── settings.ts         settings persistence → host URL overrides
├── crates/                      Cloudex Rust crates
│   ├── cloudex-storage/          chunked sparse disk containers, raw import/export, MBR
│   ├── cloudex-browser-bridge/   ISO9660/El Torito validator + disk probe (WASM)
│   └── cloudex-emulator/         typed integration seam over aero_machine::Machine
│                                 (native boot-smoke test of the real machine)
├── infrastructure/windows7/
│   ├── aero/                    GIT SUBMODULE → github.com/wilsonzlin/aero (pinned)
│   ├── build/                   build & verification scripts
│   └── documentation/           integration notes
├── docs/                        this documentation
├── scripts/                     setup.sh / check.sh
└── vercel.json                  deployment config (build command + scoped headers)
```

**Why a submodule?** Aero currently ships no license file (the authors purged
license files from their repo deliberately). A git submodule stores only a
pointer to a pinned commit — no Aero source or build artifacts are committed
here, nothing is redistributed. All building happens on your machine or your
build server. Do not vendor Aero's source into this repository until upstream
declares a license.

## 3. Runtime architecture

```text
┌──────────────────────────── Browser tab (your machine) ────────────────────────────┐
│                                                                                    │
│  /index.html — Cloudex-OS SPA                 /emulator.html — isolated page      │
│  ├─ Firebase Auth (popups OK — NOT isolated)  ├─ COOP: same-origin                 │
│  ├─ Launcher, disk manager, ISO validation    ├─ COEP: require-corp               │
│  └─ Start Windows 7 ─────────────────────────►│                                    │
│                                               │  ┌──────────────────────────────┐  │
│                                               │  │ iframe /win7/bringup.html    │  │
│                                               │  │  (the Aero browser host)     │  │
│                                               │  │  ├─ canonical machine panel  │  │
│                                               │  │  ├─ disk manager (OPFS)      │  │
│                                               │  │  ├─ Web Workers:            │  │
│                                               │  │  │   CPU (WASM machine)      │  │
│                                               │  │  │   GPU (WebGPU/D3D→WGSL)  │  │
│                                               │  │  │   I/O (devices, disks)   │  │
│                                               │  │  ├─ SharedArrayBuffer guest │  │
│                                               │  │  │   RAM + control rings    │  │
│                                               │  │  └─ VGA/WebGPU scanout →    │  │
│                                               │  │     canvas (input: kbd/mouse)│ │
│                                               │  └──────────────────────────────┘  │
│  OPFS (browser storage): images/ ← shared disk store (launcher ⇄ host)             │
└────────────────────────────────────────────────────────────────────────────────────┘
```

Key decisions:

- **Two documents, one origin.** The SPA stays un-isolated because COOP breaks
  Firebase auth popups; `/emulator.html` and the host under `/win7/` are
  isolated so the emulator's workers get `SharedArrayBuffer`. Same-origin
  iframes share the top-level browsing-context group, so the host inside the
  iframe is properly cross-origin isolated.
- **Settings flow through real APIs.** The launcher's RAM/VRAM/runtime/log/disk
  settings become the host's *locked URL overrides* (`?mem=`, `?vram=`, `?vm=`,
  `?webgpu=`, `?log=`, `?disk=`) — parsed by Aero's own config layer, not by us.
- **Disks live in one place.** The launcher's disk manager and the embedded
  host's Disk Manager both operate on OPFS `images/`. A disk imported from
  either side is visible to both.
- **No server, ever.** No VM host, no rented Windows machine, no agent on your
  computer. The optional network path (L2 tunnel via WebSocket/WebRTC relay)
  is part of Aero and off by default; Cloudex-OS does not deploy the gateway.

## 4. The Cloudex Rust layer

| Crate | Role | Verified by |
|---|---|---|
| `cloudex-storage` | `.cdx` chunked sparse disk containers, raw import/export, MBR/GPT inspection, `cloudex-disk` CLI | cargo tests (format round-trips, holes, CRC, MBR fixtures) |
| `cloudex-browser-bridge` | ISO 9660 PVD / El Torito / directory-entry parsing + disk probe, compiled to WASM for the launcher | cargo tests against a synthetic Windows-7-shaped ISO fixture; identical fixture covered by the TS fallback's vitest suite |
| `cloudex-emulator` | typed settings → `aero_machine::MachineConfig`; native boot-smoke runner; Win7 storage-topology constructor | `tests/boot_smoke.rs` boots Aero's own real boot-sector fixture through `aero_machine::Machine` (serial marker + VGA scanout pixels) |

`cloudex-emulator` is a separate Cargo workspace: it depends by path on the
Aero crates inside the submodule, which keeps it from entangling the Cloudex
storage/bridge crates with Aero's dependency resolution, and keeps those two
crates buildable without the submodule.

## 5. Windows 7 boot status — the honest ledger

| Claim | Status | Evidence |
|---|---|---|
| Aero's machine core executes real x86-64 code (BIOS, boot sectors, VGA) | **Verified in this repo** | `crates/cloudex-emulator/tests/boot_smoke.rs` boots a real boot sector natively; the Playwright specs boot it in a real browser (`infrastructure/windows7/build/verify-aero.sh`) |
| The canonical machine renders a non-black VGA scanout to a canvas in a real browser | **Verified here** (machine-to-scanout path) | `tests/e2e/canonical_machine_vga_panel*.spec.ts` (Aero's own specs), run against the pinned submodule commit with the WASM core built from it |
| Windows 7 SP1 x64 boots to an interactive desktop **natively** (headless runner) | **True — proven by Aero's authors**, not by us | Aero wiki state document + committed capture (`assets/win7-desktop.png` in the submodule): 36 processes, 479,996/480,000 non-black pixels at 800×600×32, ~19B instructions to logon, reproducible from checkpoint |
| Windows 7 boots to a desktop **in the browser** | **NOT achieved** | No evidence exists anywhere (including upstream) of a Windows 7 desktop in a browser |
| Guest drivers (AeroGPU WDDM, virtio) compile | **NOT verified by anyone yet** | The driver kit is Windows-only (WDK); `drivers/` in the submodule contains full source, zero built binaries |
| Win7 guest networking / audio in browser | **NOT exercised** | Only unit/contract-level tests upstream |

### The precise blockers for Windows 7 in the browser

1. **No compiled guest drivers.** The accelerated path needs the AeroGPU WDDM
   driver (and virtio drivers) built with a Windows-only WDK toolchain. Until
   then the inbox `vga.sys` path is used with `AERO_AEROGPU_STDVGA_IDS=1`
   (standard-VGA identity), which works but limits graphics to
   VGA/VBE-class output.
2. **No demonstrated Win7 browser boot.** The native desktop result runs the
   identical machine core, but nobody has yet driven a Windows 7 guest through
   the browser worker runtime to a desktop. The browser suite upstream had not
   been run in its final environment at last wiki update; we run it here (see
   EMULATOR_SETUP.md for results) for the machine-to-scanout path.
3. ~~**7 known-failing device tests upstream**~~ **FIXED (2026-12-30)** — all
   seven were test-side defects; the device model is hardware-faithful and
   unchanged. Root causes, fixes and verification:
   [infrastructure/windows7/patches/README.md](../infrastructure/windows7/patches/README.md)
   and [docs/WINDOWS7_BROWSER_BOOT_REPORT.md](WINDOWS7_BROWSER_BOOT_REPORT.md).
4. **Performance.** Windows 7 needs ~2 GiB of guest RAM and billions of
   instructions before the logon screen. Interpreter-tier WASM execution on a
   laptop is expected to be slow; Aero's tiered JIT exists but is not the
   shipping execution mode yet.
5. **No Windows media in the development sandbox.** The automatic
   installation wizard is built and unit-verified, but an actual install
   requires a legally obtained Windows 7 SP1 ISO supplied by the user
   (selected locally; never uploaded). Until that happens, browser boot
   cannot even be attempted — this is now the primary missing input, not
   code.

### What Cloudex-OS did verify end-to-end in this milestone

- `cargo test` green for all three Cloudex crates, including the native
  boot-smoke of the real Aero machine (`cloudex-emulator`).
- The Aero WASM core builds from the pinned submodule commit.
- The Aero browser host builds and is embedded at `/win7/`.
- The Cloudex-OS web app builds (typecheck + production bundle).
- The launcher's disk manager and ISO validator pass their test suites.
- The canonical-machine VGA Playwright specs run in real Chromium (see
  EMULATOR_SETUP.md § "Verification runs" for the exact outcome).

## 6. Security & privacy model

- Guest code runs inside the WASM sandbox; it cannot touch your filesystem,
  network or other tabs. The guest's only I/O surfaces are the virtual devices.
- Disks live in OPFS (origin-private). They never leave your browser except
  when you export them. Browser storage can be evicted — export what matters.
- No activation keys, no Microsoft binaries, no ISOs in this repository, ever.
- COOP/COEP/CSP headers are scoped; see BROWSER_COMPATIBILITY.md.

## 7. Roadmap to a genuine Windows 7 desktop in the browser

1. **Upstream convergence** — track Aero; the submodule pin moves only on
   verified builds.
2. **Compiled guest drivers** — requires a Windows build host for the WDK
   (Aero's `drivers/build` kit); until then VGA/VBE output only.
3. **Windows 7 browser bring-up** — boot an installed Win7 raw disk through the
   browser machine runtime (the same path the native runner proved), driven by
   Aero's milestone ladder.
4. **Performance** — enable the tiered JIT when it becomes the shipping mode.
5. **Cloudex shell (later phase)** — a modern Windows-11-style shell *around*
   the real Windows 7 desktop, clearly separated from the guest OS.

None of these steps involve a paid server, a host agent, or your computer
acting as a VM host.
