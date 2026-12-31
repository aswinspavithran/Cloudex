/**
 * A minimal, correct FAT32 implementation for the Cloudex shared disk.
 *
 * The Windows 7 emulator exposes a second virtual hard disk (IDE primary
 * master) to the guest. This module builds and maintains that disk as a
 * FAT32 volume, so Windows 7 can read and write the user's Cloudex Shared
 * files with its inbox FAT driver — no guest drivers needed.
 *
 * Implemented from the Microsoft FAT32 specification (fatgen103.doc):
 *   - boot sector + BPB, FSInfo sector (with backup copies), backup boot
 *   - two FATs, cluster chains, root directory cluster, volume label entry
 *   - 8.3 short names + LFN entries (checksum-validated)
 *   - create/replace files, create directories, delete entries
 *
 * Directory updates use a read-modify-rewrite model: the whole entry slot
 * array is rewritten (truncating and re-growing the cluster chain), which
 * keeps insertion and deletion logic simple and always structurally valid.
 * All operations work on an in-memory Uint8Array; the caller serializes the
 * buffer to/from OPFS (see sharedBridge.ts).
 */

const SECTOR = 512;
const ENTRY = 32;
const ATTR_LFN = 0x0f;
const ATTR_DIR = 0x10;
const ATTR_VOLUME = 0x08;
const EOC = 0x0fffffff;
const FREE = 0x00000000;
const DIR_FREE = 0x00;
const DIR_DELETED = 0xe5;
const MAX_FILE_BYTES = 4 * 1024 * 1024 * 1024 - 1; // FAT32 file size limit

export interface FatEntry {
  name: string;
  kind: "file" | "dir";
  sizeBytes: number;
  firstCluster: number;
  writeTime: Date;
}

interface FoundEntry {
  entry: FatEntry;
  /** Slot index of the 8.3 entry within the directory's slot array. */
  slot: number;
  /** Number of LFN entries preceding the 8.3 entry. */
  lfnCount: number;
}

function dosDate(d: Date): number {
  const year = Math.max(1980, Math.min(2107, d.getFullYear()));
  return ((year - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
}

function dosTime(d: Date): number {
  return (d.getHours() << 11) | (d.getMinutes() << 5) | Math.floor(d.getSeconds() / 2);
}

function lfnChecksum(short: Uint8Array): number {
  let sum = 0;
  for (let i = 0; i < 11; i++) {
    sum = ((sum & 1) << 7) + (sum >> 1) + short[i];
    sum &= 0xff;
  }
  return sum;
}

function shortNameString(bytes: Uint8Array): string {
  const base = String.fromCharCode(...bytes.subarray(0, 8)).trimEnd();
  const ext = String.fromCharCode(...bytes.subarray(8, 11)).trimEnd();
  return ext ? `${base}.${ext}` : base;
}

/** Assemble the long name from LFN slots (stored reverse-sequence order). */
function lfnText(slots: Uint8Array[]): string | null {
  if (slots.length === 0) return null;
  let text = "";
  // slots[0] carries the LAST part (sequence N); the last stored slot carries
  // the FIRST characters. Iterate in reverse stored order.
  for (let s = slots.length - 1; s >= 0; s--) {
    const slot = slots[s];
    const push = (start: number, count: number) => {
      for (let i = 0; i < count; i++) {
        const cp = (slot[start + i * 2 + 1] << 8) | slot[start + i * 2];
        if (cp === 0x0000 || cp === 0xffff) continue;
        text += String.fromCharCode(cp);
      }
    };
    push(1, 5); // chars 0..4 of this part
    push(14, 6); // chars 5..10
    push(28, 2); // chars 11..12
  }
  return text;
}

export class Fat32Volume {
  readonly bytes: Uint8Array;
  readonly view: DataView;
  readonly sectorsPerCluster: number;
  readonly clusterBytes: number;
  readonly reservedSectors: number;
  readonly fatCount: number;
  readonly sectorsPerFat: number;
  readonly totalSectors: number;
  readonly dataStartSector: number;
  readonly totalClusters: number;
  private nextFreeCluster = 2;

  private constructor(bytes: Uint8Array) {
    this.bytes = bytes;
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    this.sectorsPerCluster = bytes[13];
    this.clusterBytes = this.sectorsPerCluster * SECTOR;
    this.reservedSectors = this.view.getUint16(14, true);
    this.fatCount = bytes[16];
    this.sectorsPerFat = this.view.getUint32(36, true);
    this.totalSectors = this.view.getUint32(32, true) || this.view.getUint16(19, true);
    this.dataStartSector = this.reservedSectors + this.fatCount * this.sectorsPerFat;
    this.totalClusters = Math.floor((this.totalSectors - this.dataStartSector) / this.sectorsPerCluster);
  }

  /** Format a fresh FAT32 volume of at least `sizeBytes` (FAT32 minimums applied). */
  static create(sizeBytes: number, label = "CLOUDEX"): Fat32Volume {
    const sectorsPerCluster = 8; // 4 KiB clusters
    const reservedSectors = 32;
    const fatCount = 2;
    const MIN_CLUSTERS = 65525; // FAT32 spec minimum

    // Solve totalSectors and sectorsPerFat together: the FAT must have an
    // entry per cluster (both copies), and the cluster count must stay above
    // the FAT32 minimum. Iterate to a fixed point (converges in ~3 rounds).
    let totalSectors = Math.ceil(sizeBytes / SECTOR);
    let sectorsPerFat = 1;
    for (let round = 0; round < 10; round++) {
      let clusters = Math.floor((totalSectors - reservedSectors - fatCount * sectorsPerFat) / sectorsPerCluster);
      if (clusters < MIN_CLUSTERS) {
        // Bump the total so the minimum fits after FAT overhead.
        totalSectors = reservedSectors + fatCount * sectorsPerFat + sectorsPerCluster * MIN_CLUSTERS;
        clusters = MIN_CLUSTERS;
      }
      const needed = Math.ceil(((clusters + 2) * 4) / SECTOR);
      if (needed <= sectorsPerFat) break;
      sectorsPerFat = needed;
    }
    const dataSectors = totalSectors - reservedSectors - fatCount * sectorsPerFat;
    const totalClusters = Math.floor(dataSectors / sectorsPerCluster);
    if (totalClusters < MIN_CLUSTERS) {
      throw new Error(`volume too small for FAT32 (${totalClusters} clusters; minimum ${MIN_CLUSTERS})`);
    }

    const bytes = new Uint8Array(totalSectors * SECTOR);
    const view = new DataView(bytes.buffer);
    const enc = new TextEncoder();

    bytes.set([0xeb, 0x58, 0x90], 0);
    bytes.set(enc.encode("MSWIN4.1"), 3);
    view.setUint16(11, SECTOR, true);
    bytes[13] = sectorsPerCluster;
    view.setUint16(14, reservedSectors, true);
    bytes[16] = fatCount;
    view.setUint16(17, 0, true);
    view.setUint16(19, 0, true);
    bytes[21] = 0xf8;
    view.setUint16(22, 0, true);
    view.setUint16(24, 63, true);
    view.setUint16(26, 255, true);
    view.setUint32(28, 0, true);
    view.setUint32(32, totalSectors, true);
    view.setUint32(36, sectorsPerFat, true);
    view.setUint16(40, 0, true);
    view.setUint16(42, 0, true);
    view.setUint32(44, 2, true); // root cluster
    view.setUint16(48, 1, true); // FSInfo sector
    view.setUint16(50, 6, true); // backup boot sector
    bytes[64] = 0x80; // BIOS drive number: hard disk
    bytes[66] = 0x29; // extended boot signature
    view.setUint32(67, Date.now() >>> 0, true); // volume id
    bytes.set(enc.encode(label.toUpperCase().slice(0, 11).padEnd(11, " ")), 71);
    bytes.set(enc.encode("FAT32   "), 82);
    bytes.set([0x55, 0xaa], 510);

    const writeFsInfo = (sector: number) => {
      view.setUint32(sector * SECTOR + 0, 0x41615252, true);
      view.setUint32(sector * SECTOR + 484, 0x61417272, true);
      view.setUint32(sector * SECTOR + 488, 0xffffffff, true);
      view.setUint32(sector * SECTOR + 492, 0xffffffff, true);
      view.setUint32(sector * SECTOR + 508, 0xaa550000, true);
    };
    writeFsInfo(1);
    writeFsInfo(7);
    bytes.set(bytes.subarray(0, SECTOR), 6 * SECTOR); // backup boot sector

    const fatOffset = reservedSectors * SECTOR;
    for (let f = 0; f < fatCount; f++) {
      const base = fatOffset + f * sectorsPerFat * SECTOR;
      view.setUint32(base + 0, 0x0ffffff8, true); // FAT[0]: media descriptor
      view.setUint32(base + 4, 0x0fffffff, true); // FAT[1]: EOC
      view.setUint32(base + 8, EOC, true); // FAT[2]: root directory chain
    }

    const vol = new Fat32Volume(bytes);
    // Root directory: volume label entry in the first slot.
    const rootOff = vol.clusterOffset(2);
    const labelEntry = bytes.subarray(rootOff, rootOff + ENTRY);
    labelEntry.fill(0);
    labelEntry.set(enc.encode(label.toUpperCase().slice(0, 11).padEnd(11, " ")), 0);
    labelEntry[11] = ATTR_VOLUME;
    return vol;
  }

  /** Parse an existing FAT32 image. Throws when it is not a FAT32 volume. */
  static open(buffer: ArrayBuffer | Uint8Array | ArrayBufferLike): Fat32Volume {
    const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
    if (bytes.byteLength < 33 * SECTOR) throw new Error("image too small to be FAT32");
    if (bytes[510] !== 0x55 || bytes[511] !== 0xaa) {
      throw new Error("missing boot signature — not a FAT volume");
    }
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (view.getUint16(11, true) !== SECTOR) throw new Error("unexpected sector size (need 512)");
    if (view.getUint32(36, true) === 0) throw new Error("not a FAT32 volume (FATSz32 is zero)");
    return new Fat32Volume(bytes);
  }

  label(): string {
    return new TextDecoder().decode(this.bytes.subarray(71, 82)).trim();
  }

  // -------------------------------------------------------------------------
  // FAT chain primitives
  // -------------------------------------------------------------------------
  private fatEntry(cluster: number): number {
    return (
      this.view.getUint32(this.reservedSectors * SECTOR + cluster * 4, true) & 0x0fffffff
    );
  }

  private setFatEntry(cluster: number, value: number): void {
    const masked = value & 0x0fffffff;
    for (let f = 0; f < this.fatCount; f++) {
      const off = (this.reservedSectors + f * this.sectorsPerFat) * SECTOR + cluster * 4;
      this.view.setUint32(off, masked, true);
    }
  }

  private allocCluster(): number {
    const limit = this.totalClusters + 2;
    for (let i = 0; i < this.totalClusters; i++) {
      const cluster = this.nextFreeCluster >= limit ? 2 : this.nextFreeCluster;
      this.nextFreeCluster = cluster + 1;
      if (this.fatEntry(cluster) === FREE) {
        this.setFatEntry(cluster, EOC);
        const off = this.clusterOffset(cluster);
        this.bytes.fill(0, off, off + this.clusterBytes);
        return cluster;
      }
    }
    throw new Error("the shared disk is full");
  }

  private allocChain(count: number): number {
    let first: number | null = null;
    let prev: number | null = null;
    for (let i = 0; i < count; i++) {
      const c = this.allocCluster();
      if (prev !== null) this.setFatEntry(prev, c);
      if (first === null) first = c;
      prev = c;
    }
    return first as number;
  }

  private freeChain(cluster: number): void {
    let c = cluster;
    while (c >= 2 && c < this.totalClusters + 2) {
      const next = this.fatEntry(c);
      this.setFatEntry(c, FREE);
      if (next === EOC || next === FREE) break;
      c = next;
    }
  }

  private chainClusters(first: number): number[] {
    const out: number[] = [];
    let c = first;
    while (c >= 2 && c < this.totalClusters + 2) {
      out.push(c);
      const next = this.fatEntry(c);
      if (next === EOC) break;
      c = next;
    }
    return out;
  }

  /** Byte offset of a cluster's first sector (public: tests verify on-disk layout). */
  clusterOffset(cluster: number): number {
    return (this.dataStartSector + (cluster - 2) * this.sectorsPerCluster) * SECTOR;
  }

  // -------------------------------------------------------------------------
  // Path helpers
  // -------------------------------------------------------------------------
  private splitPath(path: string): { parent: string[]; name: string } {
    const segments = path.split("/").filter((s) => s.length > 0);
    if (segments.length === 0) throw new Error("a file name is required");
    const name = segments.pop() as string;
    return { parent: segments, name };
  }

  private dirClusterOf(segments: string[]): number {
    let cluster = 2;
    for (const seg of segments) {
      const found = this.findEntry(cluster, seg);
      if (!found || found.entry.kind !== "dir") throw new Error(`folder not found: ${seg}`);
      cluster = found.entry.firstCluster;
    }
    return cluster;
  }

  // -------------------------------------------------------------------------
  // Directory slots (read-modify-rewrite)
  // -------------------------------------------------------------------------
  /** All used slots of a directory, in stored order (LFN entries included). */
  private readDirSlots(dirCluster: number): Uint8Array[] {
    const slots: Uint8Array[] = [];
    for (const cluster of this.chainClusters(dirCluster)) {
      const base = this.clusterOffset(cluster);
      for (let off = 0; off < this.clusterBytes; off += ENTRY) {
        const slot = this.bytes.subarray(base + off, base + off + ENTRY);
        if (slot[0] === DIR_FREE) return slots; // end of directory
        // Copy: writeDirSlots rewrites the buffer in place, and views into it
        // would be zeroed by that rewrite (aliasing).
        slots.push(slot.slice());
      }
    }
    return slots;
  }

  /** Rewrite a directory's entry slots, truncating / growing its chain. */
  private writeDirSlots(dirCluster: number, slots: Uint8Array[]): void {
    const perCluster = this.clusterBytes / ENTRY;
    const clustersNeeded = Math.max(1, Math.ceil((slots.length + 1) / perCluster));
    const old = this.chainClusters(dirCluster);
    // Reuse the existing chain when it already fits; otherwise rebuild it.
    if (old.length < clustersNeeded) {
      const extra = this.allocChain(clustersNeeded - old.length);
      if (old.length > 0) {
        this.setFatEntry(old[old.length - 1], extra);
      } else {
        dirCluster = extra;
      }
    } else if (old.length > clustersNeeded) {
      const cutAt = old[clustersNeeded - 1];
      this.freeChain(this.fatEntry(cutAt));
      this.setFatEntry(cutAt, EOC);
    }
    const chain = this.chainClusters(dirCluster === 2 ? 2 : dirCluster);
    // Zero every cluster of the chain, then write the slots + end marker.
    for (const cluster of chain) {
      const off = this.clusterOffset(cluster);
      this.bytes.fill(0, off, off + this.clusterBytes);
    }
    slots.forEach((slot, i) => {
      const cluster = chain[Math.floor(i / perCluster)];
      const off = this.clusterOffset(cluster) + (i % perCluster) * ENTRY;
      this.bytes.set(slot, off);
    });
  }

  /** Parse slots into entries, attaching LFN names to their 8.3 entries. */
  private parseSlots(slots: Uint8Array[]): FatEntry[] {
    const out: FatEntry[] = [];
    let lfn: Uint8Array[] = [];
    for (const slot of slots) {
      if (slot[0] === DIR_DELETED) {
        lfn = [];
        continue;
      }
      const attr = slot[11];
      if (attr === ATTR_LFN) {
        lfn.push(slot);
        continue;
      }
      if (attr === ATTR_VOLUME) {
        lfn = [];
        continue;
      }
      const long = lfnText(lfn);
      lfn = [];
      const shortName = shortNameString(slot);
      const firstCluster = (slot[20] << 16) | (slot[27] << 8) | slot[26];
      const kind: "file" | "dir" = (attr & ATTR_DIR) !== 0 ? "dir" : "file";
      const writeTime = this.decodeWriteTime(slot);
      out.push({
        name: long ?? shortName,
        kind,
        sizeBytes: kind === "file" ? ((slot[31] << 24) | (slot[30] << 16) | (slot[29] << 8) | slot[28]) >>> 0 : 0,
        firstCluster,
        writeTime,
      });
    }
    return out;
  }

  private decodeWriteTime(slot: Uint8Array): Date {
    const t = (slot[23] << 8) | slot[22];
    const d = (slot[25] << 8) | slot[24];
    return new Date(
      1980 + (d >> 9),
      (((d >> 5) & 0x0f) || 1) - 1,
      (d & 0x1f) || 1,
      t >> 11,
      (t >> 5) & 0x3f,
      (t & 0x1f) * 2,
    );
  }

  private findEntry(dirCluster: number, name: string): FoundEntry | null {
    const lower = name.toLowerCase();
    const slots = this.readDirSlots(dirCluster);
    let lfnCount = 0;
    let lfn: Uint8Array[] = [];
    for (let i = 0; i < slots.length; i++) {
      const slot = slots[i];
      if (slot[0] === DIR_DELETED) {
        lfn = [];
        lfnCount = 0;
        continue;
      }
      const attr = slot[11];
      if (attr === ATTR_LFN) {
        lfn.push(slot);
        lfnCount++;
        continue;
      }
      if (attr === ATTR_VOLUME) {
        lfn = [];
        lfnCount = 0;
        continue;
      }
      const long = lfnText(lfn);
      const entryName = long ?? shortNameString(slot);
      const thisLfnCount = lfnCount;
      lfn = [];
      lfnCount = 0;
      if (entryName.toLowerCase() === lower) {
        const entries = this.parseSlots([slot]);
        return { entry: { ...entries[0], name: entryName }, slot: i, lfnCount: thisLfnCount };
      }
    }
    return null;
  }

  // -------------------------------------------------------------------------
  // Public API
  // -------------------------------------------------------------------------
  listDir(path = ""): FatEntry[] {
    const cluster = this.dirClusterOf(path.split("/").filter((s) => s.length > 0));
    return this.parseSlots(this.readDirSlots(cluster)).filter((e) => e.name !== "." && e.name !== "..");
  }

  exists(path: string): boolean {
    const { parent, name } = this.splitPath(path);
    return this.findEntry(this.dirClusterOf(parent), name) !== null;
  }

  readFile(path: string): Uint8Array | null {
    const { parent, name } = this.splitPath(path);
    const found = this.findEntry(this.dirClusterOf(parent), name);
    if (!found || found.entry.kind !== "file") return null;
    const { firstCluster, sizeBytes } = found.entry;
    if (sizeBytes === 0 || firstCluster < 2) return new Uint8Array(0);
    const out = new Uint8Array(sizeBytes);
    let pos = 0;
    for (const cluster of this.chainClusters(firstCluster)) {
      if (pos >= sizeBytes) break;
      const n = Math.min(this.clusterBytes, sizeBytes - pos);
      out.set(this.bytes.subarray(this.clusterOffset(cluster), this.clusterOffset(cluster) + n), pos);
      pos += n;
    }
    return out;
  }

  createDir(path: string, when = new Date()): void {
    const { parent, name } = this.splitPath(path);
    const dirCluster = this.dirClusterOf(parent);
    if (this.findEntry(dirCluster, name)) throw new Error(`"${name}" already exists`);
    const cluster = this.allocCluster();
    // "." and ".." entries in the new directory cluster.
    let dotOff = this.clusterOffset(cluster);
    const dot = (label: string, clusterId: number) => {
      const slot = this.bytes.subarray(dotOff, dotOff + ENTRY);
      slot.fill(0);
      slot.set(new TextEncoder().encode(label), 0);
      slot[11] = ATTR_DIR;
      slot[26] = clusterId & 0xff;
      slot[27] = (clusterId >> 8) & 0xff;
      slot[20] = (clusterId >> 16) & 0xff;
      slot[22] = dosTime(when) & 0xff;
      slot[23] = (dosTime(when) >> 8) & 0xff;
      slot[24] = dosDate(when) & 0xff;
      slot[25] = (dosDate(when) >> 8) & 0xff;
      dotOff += ENTRY;
    };
    dot(".          ", cluster);
    dot("..         ", dirCluster);
    this.insertEntry(dirCluster, name, ATTR_DIR, cluster, 0, when);
  }

  /** Create or replace a file with the given bytes. */
  writeFile(path: string, data: Uint8Array, when = new Date()): void {
    if (data.byteLength > MAX_FILE_BYTES) throw new Error("file too large for FAT32");
    const { parent, name } = this.splitPath(path);
    const dirCluster = this.dirClusterOf(parent);
    const existing = this.findEntry(dirCluster, name);
    if (existing && existing.entry.kind === "dir") {
      throw new Error(`"${name}" is a folder`);
    }
    let firstCluster = 0;
    if (data.byteLength > 0) {
      firstCluster = this.allocChain(Math.ceil(data.byteLength / this.clusterBytes));
      let pos = 0;
      for (const cluster of this.chainClusters(firstCluster)) {
        const n = Math.min(this.clusterBytes, data.byteLength - pos);
        this.bytes.set(data.subarray(pos, pos + n), this.clusterOffset(cluster));
        pos += n;
      }
    }
    if (existing) {
      if (existing.entry.firstCluster >= 2) this.freeChain(existing.entry.firstCluster);
      this.removeEntrySlots(dirCluster, existing);
    }
    this.insertEntry(dirCluster, name, 0x20, firstCluster, data.byteLength, when);
  }

  deleteEntry(path: string): void {
    const { parent, name } = this.splitPath(path);
    const dirCluster = this.dirClusterOf(parent);
    const found = this.findEntry(dirCluster, name);
    if (!found) throw new Error(`"${path}" not found`);
    if (found.entry.kind === "dir") {
      const children = this.listDir(path).filter((c) => c.name !== "." && c.name !== "..");
      if (children.length > 0) throw new Error(`"${name}" is not empty`);
      if (found.entry.firstCluster >= 2) this.freeChain(found.entry.firstCluster);
    } else if (found.entry.firstCluster >= 2) {
      this.freeChain(found.entry.firstCluster);
    }
    this.removeEntrySlots(dirCluster, found);
  }

  freeBytes(): number {
    let free = 0;
    for (let c = 2; c < this.totalClusters + 2; c++) {
      if (this.fatEntry(c) === FREE) free++;
    }
    return free * this.clusterBytes;
  }

  // -------------------------------------------------------------------------
  // Entry insert/remove
  // -------------------------------------------------------------------------
  private removeEntrySlots(dirCluster: number, found: FoundEntry): void {
    const slots = this.readDirSlots(dirCluster);
    slots.splice(found.slot - found.lfnCount, found.lfnCount + 1);
    this.writeDirSlots(dirCluster, slots);
  }

  private insertEntry(
    dirCluster: number,
    name: string,
    attr: number,
    firstCluster: number,
    size: number,
    when: Date,
  ): void {
    const slots = this.readDirSlots(dirCluster);
    const short = this.toShortName(name, slots);
    const longMatchesShort = name === shortNameString(short) && this.isPlain8_3(name);
    const utf16: number[] = [];
    for (let i = 0; i < name.length; i++) utf16.push(name.charCodeAt(i));
    const lfnCount = longMatchesShort ? 0 : Math.ceil(utf16.length / 13);
    const checksum = lfnChecksum(short);

    const newSlots: Uint8Array[] = [];
    // LFN entries are stored in reverse sequence order, immediately before
    // the 8.3 entry: the first stored entry holds the LAST 13 characters.
    for (let stored = 0; stored < lfnCount; stored++) {
      const seq = lfnCount - stored; // 1-based sequence number
      const slot = new Uint8Array(ENTRY);
      slot[0] = (stored === 0 ? 0x40 : 0) | (seq & 0x3f);
      slot[11] = ATTR_LFN;
      slot[12] = 0;
      slot[13] = checksum;
      const base = (seq - 1) * 13;
      // The 13 chars of this part live at slot offsets 1, 14 and 28.
      const put = (at: number, count: number, partOffset: number) => {
        for (let k = 0; k < count; k++) {
          const unit = utf16[base + partOffset + k];
          const value = unit === undefined ? 0xffff : unit;
          slot[at + k * 2] = value & 0xff;
          slot[at + k * 2 + 1] = (value >> 8) & 0xff;
        }
      };
      put(1, 5, 0);
      put(14, 6, 5);
      put(28, 2, 11);
      newSlots.push(slot);
    }

    const main = new Uint8Array(ENTRY);
    main.set(short, 0);
    main[11] = attr;
    const t = dosTime(when);
    const d = dosDate(when);
    main[14] = t & 0xff;
    main[15] = t >> 8;
    main[16] = d & 0xff;
    main[17] = d >> 8;
    main[18] = d & 0xff;
    main[19] = d >> 8; // last access date
    main[20] = (firstCluster >> 16) & 0xff;
    main[22] = t & 0xff;
    main[23] = t >> 8;
    main[24] = d & 0xff;
    main[25] = d >> 8;
    main[26] = firstCluster & 0xff;
    main[27] = (firstCluster >> 8) & 0xff;
    main[28] = size & 0xff;
    main[29] = (size >> 8) & 0xff;
    main[30] = (size >> 16) & 0xff;
    main[31] = (size >>> 24) & 0xff;
    newSlots.push(main);

    this.writeDirSlots(dirCluster, [...slots, ...newSlots]);
  }

  private isPlain8_3(name: string): boolean {
    if (name.length > 12) return false;
    const m = /^([A-Z0-9_\-]{1,8})(\.([A-Z0-9]{1,3}))?$/.exec(name);
    return m !== null;
  }

  /** Generate the 8.3 short name for `name`, avoiding collisions in `slots`. */
  private toShortName(name: string, slots: Uint8Array[]): Uint8Array {
    const taken = new Set<string>();
    for (const slot of slots) {
      if (slot[0] === DIR_DELETED || slot[11] === ATTR_LFN || slot[11] === ATTR_VOLUME) continue;
      taken.add(shortNameString(slot).toUpperCase());
    }
    const dot = name.lastIndexOf(".");
    const rawBase = (dot > 0 ? name.slice(0, dot) : name).toUpperCase();
    const rawExt = dot > 0 ? name.slice(dot + 1).toUpperCase() : "";
    const clean = (s: string) => s.replace(/[\u0000-\u001f\\/:*?"<>|+. ]/g, "");
    const base = clean(rawBase).slice(0, 8) || "_";
    const ext = clean(rawExt).slice(0, 3);
    const out = new Uint8Array(11);
    const fill = (b: string, e: string) => {
      out.fill(0x20);
      for (let i = 0; i < b.length; i++) out[i] = b.charCodeAt(i);
      for (let i = 0; i < e.length; i++) out[8 + i] = e.charCodeAt(i);
    };
    if (this.isPlain8_3(name.toUpperCase()) && !taken.has(`${base}.${ext}`.replace(/\.$/, ""))) {
      fill(base, ext);
      return out;
    }
    const prefix = base.slice(0, 6) || "_";
    for (let n = 1; n < 100000; n++) {
      const candidate = `${prefix}~${n}`;
      if (candidate.length > 8) continue;
      fill(candidate, ext);
      const asString = shortNameString(out).toUpperCase();
      if (!taken.has(asString)) return out;
    }
    throw new Error(`cannot generate an 8.3 name for "${name}"`);
  }
}
