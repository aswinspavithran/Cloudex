#!/usr/bin/env bash
# Cloudex-OS — run the local verification gates (what was run before pushing).
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPO_ROOT"

echo "==> [1/4] Rust crates (cloudex-storage, cloudex-browser-bridge)"
(cd crates && cargo test --workspace)

echo "==> [2/4] Rust emulator integration crate (requires the Aero submodule)"
(cd crates/cloudex-emulator && cargo test)

echo "==> [3/4] Web typecheck + unit tests"
pnpm install --frozen-lockfile >/dev/null
pnpm -C apps/web typecheck
pnpm -C apps/web test

echo "==> [4/4] Production build (emulator + web)"
bash infrastructure/windows7/build/build-emulator.sh

echo "All gates passed."
