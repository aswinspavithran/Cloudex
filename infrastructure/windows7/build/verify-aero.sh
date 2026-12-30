#!/usr/bin/env bash
# Run the genuine-browser verification for the embedded Aero host:
# the canonical-machine VGA Playwright spec. It boots the real WASM machine
# in a real Chromium, drives it through BIOS → boot sector → VGA scanout and
# asserts non-black pixels on the canvas — the strongest automated proof we
# have that the emulator genuinely runs in a browser.
#
# Usage: bash infrastructure/windows7/build/verify-aero.sh [spec...]
#        (defaults to the four canonical machine VGA specs)
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
AERO_DIR="$REPO_ROOT/infrastructure/windows7/aero"

if [[ ! -f "$AERO_DIR/Cargo.toml" ]]; then
  echo "Aero submodule missing — run: git submodule update --init --recursive" >&2
  exit 1
fi

if [[ ! -f "$AERO_DIR/apps/web/src/wasm/pkg-single/aero_wasm_bg.wasm" ]] \
  && [[ ! -f "$AERO_DIR/apps/web/src/wasm/pkg-threaded/aero_wasm_bg.wasm" ]]; then
  echo "Emulator WASM bundle missing — building it first." >&2
  (cd "$AERO_DIR" && pnpm install --frozen-lockfile \
    && PATH="$AERO_DIR/node_modules/.bin:$PATH" \
       node apps/web/scripts/build_wasm.mjs single --packages core)
fi

SPECS=("$@")
if [[ ${#SPECS[@]} -eq 0 ]]; then
  SPECS=(
    "tests/e2e/canonical_machine_vga_panel.spec.ts"
    "tests/e2e/canonical_machine_vga_panel_vbe_mode.spec.ts"
    "tests/e2e/canonical_machine_vga_worker_panel.spec.ts"
    "tests/e2e/canonical_machine_vga_worker_panel_vbe_resize.spec.ts"
  )
fi

cd "$AERO_DIR"
exec ./node_modules/.bin/playwright test "${SPECS[@]}"
