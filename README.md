# Cloudex-OS

**Run a genuine Windows 7 desktop in your browser.** No remote servers, no
software installed on your computer, no rented Windows VM — a real x86-64
emulator (Rust → WebAssembly) with your browser supplying the CPU, the memory
and the disk.

Cloudex-OS embeds the [Aero](https://github.com/wilsonzlin/aero) Windows 7
emulator (pinned as a git submodule) and builds a product around it: sign-in,
a launcher, virtual disk management, installation-media validation and a
dedicated isolated emulator page.

> **Honest status:** the emulator genuinely boots real machines in the browser
> (verified by automated Chromium tests in this repo), and Windows 7 SP1 x64
> has been proven to boot to an interactive desktop **natively** by Aero's
> authors. **The Windows 7 desktop in the browser is not yet achieved** — the
> exact blockers are documented in
> [docs/WINDOWS7_ARCHITECTURE.md](docs/WINDOWS7_ARCHITECTURE.md#5-windows-7-boot-status--the-honest-ledger).
> No mock desktops, screenshots or fake Start menus anywhere.

## Quick start

```bash
bash scripts/setup.sh   # submodule + dependencies + tool checks
pnpm build              # emulator WASM + host app + web app (needs Rust)
pnpm dev                # http://localhost:5173
```

Frontend-only development (no Rust): skip `pnpm build` — the site runs in
local mode, the launcher works, and the ISO validator falls back from the
Rust→WASM module to its TypeScript implementation. The emulator page itself
needs the full build.

More: [docs/EMULATOR_SETUP.md](docs/EMULATOR_SETUP.md) ·
[docs/WINDOWS7_ARCHITECTURE.md](docs/WINDOWS7_ARCHITECTURE.md) ·
[docs/BROWSER_COMPATIBILITY.md](docs/BROWSER_COMPATIBILITY.md)

## What's inside

```text
apps/web/          Cloudex-OS web app (React + Vite + Firebase auth)
│                  ├─  /           landing + sign-in (NOT cross-origin isolated)
│                  └─  /emulator  dedicated emulator page (isolated) embedding
│                                 the genuine Aero host at /win7/
crates/            Rust: virtual-disk tooling, the WASM ISO validator, and a
                   native integration seam over aero_machine::Machine
infrastructure/windows7/
                   the pinned Aero submodule + build & verification scripts
docs/              architecture, setup and browser-compatibility documents
vercel.json        zero-click Vercel deployment (build command + scoped headers)
```

## Verification results (milestone 1 — 2026-12-30)

Recorded verbatim from the build sandbox that produced this commit
(2 vCPU, 8 GiB RAM, Node 24.24, pnpm 11.5.0, Rust 1.92.0, Chromium via Playwright):

| Gate | Result |
|---|---|
| `cargo test --workspace` (cloudex-storage + cloudex-browser-bridge) | ✅ 13 passed, 0 failed (format round-trips, holes, CRC, MBR, ISO/El Torito fixtures) |
| `cargo test` in `cloudex-emulator` (native boot smoke through the real `aero_machine::Machine`) | ✅ 4/4 — Aero's own real boot-sector fixture boots to HLT, prints the `AERO_BOOTSECTOR_OK` serial marker, renders a non-black 320×200 VGA framebuffer; the Win7 storage-topology machine (AHCI+IDE) constructs and resets |
| Aero WASM machine core build (`build_wasm.mjs single core`, pinned commit) | ✅ `aero_wasm_bg.wasm` 5.4 MB, 1m45s |
| Cloudex ISO-validator WASM (`cloudex-browser-bridge`) | ✅ 27 KB module |
| `pnpm -C apps/web typecheck` (strict TS) | ✅ clean |
| `pnpm -C apps/web test` (vitest: disk store, ISO parser, settings) | ✅ 14/14 |
| `pnpm -C apps/web build` | ✅ SPA + emulator entry, 63 modules |
| Aero browser host build (`vite.harness.config.ts --base=/win7/`) + embed | ✅ 7.7 MB under `apps/web/dist/win7/` |
| **Canonical machine in real Chromium** (Aero Playwright specs, pinned commit + the WASM core built here) | ✅ 4/4 — non-black VGA scanout rendered to a canvas from the real WASM machine; guest-driven VBE mode switch to 1280×720×32 with shared-framebuffer resize |
| End-to-end deployment probe (headless Chromium → `vite preview`) | ✅ 9/9 — SPA renders in local mode; Windows 7 launcher renders; `/emulator.html` embeds the host; the host iframe is **cross-origin isolated with SharedArrayBuffer**; locked overrides visible in the status line; the bring-up host mounts its UI |
| Windows 7 SP1 boot **in the browser** | ❌ **not achieved** — no one has done this yet; the exact blockers are in [docs/WINDOWS7_ARCHITECTURE.md §5](docs/WINDOWS7_ARCHITECTURE.md#5-windows-7-boot-status--the-honest-ledger) |

Not tested here: Firebase authentication against a real project (no project
configured in the sandbox — the app builds and renders its local-mode state
instead), the threaded WASM variant (single-threaded machine runtime is what
these results verify), and Aero's full 9,766-test workspace suite (out of scope
for this milestone's hardware; upstream reports it green except 7 known-failing
IDE/ATAPI interrupt tests).

## Session 2 results (2026-12-30) — the 7 known failures fixed + automatic installation

| Gate | Result |
|---|---|
| The 7 known-failing upstream IDE/ATAPI interrupt tests (root-caused, all test-side — the device model is unchanged) | ✅ fixed via `infrastructure/windows7/patches/0001-*` — full analysis in [infrastructure/windows7/patches/README.md](infrastructure/windows7/patches/README.md) and [docs/WINDOWS7_BROWSER_BOOT_REPORT.md](docs/WINDOWS7_BROWSER_BOOT_REPORT.md) |
| Upstream suites, patch applied in the pinned submodule: all 8 helper-dependent `aero-pc-platform` test binaries + `aero-machine` (`machine_ide_identify_irq14`, `machine_mmio_pci_and_imcr`) | ✅ 13 + 25 tests green |
| Cloudex carried copies of the same tests (`crates/cloudex-emulator/tests/upstream_tests/`) | ✅ 35 green (plus 4 crate tests) |
| Automatic installation system — sparse blank-disk creation (`.img`, OPFS), install-session persistence (refresh-safe, COW-overlay-backed), MBR progress probe through the overlay, install wizard UI, `?hddDisk=`/`?cdDisk=` host mount bridge (patch 0002), OPFS-backend worker-aware capability probe (patch 0003 — fixes a real upstream bug that disabled OPFS on Chromium 143+) | ✅ implemented, `pnpm test:web` 25/25 green |
| **Browser-level disk hand-off** (`scripts/probe_install_handoff.py`, real Chromium): host selects the `opfs` backend, adopts launcher-seeded OPFS `images/` disks, mounts both HDD + install ISO from the URL hints, mounts persist across reload | ✅ all checks pass |
| Canonical machine specs in Chromium (rebuilt WASM core + patched harness) | ✅ 4/4 |
| Windows 7 SP1 boot **in the browser** | ❌ **still not achieved** — and it cannot be attempted in this sandbox: no Windows ISO exists here. The wizard needs a legally obtained Win7 SP1 ISO supplied by the user; every browser-side stage of the pipeline (validate → import → sparse disk → CD-first boot topology → refresh-safe resume → HDD boot) is built and verified except "Windows setup actually runs". See the honest report: [docs/WINDOWS7_BROWSER_BOOT_REPORT.md](docs/WINDOWS7_BROWSER_BOOT_REPORT.md) |

See [docs/EMULATOR_SETUP.md §5](docs/EMULATOR_SETUP.md#5-verification-runs)
for how to reproduce every number.

## Legal & licensing

- Cloudex-OS code: MIT (see [LICENSE](LICENSE)).
- **Aero is referenced as a pinned git submodule and currently carries no
  upstream license.** No Aero source or build artifacts are committed here;
  everything is built locally from the submodule. Do not redistribute Aero.
- No Microsoft software, ISOs, activation keys or disk images are included —
  bring your own Windows 7 media and license. Windows is a Microsoft
  trademark; this project is not affiliated with Microsoft.

## Deployment

Push to GitHub, then import the repo into Vercel — the build command, output
directory and the scoped COOP/COEP headers are already configured via
`vercel.json` (framework auto-detection is deliberately disabled). One
setting matters: **Root Directory must be the repo root** (leave it empty,
Framework Preset **Other**) — pointing it at `apps/web` is the known cause of
`BUILD_UTILS_SPAWN_127`. Full steps:
[docs/EMULATOR_SETUP.md §6](docs/EMULATOR_SETUP.md#6-deploying-to-vercel).
