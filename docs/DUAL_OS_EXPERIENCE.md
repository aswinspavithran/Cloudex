# The dual-OS experience — Boot Center, Cloudex OS, Windows 7, shared files

This document explains how the user-facing dual-OS experience is built, what
is genuinely implemented and verified, and where the honest limits are.

## The flow

1. **Sign in** (`/login`) — Firebase Auth (email/password + Google) or local
   mode (no Firebase project configured → the browser profile is the
   account, clearly labelled). Post-login redirects to the Boot Center.
2. **Boot Center** (`/boot-center`) — "Welcome to Cloudex. Choose your
   operating system and continue where you left off." One card per OS with
   its real status, last-used indicators, the account chip (photo, email,
   Settings, Sign out) and the default-OS preference (applies at the next
   sign-in, only when the chosen OS is actually available).
3. **Cloudex OS** (`/os`) — a full-viewport desktop environment: draggable,
   resizable windows; taskbar with running apps and a clock; a start menu
   with the apps and **Switch operating system**. The session (theme,
   wallpaper, open windows, the Notepad's file) persists per account and is
   restored on return — including across an OS switch and back.
4. **Windows 7 setup** (`/win7-setup`) — the ISO screen: upload, real local
   validation (ISO 9660 + El Torito + installer payload), requirements, an
   honest "Find official Windows 7 ISO" link (Microsoft ended Win7 support
   and no longer offers direct ISO downloads — the link goes to their
   end-of-support page), disk size/RAM options, Continue/Cancel. A returning
   user never re-uploads: the imported media and virtual disk are kept.
5. **Windows 7** (`/emulator.html?mode=…`) — the real Aero machine. Install
   mode mounts blank HDD + install ISO (CD-first, auto-switch on guest
   reset). Boot mode mounts the installed HDD + the shared disk, imports
   guest-side changes from the previous Windows session, exports the current
   shared folder into the FAT32 image, and autostarts the machine.

## Cloudex Shared — the same files in both OSes

The per-account tree lives in OPFS at `cloudex-shared/<uid>/` (default
folders: Documents, Pictures, Videos, Music, Downloads, Desktop, Projects,
Other Files). Every path segment is validated — no `..`, no separators, no
Windows-illegal characters — so hostile file names cannot escape the tree
or break the FAT volume.

- **In Cloudex OS**: the File Manager browses/creates/renames/deletes and
  uploads/downloads files; the Notepad edits text files in place.
- **In Windows 7**: before a launch, the folder is materialized into a real
  FAT32 volume (`images/cloudex-shared-<uid>.img`, 260 MiB) — a from-scratch
  FAT32 implementation (`apps/web/src/shared/storage/fat32.ts`) with
  spec-conformant boot sector/BPB, FSInfo + backups, two FATs, LFN + 8.3
  names with numeric tails, cluster growth and free-chain reclamation. The
  emulator attaches that image as the **IDE primary master disk** (the third
  writable slot — primary HDD is AHCI port 0, install media is IDE secondary
  master ATAPI; carried patch 0004 wires it end-to-end through
  `SetBootDisksMessage.shared`, the coordinator, the `?sharedDisk=` URL hint
  and the machine worker's
  `attach_ide_primary_master_disk_opfs_existing`). Windows 7 mounts FAT32
  natively: the volume appears as a second hard disk labelled **CLOUDEX**
  (Windows assigns the drive letter — typically D:; it can be changed in
  guest Disk Management).
- **Coming back**: files created or changed inside Windows are imported
  into the folder on the next Windows launch (image mtime > export snapshot
  → import). Files deleted in Windows disappear from the folder; files
  edited in Cloudex OS since the last export win for that path. Nothing is
  ever silently dropped: an import failure keeps the folder untouched, and
  files changed on both sides since the last sync resolve per-file (last
  writer wins), documented in `sharedBridge.ts`.

Why a disk and not a folder bridge: the emulator is a full-system machine —
the guest kernel reads real ATA sectors. A virtual FAT32 disk needs no guest
drivers and gives genuine read/write semantics inside Windows.

Honest limits: the shared volume is 260 MiB (FAT32's structural minimum is
~256.5 MiB with 4 KiB clusters) and grows no further; while Windows runs,
the image is attached exclusively, so Cloudex OS-side edits sync at the next
Windows launch, not live.

## Per-account isolation

Everything user-owned is namespaced by the account id (`user.uid`, or
`local` in local mode):

- install records: `cloudex.win7.install.<uid>.v1` (the pre-accounts key
  migrates once, to the first account that opens it),
- virtual disks: `win7-<uid>.img`, `win7iso-<uid>.iso`, `cloudex-shared-<uid>.img`,
- shared folder tree: OPFS `cloudex-shared/<uid>/`,
- desktop session, default-OS preference, last-used markers.

Cross-account reads throw rather than fall through (unit-tested), and two
accounts on the same browser profile can never mount each other's disks.

## Free tier / storage honesty

No data leaves the browser: Firebase Auth (client-only) provides accounts;
Firestore/Storage are not initialized. Files, ISOs and virtual disks live in
OPFS on this device — cross-device sync is **not** available, and the
Settings app says so plainly. Quota errors surface as errors; nothing is
silently deleted when storage is full.

## Verification (2027-01-01)

- Unit tests: 55/55 green (`pnpm -C apps/web test`) — FAT32 (12), shared
  store (6), shared bridge round-trips with simulated guest sessions (5),
  per-account install records + legacy migration (8), settings/sharedDisk
  URLs (9), session/prefs (3), disk store + ISO validation (12).
- Full production build (`bash infrastructure/windows7/build/build-emulator.sh`,
  the Vercel command): exit 0 — both WASM artifacts, the emulator host and
  the app; the carried-patch loop 0001→0005 applies cleanly from the pinned
  Aero commit and self-heals overlapping patch states.
- Browser probe (`scripts/probe_boot_center.py`, 27 checks, all passing in
  headless Chromium): Boot Center rendering + statuses, setup screen, the
  §4 flows, Notepad→Cloudex Shared write surviving a full refresh, the File
  Manager listing it, the returning-user "Ready to launch" without any ISO
  re-upload, the shared-disk import/export at launch, and the real machine
  starting with `?sharedDisk=` attached (no attach error, disk adopted).
- NOT verifiable in this sandbox: an actual Windows 7 boot — it needs a
  real user-supplied ISO and hours of guest time. The attach path is proven
  (above); booting Windows itself is the Aero emulator's job, documented in
  `docs/WINDOWS7_BROWSER_BOOT_REPORT.md`.
