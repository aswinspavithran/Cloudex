# Browser Compatibility

How Cloudex-OS reconciles three needs that normally fight each other:

1. the emulator wants **cross-origin isolation** (COOP/COEP) for
   `SharedArrayBuffer` across its Web Workers,
2. Firebase authentication wants **no COOP** — `signInWithPopup` opens a
   cross-origin popup and talks back through `window.opener`, which
   `Cross-Origin-Opener-Policy: same-origin` severs,
3. the rest of the site wants ordinary embeddable third-party resources.

## The resolution: isolation is per-document, and we scope it

| Path | Headers | Why |
|---|---|---|
| `/` (SPA shell, sign-in, launcher) | none of the isolation headers | Firebase popups keep working; third-party resources unaffected |
| `/emulator.html` | `COOP: same-origin`, `COEP: require-corp` | the dedicated emulator page; loads only same-origin assets |
| `/win7/**` (the embedded Aero host) | `COOP: same-origin`, `COEP: require-corp`, `CORP: same-origin` | the host's workers need `SharedArrayBuffer`; all its assets are same-origin |
| `/wasm/**` (Cloudex validator) | `COEP: require-corp` | loaded by the launcher, which is not isolated; harmless either way |

Declared once in `vercel.json` (repo root); mirrored for local development by
the `scopedCrossOriginIsolation` plugin in `apps/web/vite.config.ts`.

**Why an iframe works:** the emulator page embeds the host in a *same-origin*
iframe. Same-origin documents with matching COOP share a browsing-context
group, so the top-level page's isolation extends into the iframe and the
host's workers get a properly isolated `crossOriginIsolated` context. The
emulator page verifies this at runtime and shows a warning if it is ever
false.

**Why the SPA is not isolated:** COOP: same-origin severs `window.opener` for
cross-origin popups, which is exactly how Firebase's Google sign-in returns
its result. Isolating the whole app would silently break sign-in. The
trade-off is deliberate and local to the emulator page, which loads no
third-party resources at all (no Firebase there, by design).

## Feature matrix (per browser)

| Feature | Chrome/Edge ≥ 102 (desktop) | Firefox ≥ 111 | Safari |
|---|---|---|---|
| OPFS (`navigator.storage.getDirectory`) | ✅ | ✅ | ⚠️ partial (16.4+ behind the same API surface; verify on target) |
| OPFS sync access handles (fast disk I/O in workers) | ✅ | ✅ | ❌ (the host falls back to async storage) |
| SharedArrayBuffer (needs isolation, which we scope) | ✅ | ✅ | ✅ (15.2+; older needed the developer flag) |
| WebGPU (accelerated D3D translation) | ✅ (113+, default on) | ❌ (behind a flag) | ⚠️ (recent TP/stable only) |
| WASM SIMD / bulk-memory | ✅ | ✅ | ✅ |
| Module Web Workers (`new Worker(url, {type:'module'})`) | ✅ | ✅ (114+) | ✅ (15+) |
| AudioWorklet | ✅ | ✅ | ✅ |

Practical guidance:

- **Best experience: desktop Chrome or Edge** — everything above is on.
- **Firefox:** the emulator runs (machine, VGA, disks). WebGPU is absent, so
  the accelerated graphics path is unavailable; VGA/VBE output is used.
- **Safari:** OPFS/SAB support varies by version; treat it as unsupported
  until you have verified it. The launcher's environment panel tells the user
  exactly what is missing.
- **Mobile:** a Windows 7 desktop needs a keyboard, a mouse and ~2 GiB guest
  RAM; mobile browsers also enforce stricter storage eviction. Not supported;
  the launcher shows the environment report instead of pretending.

## Storage, quota and persistence

- Virtual disks live in **OPFS** (`images/`), shared between the Cloudex
  launcher and the embedded Aero Disk Manager. The host also keeps an
  IndexedDB fallback for storage that predates OPFS.
- Quota is browser-managed (usually a share of free disk space; Chrome allows
  requesting more). The launcher shows live usage and warns above 85%.
- Browsers may evict origin storage under pressure unless it is marked
  persistent — the launcher calls `navigator.storage.persist()`; grant it if
  asked.
- **Export anything you care about.** A cleared browser profile deletes your
  virtual disks. Export → keep a `.raw` copy (it can be re-imported anywhere).

## Recovery after a refresh

- The emulator page reloads the host with the same locked URL overrides
  (settings come from `localStorage`), so the machine comes back with the same
  RAM/disk configuration.
- Guest state itself is not checkpointed by Cloudex-OS in this milestone —
  the Aero host's own snapshot machinery (STATE_SAVE flow) is the upstream
  piece that provides it; wiring it into a one-click "Save VM state" is future
  work and will be reported when it actually works, not before.

## Security headers summary (as deployed)

- `X-Content-Type-Options: nosniff` — everywhere.
- `Referrer-Policy: strict-origin-when-cross-origin` — everywhere.
- `X-Frame-Options: SAMEORIGIN` — everywhere (the emulator embeds same-origin
  content only).
- `Cross-Origin-Opener-Policy` / `Cross-Origin-Embedder-Policy` — only on the
  paths listed above.
- No CSP is imposed on the whole site yet, because the embedded host's own
  CSP matrix (upstream) is stricter than anything we would hand-roll here;
  adopting it verbatim is tracked as future work. Aero's harness itself ships
  CSP headers for its preview server (`vite.harness.config.ts` upstream) —
  see BROWSER_COMPATIBILITY history before tightening ours independently.
