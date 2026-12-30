#!/usr/bin/env bash
# Cloudex-OS — one-time development setup.
#
# Initializes the Aero git submodule, installs JS dependencies and verifies
# that the toolchain prerequisites are present. Safe to re-run.
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPO_ROOT"

echo "==> Cloudex-OS setup"

# 1. Git submodule (the Aero Windows 7 emulator — source pointer only).
if [ ! -f "infrastructure/windows7/aero/Cargo.toml" ]; then
  echo "==> Initializing Aero submodule (infrastructure/windows7/aero)"
  git submodule update --init --recursive
else
  echo "==> Aero submodule present"
fi

# 1b. Carry upstream Aero patches (see infrastructure/windows7/patches/).
#     The submodule is a pinned pointer; fixes live here as patch files and
#     are (re-)applied on every setup so the working tree carries them.
AERO_DIR="infrastructure/windows7/aero"
PATCH_DIR="infrastructure/windows7/patches"
if compgen -G "$PATCH_DIR/*.patch" > /dev/null; then
  echo "==> Applying carried Aero patches"
  for patch in "$PATCH_DIR"/*.patch; do
    name="$(basename "$patch")"
    if git -C "$AERO_DIR" apply --check "$REPO_ROOT/$patch" 2>/dev/null; then
      git -C "$AERO_DIR" apply "$REPO_ROOT/$patch"
      echo "    applied: $name"
    elif git -C "$AERO_DIR" apply --reverse --check "$REPO_ROOT/$patch" 2>/dev/null; then
      echo "    already applied: $name"
    else
      echo "ERROR: patch $name does not apply to the pinned Aero commit." >&2
      exit 1
    fi
  done
else
  echo "==> No carried Aero patches"
fi

# 2. Node >= 24 < 25 and pnpm 11.5.
node_major="$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)"
if [ "$node_major" -lt 24 ] || [ "$node_major" -ge 25 ]; then
  echo "ERROR: Node >=24 <25 is required (found $(node -v 2>/dev/null || echo none))." >&2
  exit 1
fi
if ! command -v pnpm >/dev/null 2>&1 || [[ "$(pnpm --version)" != 11.* ]]; then
  echo "==> Installing pnpm 11.5.0"
  npm install -g pnpm@11.5.0
fi

# 3. Install workspace dependencies.
echo "==> pnpm install"
pnpm install --frozen-lockfile

# 4. Rust toolchain (only needed to build the emulator WASM and the Rust crates).
if ! command -v cargo >/dev/null 2>&1; then
  echo "NOTE: cargo not found. Rust is only required to build the emulator"
  echo "      (infrastructure/windows7/build/build-emulator.sh) and the crates/."
  echo "      Install with: https://rustup.rs  (rust-toolchain is pinned by Aero)"
else
  echo "==> cargo: $(cargo --version 2>/dev/null || echo 'present (version pinned by rust-toolchain.toml)')"
fi

echo
echo "Setup complete."
echo "  Dev server (frontend only):   pnpm dev"
echo "  Full emulator build:         pnpm build   (requires Rust; see docs/EMULATOR_SETUP.md)"
echo "  Run the test suites:         pnpm verify"
