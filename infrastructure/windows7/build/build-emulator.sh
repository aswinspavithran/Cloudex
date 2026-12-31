#!/usr/bin/env bash
# Cloudex-OS — full emulator + web build.
#
# Builds, in order:
#   1. the Aero emulator WASM machine core (from the pinned submodule),
#   2. the Aero browser host app (bring-up shell) under /win7/,
#   3. the Cloudex ISO-validator WASM (crates/cloudex-browser-bridge),
#   4. the Cloudex-OS web app (this repo).
#
# Everything runs locally; nothing is uploaded anywhere. On Vercel this same
# script is the project build command (see vercel.json).
#
# Environment overrides:
#   CLOUDEX_WASM_PACKAGES   comma list passed to Aero's build_wasm.mjs
#                           (default: core — the canonical machine runtime;
#                            use "core,gpu,d3d11" to also build the WebGPU
#                            translation packages)
#   CLOUDEX_SKIP_AERO=1     skip steps 1–2 (frontend-only build)
#   CLOUDEX_SKIP_WEB=1      (or --skip-web) skip step 4
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
AERO_DIR="$REPO_ROOT/infrastructure/windows7/aero"
WEB_DIR="$REPO_ROOT/apps/web"

SKIP_WEB=0
[[ "${1:-}" == "--skip-web" ]] && SKIP_WEB=1
WASM_PACKAGES="${CLOUDEX_WASM_PACKAGES:-core}"

log() { printf '\033[1;36m[cloudex]\033[0m %s\n' "$*"; }
die() { printf '\033[1;31m[cloudex] ERROR:\033[0m %s\n' "$*" >&2; exit 1; }

# ---------------------------------------------------------------------------
# 0. Prerequisites
# ---------------------------------------------------------------------------

# 0a. Aero source (pinned git submodule at infrastructure/windows7/aero).
#
#     Vercel does NOT initialize git submodules, so this script bootstraps the
#     pinned source itself: first via `git submodule update --init --recursive`
#     (works whenever the checkout carries .git metadata — local clones and
#     Vercel's build image), and — if that is unavailable — by fetching the
#     exact pinned commit as a tarball from GitHub. Either way the source tree
#     ends up at the pinned commit and nothing Aero is committed to this repo.
AERO_PIN="a9c285941109cd85ac858a4bcd255fa5e6e15389" # keep in sync with the submodule gitlink
if [[ ! -f "$AERO_DIR/Cargo.toml" ]]; then
  log "Aero source missing — bootstrapping the pinned submodule"
  if git -C "$REPO_ROOT" submodule update --init --recursive >/dev/null 2>&1 \
     && [[ -f "$AERO_DIR/Cargo.toml" ]]; then
    log "Aero submodule cloned via git"
  else
    log "git submodule init unavailable — fetching the pinned Aero tarball"
    command -v curl >/dev/null || die "curl is required to fetch the Aero source"
    rm -rf "$AERO_DIR"
    mkdir -p "$AERO_DIR"
    curl -fsSL --retry 3 --retry-delay 2 \
      "https://codeload.github.com/wilsonzlin/aero/tar.gz/$AERO_PIN" \
      | tar -xzf - -C "$AERO_DIR" --strip-components=1
    [[ -f "$AERO_DIR/Cargo.toml" ]] \
      || die "failed to fetch the Aero source (pin $AERO_PIN) from GitHub"
    log "Aero source fetched from the pinned tarball"
  fi
fi

# Guard against pin drift: if git metadata is available, the submodule gitlink
# and the pinned SHA used for the tarball fallback must agree.
if [[ -d "$REPO_ROOT/.git" ]]; then
  gitlink="$(git -C "$REPO_ROOT" ls-tree HEAD infrastructure/windows7/aero | awk '{print $3}')"
  if [[ -n "$gitlink" && "$gitlink" != "$AERO_PIN" ]]; then
    die "Aero pin drift: gitlink=$gitlink but AERO_PIN=$AERO_PIN. Update AERO_PIN in build-emulator.sh (and re-verify the carried patches)."
  fi
fi

# 0b. Carried Aero patches (infrastructure/windows7/patches/). Product-code
#     patches (e.g. 0002 bringup mount hints, 0003 OPFS backend probe) are part
#     of the host build, so apply them here too — not only in scripts/setup.sh.
#     Idempotent: skips already-applied. `git apply` also works on a tarball
#     checkout (no .git inside the Aero tree) — patches are plain file diffs.
PATCH_DIR="$REPO_ROOT/infrastructure/windows7/patches"
if compgen -G "$PATCH_DIR/*.patch" > /dev/null; then
  for patch in "$PATCH_DIR"/*.patch; do
    name="$(basename "$patch")"
    if git -C "$AERO_DIR" apply --check "$patch" 2>/dev/null; then
      git -C "$AERO_DIR" apply "$patch"
      log "carried patch applied: $name"
    elif git -C "$AERO_DIR" apply --reverse --check "$patch" 2>/dev/null; then
      log "carried patch already applied: $name"
    else
      die "carried patch $name does not apply to the pinned Aero commit"
    fi
  done
else
  log "no carried Aero patches"
fi

command -v node >/dev/null || die "node is required (>=24 <25)."
node -e 'const v=process.versions.node.split(".")[0]; if (v<24||v>=25){process.exit(1)}' \
  || die "Node >=24 <25 required (found $(node -v))."
if ! command -v pnpm >/dev/null 2>&1 || [[ "$(pnpm --version)" != 11.* ]]; then
  log "installing pnpm 11.5.0"
  npm install -g pnpm@11.5.0
fi

ensure_rust() {
  if ! command -v cargo >/dev/null 2>&1; then
    log "installing Rust (rustup, minimal profile)"
    curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs \
      | sh -s -- -y --profile minimal --default-toolchain 1.92.0 \
          --target wasm32-unknown-unknown
    export PATH="$HOME/.cargo/bin:$PATH"
    command -v cargo >/dev/null || die "cargo still missing after rustup install"
  fi
  # The Aero repo pins the toolchain via rust-toolchain.toml; make sure the
  # pinned toolchain + wasm32 target exist (idempotent, no-op when present).
  rustup toolchain install 1.92.0 --profile minimal --target wasm32-unknown-unknown >/dev/null 2>&1 || true
}

if [[ "${CLOUDEX_SKIP_AERO:-0}" != "1" ]]; then
  ensure_rust

  # -------------------------------------------------------------------------
  # 1. Aero dependencies + emulator WASM core
  # -------------------------------------------------------------------------
  log "Aero: pnpm install (frozen lockfile)"
  (cd "$AERO_DIR" && pnpm install --frozen-lockfile)

  log "Aero: building WASM package(s): $WASM_PACKAGES"
  (cd "$AERO_DIR" \
    && PATH="$AERO_DIR/node_modules/.bin:$PATH" \
      node apps/web/scripts/build_wasm.mjs single --packages "$WASM_PACKAGES")

  # -------------------------------------------------------------------------
  # 2. Aero browser host app, served under /win7/
  #    (the root harness config is the one that builds the bring-up shell)
  # -------------------------------------------------------------------------
  log "Aero: building the browser host app (base /win7/)"
  (cd "$AERO_DIR" && ./node_modules/.bin/vite build --config vite.harness.config.ts --base=/win7/)

  [[ -f "$AERO_DIR/dist/apps/web/bringup.html" ]] \
    || die "Aero host build did not produce dist/apps/web/bringup.html"

  log "copying the host app into apps/web/public/win7/"
  rm -rf "$WEB_DIR/public/win7"
  mkdir -p "$WEB_DIR/public/win7"
  cp -r "$AERO_DIR/dist/apps/web/." "$WEB_DIR/public/win7/"
  cp -r "$AERO_DIR/dist/assets" "$WEB_DIR/public/win7/assets"
  for extra in aero.version.json js _shared wasm-jit-csp; do
    if [[ -e "$AERO_DIR/dist/$extra" ]]; then
      cp -r "$AERO_DIR/dist/$extra" "$WEB_DIR/public/win7/$extra"
    fi
  done
else
  log "skipping the Aero emulator build (CLOUDEX_SKIP_AERO=1)"
fi

# ---------------------------------------------------------------------------
# 3. Cloudex ISO-validator WASM (crates/cloudex-browser-bridge)
# ---------------------------------------------------------------------------
if [[ "${CLOUDEX_SKIP_VALIDATOR:-0}" != "1" ]]; then
  bash "$REPO_ROOT/infrastructure/windows7/build/build-iso-validator.sh"
fi

# ---------------------------------------------------------------------------
# 4. Cloudex-OS web app
# ---------------------------------------------------------------------------
if [[ "$SKIP_WEB" == "1" ]]; then
  log "skipping the web build (--skip-web)"
else
  log "Cloudex-OS: pnpm install (workspace)"
  (cd "$REPO_ROOT" && pnpm install --frozen-lockfile)

  log "Cloudex-OS: typecheck + production build"
  (cd "$WEB_DIR" && pnpm typecheck && pnpm build)

  log "build complete: $WEB_DIR/dist"
  if [[ -f "$WEB_DIR/dist/win7/bringup.html" ]]; then
    log "emulator host is bundled at /win7/ ✓"
  else
    log "NOTE: /win7/bringup.html missing from the output — the emulator build was skipped or failed."
  fi
fi
