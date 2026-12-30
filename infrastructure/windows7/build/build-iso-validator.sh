#!/usr/bin/env bash
# Build the Cloudex ISO-validator WASM module (crates/cloudex-browser-bridge)
# into apps/web/public/wasm/cloudex-bridge/ so the launcher can use the Rust
# validator in the browser. The artifact is a build product and is never
# committed to git (see .gitignore); without it the launcher automatically
# falls back to the equivalent TypeScript validator.
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
CRATE="$REPO_ROOT/crates/cloudex-browser-bridge"
OUT_DIR="$REPO_ROOT/apps/web/public/wasm/cloudex-bridge"

log() { printf '\033[1;36m[cloudex]\033[0m %s\n' "$*"; }
die() { printf '\033[1;31m[cloudex] ERROR:\033[0m %s\n' "$*" >&2; exit 1; }

command -v cargo >/dev/null 2>&1 \
  || die "cargo not found — install Rust (https://rustup.rs) to build the WASM validator"

command -v wasm-pack >/dev/null 2>&1 \
  || die "wasm-pack not found — install with: cargo install wasm-pack (or use the Aero devDependency)"

log "building cloudex-browser-bridge (wasm32-unknown-unknown)"
rm -rf "$OUT_DIR"
mkdir -p "$OUT_DIR"

wasm-pack build \
  --target web \
  --release \
  --out-dir "$OUT_DIR" \
  --out-name cloudex_iso_validator \
  "$CRATE"

log "validator written to $OUT_DIR"
