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

export interface ParsedUdfAnchor {
  found: boolean;
  error: string;
  vdsLba: number;
  vdsLen: number;
}

export interface ParsedUdfVolume {
  ok: boolean;
  error: string;
  logicalBlockSize: number;
  fsdLba: number;
  fsdPartition: number;
  partitionStart: number;
  partitionMaps: number;
}

export interface ParsedUdfFsd {
  ok: boolean;
  error: string;
  rootLba: number;
  rootPartition: number;
}

export interface ParsedUdfFileEntry {
  ok: boolean;
  error: string;
  isDir: boolean;
  infoLen: number;
  /** 0 = short_ad, 1 = long_ad, 3 = embedded. */
  adType: number;
  extents: Array<{ len: number; lba: number }>;
  embedded: Uint8Array;
}

export interface ParsedUdfDirEntry {
  found: boolean;
  lba: number;
  partition: number;
  isDir: boolean;
}

/**
 * The raw wasm-bindgen surface: getters keep their Rust names
 * (snake_case) and u64 fields come back as BigInt. The iso.ts adapter
 * normalises these into the camelCase `Parsed*` shapes above — see
 * cloudex_iso_validator.d.ts for the generated truth.
 */
interface WasmPvdInfo {
  readonly found: boolean;
  readonly error: string;
  readonly volume_label: string;
  readonly volume_blocks: number;
  readonly block_size: number;
  readonly root_dir_lba: number;
  readonly root_dir_len: bigint;
  readonly has_el_torito: boolean;
  readonly el_torito_catalog_lba: number;
}

interface WasmDirEntry {
  readonly found: boolean;
  readonly lba: number;
  readonly len: bigint;
  readonly is_dir: boolean;
}

interface WasmBootCatalog {
  readonly ok: boolean;
  readonly error: string;
  readonly bootable: boolean;
  readonly platform_id: number;
  readonly media_type: number;
  readonly load_segment: number;
  readonly sector_count: number;
  readonly load_lba: number;
}

interface WasmUdfAnchor {
  readonly found: boolean;
  readonly error: string;
  readonly vds_lba: number;
  readonly vds_len: number;
}

interface WasmUdfVolume {
  readonly ok: boolean;
  readonly error: string;
  readonly logical_block_size: number;
  readonly fsd_lba: number;
  readonly fsd_partition: number;
  readonly partition_start: number;
  readonly partition_maps: number;
}

interface WasmUdfFsd {
  readonly ok: boolean;
  readonly error: string;
  readonly root_lba: number;
  readonly root_partition: number;
}

interface WasmUdfFileEntry {
  readonly ok: boolean;
  readonly error: string;
  readonly is_dir: boolean;
  readonly info_len: bigint;
  readonly ad_type: number;
  readonly extent_count: number;
  extent_len(i: number): number;
  extent_lba(i: number): number;
  readonly embedded_len: number;
  embedded_bytes(): Uint8Array;
}

interface WasmUdfDirEntry {
  readonly found: boolean;
  readonly lba: number;
  readonly partition: number;
  readonly is_dir: boolean;
}

interface ValidatorModule {
  default(init?: unknown): Promise<unknown>;
  parse_pvd(bytes: Uint8Array): WasmPvdInfo;
  find_dir_entry(dirBytes: Uint8Array, name: string, sectorSize: number): WasmDirEntry;
  parse_boot_catalog(bytes: Uint8Array): WasmBootCatalog;
  parse_udf_anchor(sector: Uint8Array): WasmUdfAnchor;
  parse_udf_volume_descriptors(vdsBytes: Uint8Array): WasmUdfVolume;
  parse_udf_fsd(bytes: Uint8Array): WasmUdfFsd;
  parse_udf_file_entry(bytes: Uint8Array): WasmUdfFileEntry;
  find_udf_entry(dirBytes: Uint8Array, name: string): WasmUdfDirEntry;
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
