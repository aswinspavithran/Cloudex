# Aero Integration Notes

Everything Cloudex-OS knows about integrating with Aero, in one place.
Written against the pinned submodule commit (see `git submodule status`).

## What Aero is

A **Windows 7 SP1 (32/64-bit) system emulator that runs entirely in the
browser**: a Rust → WASM machine core, a TypeScript host on Web Workers with
`SharedArrayBuffer`, D3D9/10/11 → WebGPU translation, and virtio Windows 7
guest drivers. Its own wiki (inside the submodule: `wiki/`) is the source of
truth for its state — read `wiki/state/repo-state-and-structure.md` first.

## Integration surfaces we use (all verified against the pinned commit)

| Surface | Where | Notes |
|---|---|---|
| Browser host shell | `apps/web/bringup.html` (built by the repo-root `vite.harness.config.ts`) | the fuller shell: canonical machine panel, disk manager, settings, input capture. Embedded at `/win7/` |
| Locked URL config overrides | parsed by `apps/web/src/config/aero_config.ts` (`parseAeroConfigQueryOverrides`) | `?mem=`, `?vram=`, `?vm=`/`?vmRuntime=`, `?webgpu=`, `?log=`, `?disk=`, `?kbd=`, `?mouse=`, `?scale=`, `?workers=`, `?machineAerogpu=` … the Cloudex launcher writes these |
| Machine panel params | `apps/web/src/bringup_main.ts` | `?machineCpuCount=`, `?machineVga=`, `?machineVbe=WxH`, `?machineAerogpu=`, `?input=1`, `?trace` |
| OPFS disk store | `apps/web/src/platform/opfs.ts` (`images/` + `state/` directories) | shared with the Cloudex launcher's disk manager; the host "adopts" legacy `images/` entries |
| WASM build pipeline | `apps/web/scripts/build_wasm.mjs` | `single` variant on the pinned stable toolchain; `threaded` needs the pinned nightly (`scripts/toolchains.json`) — optional for our milestone |
| Canonical machine (native) | `crates/aero-machine` — `Machine`, `MachineConfig`, `RunExit`, `run_slice`, `set_disk_image`, `take_serial_output`, `display_present`/`display_resolution`/`display_framebuffer`, `Machine::new_with_win7_storage` | the seam `crates/cloudex-emulator` drives for the native boot-smoke test |
| Boot-sector fixture | `tests/fixtures/bootsector.bin` (inside the submodule) | a real 16-bit boot sector (VGA mode 13h + serial marker) used by the native smoke test |

## Toolchain pins (from Aero)

- Rust **1.92.0** (stable, `rust-toolchain.toml`), wasm32-unknown-unknown.
- Threaded WASM: nightly pinned in `scripts/toolchains.json` — not required
  for the single-threaded machine runtime we ship.
- Node **>= 24 < 25** (`.nvmrc`), pnpm **11.5**.
- Builds are `--locked` / `--frozen-lockfile`.

## Known upstream state at pin time (2026-12-30)

- Windows 7 SP1 x64 **native** boot to desktop: proven by the authors with
  committed evidence (`wiki/assets/win7-desktop.png`, run logs). The browser
  desktop is not achieved upstream.
- Browser machine-to-scanout path: covered by Playwright specs
  (`tests/e2e/canonical_machine_vga_panel*.spec.ts`) that skip when the WASM
  bundle is absent — upstream had not run the browser suite in its final
  environment. **We run it in this repo** (`verify-aero.sh`) — that is
  precisely the layer Cloudex-OS embeds.
- 7 failing device tests upstream, all in secondary-channel IDE/ATAPI
  interrupt behaviour (details in `wiki/state/repo-state-and-structure.md`).
- No guest driver has ever been compiled (Windows-only WDK toolchain).
- No license file upstream — integration here is a pinned submodule pointer
  only; do not redistribute Aero source or artifacts.

## How the pieces map onto Cloudex-OS

```text
Cloudex launcher setting     →  Aero surface
─────────────────────────────────────────────────────────────
ramMib                      →  ?mem=      (guest RAM, MiB)
vramMib                     →  ?vram=     (AeroGPU BAR1 aperture)
vmRuntime = "machine"       →  ?vm=       (canonical full-system runtime)
enableWebGPU                →  ?webgpu=
logLevel                    →  ?log=
diskName (OPFS images/…)    →  ?disk=    (initial mount hint for DiskManager)
```

The mapping lives in one place — `apps/web/src/windows7/settings.ts`
(`buildHostQuery`) — and the host validates every value on its side
(`parseAeroConfigQueryOverrides` rejects malformed values into its settings
panel's issue list), so a rename upstream breaks visibly rather than silently.

## Updating the pin

```bash
cd infrastructure/windows7/aero
git fetch origin
git checkout <verified-commit>
cd ../../..
# rebuild + verify before committing the new gitlink:
pnpm build && pnpm verify
git add infrastructure/windows7/aero
git commit -m "windows7: bump Aero submodule to <verified-commit>"
```

Update this file's "Known upstream state" section in the same commit.
