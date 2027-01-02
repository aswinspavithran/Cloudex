"""Synthetic Windows-7-shaped ISO 9660 fixtures for the Cloudex validators.

Builds the exact structures the ISO validator inspects, with realistic
mastering-tool conventions (both-endian fields, `NAME.;1` version-suffixed
identifiers, El Torito no-emulation boot catalog). Two sizes matter:

* ``build_win7_like_iso(path, size_bytes)`` — a SPARSE file of exactly
  ``size_bytes`` (e.g. 3.11 GiB, like a real Windows 7 SP1 x64 ISO) whose
  real data occupies a handful of early sectors; the recorded INSTALL.WIM
  extent sits beyond the 2 GiB mark. Only ~25 KB of actual disk is used.
* ``build_malformed_iso(path)`` — root directory record shorter than the
  mandatory 34 bytes: must fail with "root directory record is malformed".
* ``build_truncated_iso(path)`` — a small file that still declares a huge
  volume: must fail the volume-size check as a truncated download.

Pure synthetic data — no Microsoft content. See ECMA-119 §8.4/§9.1.
"""

SECTOR = 2048
PVD_LBA = 16
BOOT_RECORD_LBA = 17
TERMINATOR_LBA = 18
CATALOG_LBA = 19
ROOT_LBA = 20
SOURCES_LBA = 21
BOOT_DIR_LBA = 22
PATH_TABLE_L_LBA = 24
PATH_TABLE_M_LBA = 25
BOOTMGR_DATA_LBA = 30  # payload area — never read by the validator

INSTALL_WIM_LBA = 100_000  # byte 204,800,000 — payload spans the 2 GiB mark
INSTALL_WIM_LEN = 2_950_000_000  # ~2.75 GiB payload, ends beyond 2^31
BOOT_WIM_LBA = 1_200_000  # byte 2,457,600,000 — beyond 2^31
BOOT_WIM_LEN = 170_000_000


def dir_record(name: str, lba: int, length: int, is_dir: bool) -> bytes:
    """One ECMA-119 §9.1 directory record with both-endian fields."""
    name_bytes = name.encode("ascii")
    if not is_dir:
        if not name_bytes.endswith(b";1"):
            if b"." not in name_bytes:
                name_bytes += b"."
            name_bytes += b";1"
    rec = bytearray(33)
    rec[1] = 0  # extended attribute record length
    rec[2:6] = lba.to_bytes(4, "little")
    rec[6:10] = lba.to_bytes(4, "big")
    rec[10:14] = length.to_bytes(4, "little")
    rec[14:18] = length.to_bytes(4, "big")
    rec[18:25] = bytes([127, 1, 2, 12, 0, 0, 0])  # recording date/time
    rec[25] = 0x02 if is_dir else 0x00
    rec[26] = 0  # file unit size
    rec[27] = 0  # interleave gap size
    rec[28:30] = (1).to_bytes(2, "little")  # volume sequence number
    rec[30:32] = (1).to_bytes(2, "big")
    rec[32] = len(name_bytes)
    rec += name_bytes
    if len(rec) % 2 == 1:
        rec += b"\x00"  # pad byte after an odd identifier
    rec[0] = len(rec)
    return bytes(rec)


def directory(records: list[bytes]) -> bytes:
    """A directory extent: records packed into one zero-padded sector."""
    extent = b"".join(records)
    assert len(extent) <= SECTOR, "fixture directory fits one sector"
    return extent.ljust(SECTOR, b"\x00")


def path_table_record(name: str, lba: int, parent: int, big_endian: bool) -> bytes:
    """One ECMA-119 §9.4 path-table record (type-L or type-M). Byte 0 is
    the length of the directory *identifier*, not the record length."""
    ident = b"\x00" if name == "\x00" else name.encode("ascii")
    rec = (
        bytes([len(ident), 0])  # directory identifier length, XA length
        + lba.to_bytes(4, "big" if big_endian else "little")
        + parent.to_bytes(2, "big" if big_endian else "little")
        + ident
        + (b"\x00" if len(ident) % 2 else b"")
    )
    assert len(rec) == 8 + len(ident) + (len(ident) % 2)
    return rec


def path_tables() -> tuple[bytes, bytes, int]:
    """The type-L and type-M path tables for root(1), BOOT(2), SOURCES(3)."""
    entries = [
        ("\x00", ROOT_LBA, 1),
        ("BOOT", BOOT_DIR_LBA, 1),
        ("SOURCES", SOURCES_LBA, 1),
    ]
    little = b"".join(path_table_record(n, l, p, False) for n, l, p in entries)
    big = b"".join(path_table_record(n, l, p, True) for n, l, p in entries)
    assert len(little) == len(big)
    return little, big, len(little)


def descriptor(kind: int, payload: dict[int, bytes] | None = None) -> bytes:
    d = bytearray(SECTOR)
    d[0] = kind
    d[1:6] = b"CD001"
    d[6] = 1
    for off, data in (payload or {}).items():
        d[off : off + len(data)] = data
    return bytes(d)


def build_win7_like_iso(path: str, size_bytes: int, label: str = "CLOUDEX_PROBE") -> None:
    """Write a sparse Windows-7-shaped ISO of exactly ``size_bytes``."""
    assert size_bytes % SECTOR == 0, "size must be a whole number of sectors"
    volume_blocks = size_bytes // SECTOR
    path_l, path_m, path_table_size = path_tables()

    pvd = descriptor(
        1,
        {
            8: b"CLOUDEX PROBE SUITE".ljust(32),
            40: label.encode("ascii").ljust(32),
            80: volume_blocks.to_bytes(4, "little")
            + volume_blocks.to_bytes(4, "big"),
            120: (1).to_bytes(2, "little") + (1).to_bytes(2, "big"),  # set size
            124: (1).to_bytes(2, "little") + (1).to_bytes(2, "big"),  # sequence
            128: SECTOR.to_bytes(2, "little") + SECTOR.to_bytes(2, "big"),
            132: path_table_size.to_bytes(4, "little")
            + path_table_size.to_bytes(4, "big"),
            140: PATH_TABLE_L_LBA.to_bytes(4, "little"),  # type-L path table
            148: PATH_TABLE_M_LBA.to_bytes(4, "big"),  # type-M path table
            156: dir_record("\x00", ROOT_LBA, SECTOR, is_dir=True),  # root record
        },
    )

    boot_record = descriptor(
        0,
        {
            7: b"EL TORITO SPECIFICATION".ljust(32),
            71: CATALOG_LBA.to_bytes(4, "little"),
        },
    )
    terminator = descriptor(255)

    catalog = bytearray(SECTOR)
    catalog[0] = 0x01  # validation entry
    catalog[1] = 0x00  # platform: x86
    catalog[4:28] = b"CLOUDEX PROBE CATALOG  "
    catalog[30], catalog[31] = 0x55, 0xAA
    catalog[32] = 0x88  # initial entry: bootable
    catalog[33] = 0x00  # media type: no emulation
    catalog[34:36] = (0).to_bytes(2, "little")  # load segment
    catalog[36:38] = (1).to_bytes(2, "little")  # system type
    catalog[38:40] = (8).to_bytes(2, "little")  # sector count
    catalog[40:44] = BOOTMGR_DATA_LBA.to_bytes(4, "little")  # load RBA

    root = directory(
        [
            dir_record("\x00", ROOT_LBA, SECTOR, is_dir=True),
            dir_record("\x01", ROOT_LBA, SECTOR, is_dir=True),
            dir_record("BOOT", BOOT_DIR_LBA, SECTOR, is_dir=True),
            dir_record("BOOTMGR", BOOTMGR_DATA_LBA, 406_720, is_dir=False),
            dir_record("SOURCES", SOURCES_LBA, SECTOR, is_dir=True),
        ]
    )
    sources = directory(
        [
            dir_record("\x00", SOURCES_LBA, SECTOR, is_dir=True),
            dir_record("\x01", SOURCES_LBA, SECTOR, is_dir=True),
            dir_record("INSTALL.WIM", INSTALL_WIM_LBA, INSTALL_WIM_LEN, is_dir=False),
            dir_record("BOOT.WIM", BOOT_WIM_LBA, BOOT_WIM_LEN, is_dir=False),
        ]
    )
    boot = directory(
        [
            dir_record("\x00", BOOT_DIR_LBA, SECTOR, is_dir=True),
            dir_record("\x01", BOOT_DIR_LBA, SECTOR, is_dir=True),
            dir_record("BCD", BOOT_DIR_LBA + 1, 262_144, is_dir=False),
        ]
    )

    with open(path, "wb") as f:
        f.truncate(size_bytes)  # sparse: the holes read as zeros
        for lba, data in [
            (PVD_LBA, pvd),
            (BOOT_RECORD_LBA, boot_record),
            (TERMINATOR_LBA, terminator),
            (CATALOG_LBA, bytes(catalog)),
            (ROOT_LBA, root),
            (SOURCES_LBA, sources),
            (BOOT_DIR_LBA, boot),
            (PATH_TABLE_L_LBA, path_l.ljust(SECTOR, b"\x00")),
            (PATH_TABLE_M_LBA, path_m.ljust(SECTOR, b"\x00")),
        ]:
            f.seek(lba * SECTOR)
            f.write(data)
        f.flush()


def build_malformed_iso(path: str, size_bytes: int = 48 * SECTOR) -> None:
    """A small valid-shaped ISO whose root record is broken (length 33)."""
    build_win7_like_iso(path, size_bytes, label="CLOUDEX_MALFORMED")
    with open(path, "r+b") as f:
        f.seek(PVD_LBA * SECTOR + 156)
        f.write(bytes([33]))  # root record length < the mandatory 34


def build_truncated_iso(path: str, full_size: int, keep_bytes: int) -> None:
    """The first ``keep_bytes`` of a huge declared volume — a truncated
    download, caught by the volume-size-vs-file-size check."""
    build_win7_like_iso(path, full_size, label="CLOUDEX_TRUNCATED")
    with open(path, "r+b") as f:
        f.truncate(keep_bytes)
