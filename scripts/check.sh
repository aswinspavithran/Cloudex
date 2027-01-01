#!/usr/bin/env bash
# Cloudex-OS — run the local verification gates (what was run before pushing).
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPO_ROOT"

echo "==> [1/4] Rust crates (cloudex-storage, cloudex-browser-bridge)"
(cd crates && cargo test --workspace)

echo "==> [2/4] Rust emulator integration crate (requires the Aero submodule)"
(cd crates/cloudex-emulator && cargo test)

echo "==> [3/6] Web typecheck + unit tests"
pnpm install --frozen-lockfile >/dev/null
pnpm -C apps/web typecheck
pnpm -C apps/web test

echo "==> [4/6] API functions: real-handler runtime tests"
node scripts/test_api_runtime.mjs

echo "==> [5/6] API functions: real @vercel/node builder compile (deploy-time parity)"
node scripts/verify_api_functions.mjs

echo "==> [6/6] Production build (emulator + web)"
bash infrastructure/windows7/build/build-emulator.sh

echo "All gates passed."
