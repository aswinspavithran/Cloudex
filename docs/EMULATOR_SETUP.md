# Emulator Setup — build and run the Windows 7 environment

Everything runs on your machine. Nothing is uploaded anywhere.

## 0. Prerequisites

| Tool | Version | Why |
|---|---|---|
| Node | **>= 24 < 25** (pinned upstream; tested with 24.x) | Vite builds, pnpm scripts |
| pnpm | **11.5.0** (`npm i -g pnpm@11.5.0`) | workspace package manager (both repos) |
| Rust | **1.92.0** via rustup (auto-selected by Aero's `rust-toolchain.toml`) | WASM machine core + Cloudex crates |
| wasm-pack | any recent (`cargo install wasm-pack` — or use Aero's devDependency, see below) | WASM packaging |
| git | any recent with submodule support | the Aero submodule |
| ~2 GB free disk | — | Rust target dir + node_modules |

wasm-pack note: the full build script puts Aero's `node_modules/.bin` on
`PATH`, and Aero's devDependencies include wasm-pack 0.13.1 (downloaded by
`pnpm install`). If you build the Cloudex validator standalone
(`build-iso-validator.sh`), install wasm-pack yourself.

## 1. One-time setup

```bash
git clone https://github.com/aswinspavithran/Cloudex.git cloudex-os
cd cloudex-os
bash scripts/setup.sh        # submodule + pnpm install + tool checks
```

`scripts/setup.sh` initializes the Aero submodule
(`infrastructure/windows7/aero`, pinned commit), installs JS dependencies and
verifies the Node/pnpm versions. The frontend alone works without Rust; the
emulator build needs the Rust toolchain.

## 2. Build everything (emulator + web app)

```bash
pnpm build
# equivalent to: bash infrastructure/windows7/build/build-emulator.sh
```

What it does:

1. `pnpm install --frozen-lockfile` inside the Aero submodule,
2. builds the WASM machine core (`aero-wasm`, single-threaded variant, release)
   with Aero's own `build_wasm.mjs`,
3. builds Aero's browser host (the bring-up shell) with the repo-root harness
   config, `--base=/win7/`, and copies it to `apps/web/public/win7/`,
4. builds the Cloudex ISO-validator WASM into `apps/web/public/wasm/cloudex-bridge/`,
5. typechecks and builds the Cloudex-OS web app into `apps/web/dist/`.

Nothing from steps 2–4 is committed to git; `.gitignore` covers all of it
(`apps/web/public/win7/`, `apps/web/public/wasm/cloudex-bridge/`).

Options:

```bash
CLOUDEX_SKIP_AERO=1 pnpm build     # frontend only (fast)
pnpm build:emulator                # emulator only (skip the web app)
CLOUDEX_WASM_PACKAGES=core,gpu,d3d11 pnpm build   # also build the WebGPU
                                                   # translation packages
```

## 3. Run locally

```bash
pnpm dev          # http://localhost:5173  (frontend; /win7 needs a build first)
```

The dev server mirrors production header scoping: `/emulator.html` and
`/win7/**` get COOP/COEP, the SPA does not (see BROWSER_COMPATIBILITY.md).
If `/win7` was never built, the emulator page tells you exactly that and the
launcher disables **Start Windows 7**.

Preview the production build:

```bash
pnpm build
pnpm -C apps/web preview      # http://localhost:4173
```

## 4. Using the Windows 7 section

1. **Sign in** — with Firebase configured (below), email/password or Google.
   Without Firebase env vars the app runs in clearly-labelled local mode.
2. Open **Windows 7** → check the environment panel.
3. **Install Windows 7 automatically** (wizard at the top) — select your
   legally obtained Windows 7 SP1 ISO (validated locally: ISO 9660 structure,
   El Torito boot record, `BOOTMGR`, `SOURCES/INSTALL.WIM`, `SOURCES/BOOT.WIM`),
   pick a disk size and guest RAM, and start. The wizard creates a **sparse**
   blank virtual disk (a 32 GiB disk starts at ~0 bytes of real storage),
   imports the ISO into your browser's OPFS, and boots the machine with both
   disks mounted (CD-first). The genuine Windows setup runs inside the
   emulator — nothing is simulated. The session survives refreshes (every
   guest write lands in a persistent copy-on-write overlay), and the wizard's
   disk probe reads real guest progress (blank → partitioned → bootable)
   through that overlay. Expect hours, not minutes, at interpreter speed.
4. **Disks** — the manual disk manager: create a blank disk, import a raw
   image, or export/delete existing disks. These live in your browser's OPFS
   and are shared with the embedded host's Disk Manager.
5. **Settings** — guest RAM (2 GiB recommended), VRAM, machine runtime, log
   level, boot disk. These become locked overrides on the embedded host.
6. **Start Windows 7** — opens the isolated emulator page with the real
   machine. The host's own panels own the run loop (start/pause the machine
   there); Cloudex-OS provides page-level controls (fullscreen, restart,
   keyboard capture, standalone window).

### Where does a Windows 7 disk come from?

Windows 7 is not included and cannot be downloaded here. Two honest paths:

- **Install in the browser** (recommended, wizard above): a genuine
  installation from your own ISO onto a disk Cloudex-OS creates — see
  [docs/WINDOWS7_BROWSER_BOOT_REPORT.md](WINDOWS7_BROWSER_BOOT_REPORT.md)
  for exactly what is verified and what is not.
- **Bring an existing disk image** you own (raw/flat images import directly;
  `cloudex-disk` in `crates/cloudex-storage` converts and inspects them
  offline). Aero's native runner + `guest-tools` can also install Windows 7
  into a raw image outside the browser, mirroring how the Aero authors
  produced their verified native desktop.

Both paths require your own Windows 7 license.

## 5. Verification runs

```bash
pnpm verify                     # everything below, in order
pnpm test:crates                # cloudex-storage + cloudex-browser-bridge
pnpm test:crates:emulator       # native boot-smoke through aero_machine::Machine
pnpm test:web                   # vitest (disk store, ISO parser, settings)
bash infrastructure/windows7/build/verify-aero.sh
                                # Playwright: the real machine boots in Chromium
                                # and renders a non-black VGA scanout
```

The last one is the "genuine emulator in a real browser" proof: it boots the
WASM machine through BIOS and a boot sector and asserts pixels on a canvas.
It requires the emulator build (it builds the WASM core automatically if
missing).

**Results from the milestone build (2026-12-30, sandbox: 2 vCPU / 8 GiB):**
recorded verbatim in the repository README under "Verification results".

## 6. Deploying to Vercel

The repo is Vercel-ready, but the **Root Directory setting must be the repo
root** — this is the one setting that breaks deployments:

1. Push to GitHub.
2. In Vercel: **Add New… → Project → Import** the `Cloudex` repo.
3. Configure the project exactly like this:
   - **Framework Preset: Other** (important — do **not** pick "Vite". This
     repo is a pnpm monorepo whose Vite app lives in `apps/web`; picking the
     Vite preset makes Vercel pre-fill **Root Directory: `apps/web`**, which
     restricts the build workspace to that subdirectory. The build command
     then runs from `apps/web`, cannot find
     `./infrastructure/windows7/build/build-emulator.sh`, and fails with
     `BUILD_UTILS_SPAWN_127` — "No such file or directory".)
   - **Root Directory: leave empty** (repo root).
   - Build Command: `bash ./infrastructure/windows7/build/build-emulator.sh`
     (already in `vercel.json`).
   - Output Directory: `apps/web/dist`.
   - Install Command: leave default (pnpm 11.5 is detected via the root
     `packageManager` field; the build script also installs what it needs).
   - Node.js Version: 24.x (also pinned via `engines.node` in the root
     `package.json`).
4. Environment variables: add your `VITE_FIREBASE_*` values (from
   `apps/web/.env.example`) if you want authentication.
5. Deploy. The first build installs Rust (~2 min) and compiles the WASM core
   (~10–20 min on Vercel builders); subsequent builds are faster if you enable
   caching for `~/.cargo` and `infrastructure/windows7/aero/target`.

**Git submodules: Vercel does not initialize them.** The build script handles
this itself — if `infrastructure/windows7/aero` is empty it runs
`git submodule update --init --recursive`, and when git metadata is
unavailable it fetches the exact pinned Aero commit as a tarball from GitHub
(the pin is drift-checked against the repo gitlink). Nothing Aero is ever
committed to this repository. If a future pin fails to fetch, note the
submodule is configured shallow (`shallow = true` in `.gitmodules`); remove
the `shallow` flag and re-add it.

Vercel's build image includes the C toolchain Node packages expect, and the
wasm32 target needs no system linker. If the build ever outgrows your plan's
limits, build locally (`pnpm build`) and deploy the output with
`vercel deploy apps/web/dist --prebuilt`.

## 7. Legal notes

- No Microsoft software, ISOs, activation keys or disk images are committed to
  this repository, and none ever should be (`.gitignore` enforces the common
  image extensions; the scripts refuse to embed them).
- Aero is referenced as a pinned submodule and currently carries no upstream
  license; do not redistribute its source or build artifacts. Everything it
  produces stays a local/build-time product.
- Windows is a Microsoft trademark; Cloudex-OS is not affiliated with or
  endorsed by Microsoft.

## 8. Troubleshooting

| Symptom | Fix |
|---|---|
| Vercel: `BUILD_UTILS_SPAWN_127 … build-emulator.sh: No such file or directory` | the Vercel project's **Root Directory is set to a subdirectory** (typically `apps/web`, pre-filled by the Vite preset) — set it to the repo root / leave it empty and use Framework Preset **Other** (see § 6) |
| `wasm32-unknown-unknown target not found in sysroot` (wasm-pack, e.g. on CI images with a system Rust) | fixed by the repo-root `rust-toolchain.toml` (pins Rust 1.92.0 **with** the wasm32 target for every build under this repo). If you build with a non-rustup system Rust that lacks the target, the build script installs its own rustup-managed toolchain; do not copy a rust-std built for a different rustc version into a sysroot |
| `Start Windows 7` disabled, "emulator not built" | run `pnpm build` (needs Rust; see § 0) |
| Emulator page: "NOT isolated" warning | the `/emulator.html` and `/win7/**` COOP/COEP headers are missing — check `vercel.json` was deployed, or use `pnpm -C apps/web preview` locally |
| `wasm-pack not found` | `cargo install wasm-pack`, or run the full `pnpm build` (uses Aero's devDependency copy) |
| `rustup` installs an old toolchain | Aero pins 1.92.0 via `rust-toolchain.toml`; ensure rustup ≥ 1.27 and let it auto-install |
| Playwright: browser executable missing | `npx playwright install chromium` inside the submodule |
| OPFS unavailable | use a modern desktop Chromium/Firefox; the launcher's environment panel will flag it |
| Disk disappeared | browser storage was evicted or cleared — export disks you care about (the launcher reminds you) |
