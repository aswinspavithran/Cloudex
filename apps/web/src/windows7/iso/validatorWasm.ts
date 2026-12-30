/**
 * Loader for the Rust→WASM ISO validator (crates/cloudex-browser-bridge).
 *
 * The WASM bundle is produced by `infrastructure/windows7/build/build-iso-validator.sh`
 * into `public/wasm/cloudex-bridge/` and is NOT committed to git — it is a
 * build artifact. When it has not been built (frontend-only development),
 * this loader returns null and the launcher falls back to the pure-TypeScript
 * validator in `iso.ts`, which implements the same checks.
 */

export interface ParsedPvd {
  found: boolean;
  error: string;
  volumeLabel: string;
  volumeBlocks: number;
  blockSize: number;
  rootDirLba: number;
  rootDirLen: number;
  hasElTorito: boolean;
  elToritoCatalogLba: number;
}

export interface ParsedDirEntry {
  found: boolean;
  lba: number;
  len: number;
  isDir: boolean;
}

export interface ParsedBootCatalog {
  ok: boolean;
  error: string;
  bootable: boolean;
  platformId: number;
  mediaType: number;
  loadSegment: number;
  sectorCount: number;
  loadLba: number;
}

interface ValidatorModule {
  default(init?: unknown): Promise<unknown>;
  parse_pvd(bytes: Uint8Array): ParsedPvd;
  find_dir_entry(dirBytes: Uint8Array, name: string): ParsedDirEntry;
  parse_boot_catalog(bytes: Uint8Array): ParsedBootCatalog;
  bridge_version(): string;
}

const MODULE_URL = "/wasm/cloudex-bridge/cloudex_iso_validator.js";

let modulePromise: Promise<ValidatorModule | null> | null = null;

export function loadValidatorWasm(): Promise<ValidatorModule | null> {
  if (!modulePromise) {
    modulePromise = (async () => {
      try {
        // Runtime import of a static public asset; deliberately not resolved
        // by the bundler so the artifact can be present or absent.
        const mod = (await import(/* @vite-ignore */ MODULE_URL)) as ValidatorModule;
        await mod.default();
        return mod;
      } catch (err) {
        console.info(
          "[cloudex] Rust WASM ISO validator not available — using the TypeScript validator.",
          err,
        );
        return null;
      }
    })();
  }
  return modulePromise;
}
