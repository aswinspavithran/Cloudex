"""Synthetic Windows-7-shaped ISO 9660 / UDF fixtures for the Cloudex validators.

Builds the exact structures the ISO validator inspects, with realistic
mastering-tool conventions (both-endian fields, `NAME.;1` version-suffixed
identifiers, El Torito no-emulation boot catalog, real UDF descriptors with
valid ECMA-167 tag checksums and CRCs). Sizes matter:

* ``build_win7_like_iso(path, size_bytes)`` — a SPARSE file of exactly
  ``size_bytes`` (e.g. 3.11 GiB, like a real Windows 7 SP1 x64 ISO) whose
  real data occupies a handful of early sectors; the recorded INSTALL.WIM
  extent sits beyond the 2 GiB mark. Only ~30 KB of actual disk is used.
  By default it carries BOTH an ISO 9660 tree and a UDF tree
  (``udf=True, iso_tree=True``). Real Windows 7 retail media instead has a
  full UDF tree and an EMPTY ISO 9660 bridge tree
  (``udf=True, iso_tree=False``) — the shape the user's GRMCULXFRER_EN_DVD
  ISO has, where every installer file only exists in the UDF layer.
* ``build_malformed_iso(path)`` — root directory record shorter than the
  mandatory 34 bytes: must fail with "root directory record is malformed".
* ``build_truncated_iso(path)`` — a small file that still declares a huge
  volume: must fail the volume-size check as a truncated download.

Pure synthetic data — no Microsoft content. See ECMA-119 §8.4/§9.1 and
ECMA-167 (UDF) — descriptor layouts cross-checked against pycdlib, and the
UDF layer is verified by opening the fixture with pycdlib itself.
"""

import binascii
import struct

SECTOR = 2048
PVD_LBA = 16
BOOT_RECORD_LBA = 17
TERMINATOR_LBA = 18
# ECMA-167 Volume Recognition Sequence (BEA01/NSR02/TEA01) at 19-21 —
# without it, spec-conformant readers never look for the UDF structures.
VRS_BEA_LBA = 19
VRS_NSR_LBA = 20
VRS_TEA_LBA = 21
CATALOG_LBA = 22
PATH_TABLE_L_LBA = 24
PATH_TABLE_M_LBA = 25
ROOT_LBA = 26
BOOT_DIR_LBA = 27
SOURCES_LBA = 28
BOOTMGR_DATA_LBA = 30  # payload area — never read by the validator

INSTALL_WIM_LBA = 100_000  # byte 204,800,000 — payload spans the 2 GiB mark
INSTALL_WIM_LEN = 2_950_000_000  # ~2.75 GiB payload, ends beyond 2^31
BOOT_WIM_LBA = 1_200_000  # byte 2,457,600,000 — beyond 2^31
BOOT_WIM_LEN = 170_000_000

# UDF layout (ECMA-167): the anchor sits at volume sector 256; partition-
# relative LBN 0 (the File Set Descriptor) at sector 257, then the file tree.
UDF_ANCHOR_LBA = 256
UDF_PARTITION_START = 257
UDF_FSD_LBA = 257
UDF_FST_LBA = 258  # File Set Terminator right after the FSD (ECMA-167 4/14.3)
UDF_ROOT_FE_LBA = 259
UDF_ROOT_FID_LBA = 260
UDF_BOOT_FE_LBA = 261
UDF_BOOT_FID_LBA = 262
UDF_SOURCES_FE_LBA = 263
UDF_SOURCES_FID_LBA = 264
UDF_BOOTMGR_FE_LBA = 265
UDF_BCD_FE_LBA = 266
UDF_INSTALL_WIM_FE_LBA = 267
UDF_BOOT_WIM_FE_LBA = 268
UDF_VDS_LBA = 32  # main volume descriptor sequence: LVD, PD, TD


def _udf_timestamp() -> bytes:
    """A type-1 ECMA-167 timestamp: tz + timetype, then the date fields."""
    return struct.pack("<BBHBBBBBBBB", 0, 1 << 4, 2027, 1, 1, 0, 0, 0, 0, 0, 0)


def _udf_tag(tag_id: int, body: bytes, location: int, total_len: int) -> bytes:
    """A 16-byte ECMA-167 descriptor tag with valid checksum + CRC."""
    crc = binascii.crc_hqx(body, 0)
    tag = bytearray(
        struct.pack(
            "<HHBBHHHI", tag_id, 3, 0, 0, 0, crc, total_len - 16, location
        )
    )
    tag[4] = (sum(tag) - tag[4]) % 256  # checksum over the tag itself
    return bytes(tag)


def udf_sector(tag_id: int, location: int, payload: dict[int, bytes]) -> bytes:
    """A 2048-byte UDF descriptor sector: payload offsets → field bytes."""
    sector = bytearray(SECTOR)
    for off, data in payload.items():
        sector[off : off + len(data)] = data
    sector[0:16] = _udf_tag(tag_id, bytes(sector[16:]), location, SECTOR)
    return bytes(sector)


def udf_fid(name: str | None, is_dir: bool, icb_lbn: int, location: int = 0) -> bytes:
    """One File Identifier Descriptor (tag 257), padded to a 4-byte boundary."""
    name_bytes = b"" if name is None else bytes([8]) + name.encode("latin-1")
    fid = bytearray(38)
    fid[16:18] = struct.pack("<H", 1)  # file version number
    fid[18] = 0x08 if name is None else (0x02 if is_dir else 0x00)  # characteristics
    fid[19] = len(name_bytes)
    fid[20:24] = struct.pack("<I", SECTOR)  # ICB extent length
    fid[24:28] = struct.pack("<I", icb_lbn)  # ICB LBN
    fid[28:30] = struct.pack("<H", 0)  # partition reference
    fid[30:32] = struct.pack("<H", 0)  # implementation use
    fid[32:34] = struct.pack("<H", 0)  # implementation use length
    fid[36:38] = struct.pack("<H", 0)  # length of implementation use
    fid += name_bytes
    while len(fid) % 4:
        fid += b"\x00"
    fid[0:16] = _udf_tag(257, bytes(fid[16:]), location, len(fid))
    return bytes(fid)


def udf_file_entry(
    is_dir: bool, info_len: int, extents: list[tuple[int, int]], location: int
) -> bytes:
    """A File Entry (tag 261): ICB tag, information length, short_ad extents."""
    ads = b""
    for length, lbn in extents:
        ads += struct.pack("<II", length, lbn)
    payload: dict[int, bytes] = {
        16: struct.pack("<LHHHBB", 1, 4, 0, 1, 0, 4 if is_dir else 5)
        + struct.pack("<HI", 0, 0)
        + struct.pack("<H", 0),  # ICB tag (strategy 4, file type, short_ad flags)
        56: struct.pack("<Q", info_len),  # information length
        64: struct.pack("<Q", (info_len + SECTOR - 1) // SECTOR),  # blocks recorded
        72: _udf_timestamp(),  # access time
        84: _udf_timestamp(),  # modification time
        96: _udf_timestamp(),  # creation time
        108: struct.pack("<L", 1),  # checkpoint (1 = read-only media)
        172: struct.pack("<I", len(ads)),  # length of allocation descriptors
        176: ads,
    }
    return udf_sector(261, location, payload)


def udf_tree(volume_blocks: int, label: str) -> dict[int, bytes]:
    """The complete UDF layer as {absolute sector: bytes}."""
    part = UDF_PARTITION_START
    lbn = lambda abs_lba: abs_lba - part  # noqa: E731 - partition-relative LBN

    # Volume descriptor sequence: UDF PVD (tag 1) + LVD (tag 6) + PD (tag 5)
    # + TD (tag 8).
    udf_pvd = udf_sector(
        1,
        UDF_VDS_LBA,
        {
            16: struct.pack("<I", 1),  # volume descriptor sequence number
            20: struct.pack("<I", 0),  # descriptor number
            24: bytes([8]) + label.encode("latin-1").ljust(31, b"\x00"),  # volume id
            56: struct.pack("<HH", 1, 1),  # volume sequence number + max
            60: struct.pack("<HH", 3, 3),  # interchange level + max
            64: struct.pack("<II", 1, 1),  # character set list + max
            72: b"CLOUDEX PROBE".ljust(128, b" "),  # volume set identifier
            376: _udf_timestamp(),  # recording date and time
        },
    )
    lvd = udf_sector(
        6,
        UDF_VDS_LBA,
        {
            20: struct.pack("<H", 1),  # descriptor character set: CS0
            84: b"CLOUDEX PROBE UDF".ljust(128, b" "),  # logical volume identifier
            212: struct.pack("<I", SECTOR),  # logical block size
            216: b"\x00" + b"*OSTA UDF Compliant".ljust(23) + b"\x00" * 8,  # domain
            248: struct.pack("<I", SECTOR) + struct.pack("<I", 0)
            + struct.pack("<H", 0),  # contents use: FSD at LBN 0, partition 0
            264: struct.pack("<I", 6),  # map table length
            268: struct.pack("<I", 1),  # one partition map
            440: struct.pack("<BBHH", 1, 6, 1, 0),  # type-1 map → partition 0
        },
    )
    pd = udf_sector(
        5,
        UDF_VDS_LBA + 1,
        {
            16: struct.pack("<I", 2),  # volume descriptor sequence number
            20: struct.pack("<H", 0),  # partition flags
            22: struct.pack("<H", 0),  # partition number 0
            24: b"\x00" + b"+NSR02".ljust(23) + b"\x00" * 8,  # partition contents
            184: struct.pack("<I", 1),  # access type: read-only
            188: struct.pack("<I", part),  # partition starting location
            192: struct.pack("<I", volume_blocks - part),  # partition length
        },
    )
    td = udf_sector(8, UDF_VDS_LBA + 2, {})

    anchor = udf_sector(
        2,
        UDF_ANCHOR_LBA,
        {
            16: struct.pack("<I", 4 * SECTOR),  # main VDS extent length
            20: struct.pack("<I", UDF_VDS_LBA),  # main VDS location
            24: struct.pack("<I", 4 * SECTOR),  # reserve VDS extent length
            28: struct.pack("<I", UDF_VDS_LBA),  # reserve VDS location
        },
    )

    fsd = udf_sector(
        256,
        UDF_FSD_LBA,
        {
            16: _udf_timestamp(),  # recording date and time
            28: struct.pack("<HH", 3, 3),  # interchange level 3
            32: struct.pack("<II", 1, 1),  # character set lists
            40: struct.pack("<II", 0, 0),  # file set number / descriptor number
            48: b"\x00" + b"OSTA Compressed Unicode".ljust(23) + b"\x00" * 8,
            400: struct.pack("<I", SECTOR) + struct.pack("<I", lbn(UDF_ROOT_FE_LBA))
            + struct.pack("<H", 0),  # root directory ICB
            416: b"\x00" + b"*OSTA UDF Compliant".ljust(23) + b"\x00" * 8,  # domain
        },
    )

    # Directories: FID sequences per directory.
    root_fids = b"".join(
        [
            udf_fid(None, True, lbn(UDF_ROOT_FE_LBA), UDF_ROOT_FID_LBA),
            udf_fid("BOOTMGR", False, lbn(UDF_BOOTMGR_FE_LBA), UDF_ROOT_FID_LBA),
            udf_fid("BOOT", True, lbn(UDF_BOOT_FE_LBA), UDF_ROOT_FID_LBA),
            udf_fid("SOURCES", True, lbn(UDF_SOURCES_FE_LBA), UDF_ROOT_FID_LBA),
        ]
    )
    boot_fids = b"".join(
        [
            udf_fid(None, True, lbn(UDF_ROOT_FE_LBA), UDF_BOOT_FID_LBA),
            udf_fid("BCD", False, lbn(UDF_BCD_FE_LBA), UDF_BOOT_FID_LBA),
        ]
    )
    sources_fids = b"".join(
        [
            udf_fid(None, True, lbn(UDF_ROOT_FE_LBA), UDF_SOURCES_FID_LBA),
            udf_fid("INSTALL.WIM", False, lbn(UDF_INSTALL_WIM_FE_LBA), UDF_SOURCES_FID_LBA),
            udf_fid("BOOT.WIM", False, lbn(UDF_BOOT_WIM_FE_LBA), UDF_SOURCES_FID_LBA),
        ]
    )

    return {
        UDF_VDS_LBA: udf_pvd,
        UDF_VDS_LBA + 1: lvd,
        UDF_VDS_LBA + 2: pd,
        UDF_VDS_LBA + 3: td,
        UDF_FST_LBA: udf_sector(8, UDF_FST_LBA, {}),  # File Set Terminator
        UDF_ANCHOR_LBA: anchor,
        UDF_FSD_LBA: fsd,
        UDF_ROOT_FE_LBA: udf_file_entry(
            True, len(root_fids), [(len(root_fids), lbn(UDF_ROOT_FID_LBA))], UDF_ROOT_FE_LBA
        ),
        UDF_ROOT_FID_LBA: root_fids.ljust(SECTOR, b"\x00"),
        UDF_BOOT_FE_LBA: udf_file_entry(
            True, len(boot_fids), [(len(boot_fids), lbn(UDF_BOOT_FID_LBA))], UDF_BOOT_FE_LBA
        ),
        UDF_BOOT_FID_LBA: boot_fids.ljust(SECTOR, b"\x00"),
        UDF_SOURCES_FE_LBA: udf_file_entry(
            True,
            len(sources_fids),
            [(len(sources_fids), lbn(UDF_SOURCES_FID_LBA))],
            UDF_SOURCES_FE_LBA,
        ),
        UDF_SOURCES_FID_LBA: sources_fids.ljust(SECTOR, b"\x00"),
        UDF_BOOTMGR_FE_LBA: udf_file_entry(
            False, 406_720, [(406_720, BOOTMGR_DATA_LBA)], UDF_BOOTMGR_FE_LBA
        ),
        UDF_BCD_FE_LBA: udf_file_entry(
            False, 262_144, [(262_144, BOOT_DIR_LBA + 1)], UDF_BCD_FE_LBA
        ),
        UDF_INSTALL_WIM_FE_LBA: udf_file_entry(
            False, INSTALL_WIM_LEN, [(INSTALL_WIM_LEN, INSTALL_WIM_LBA)], UDF_INSTALL_WIM_FE_LBA
        ),
        UDF_BOOT_WIM_FE_LBA: udf_file_entry(
            False, BOOT_WIM_LEN, [(BOOT_WIM_LEN, BOOT_WIM_LBA)], UDF_BOOT_WIM_FE_LBA
        ),
    }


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


def vrs_descriptor(identifier: bytes) -> bytes:
    """A Volume Recognition Sequence descriptor: type 0, 5-byte identifier
    ("BEA01"/"NSR02"/"TEA01"), version 1."""
    d = bytearray(SECTOR)
    d[0] = 0
    d[1:6] = identifier
    d[6] = 1
    return bytes(d)


def descriptor(kind: int, payload: dict[int, bytes] | None = None) -> bytes:
    d = bytearray(SECTOR)
    d[0] = kind
    d[1:6] = b"CD001"
    d[6] = 1
    for off, data in (payload or {}).items():
        d[off : off + len(data)] = data
    return bytes(d)


def build_win7_like_iso(
    path: str,
    size_bytes: int,
    label: str = "CLOUDEX_PROBE",
    udf: bool = True,
    iso_tree: bool = True,
) -> None:
    """Write a sparse Windows-7-shaped ISO of exactly ``size_bytes``.

    ``udf`` adds a complete UDF 1.02-style file layer (real ECMA-167
    descriptors with valid tag checksums/CRCs). ``iso_tree`` controls the
    ISO 9660 bridge: with ``False`` the ISO root is empty — the shape of
    real Windows 7 retail media, where the files only exist in UDF.
    """
    assert size_bytes % SECTOR == 0, "size must be a whole number of sectors"
    if udf:
        assert size_bytes // SECTOR > UDF_BOOT_WIM_FE_LBA + 16, (
            "the UDF layer needs at least ~280 sectors"
        )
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

    # The ISO 9660 bridge tree: full (classic bridge media) or empty — the
    # shape real Windows 7 retail media has, where files only exist in UDF.
    if iso_tree:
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
    else:
        root = directory(
            [
                dir_record("\x00", ROOT_LBA, SECTOR, is_dir=True),
                dir_record("\x01", ROOT_LBA, SECTOR, is_dir=True),
            ]
        )
        sources = directory([])
        boot = directory([])

    sectors: list[tuple[int, bytes]] = [
        (PVD_LBA, pvd),
        (BOOT_RECORD_LBA, boot_record),
        (TERMINATOR_LBA, terminator),
        (VRS_BEA_LBA, vrs_descriptor(b"BEA01")),
        (VRS_NSR_LBA, vrs_descriptor(b"NSR02")),
        (VRS_TEA_LBA, vrs_descriptor(b"TEA01")),
        (CATALOG_LBA, bytes(catalog)),
        (ROOT_LBA, root),
        (SOURCES_LBA, sources),
        (BOOT_DIR_LBA, boot),
        (PATH_TABLE_L_LBA, path_l.ljust(SECTOR, b"\x00")),
        (PATH_TABLE_M_LBA, path_m.ljust(SECTOR, b"\x00")),
    ]
    if udf:
        tree = udf_tree(volume_blocks, label)
        # ECMA-167 8.4.2.1: anchors must exist at at least two of 256,
        # N-256 and N (N = last sector). All three carry the same extents.
        last = volume_blocks - 1
        anchor = tree[UDF_ANCHOR_LBA]
        tree[UDF_ANCHOR_LBA] = anchor
        tree[last - 256] = anchor
        tree[last] = anchor
        sectors.extend(tree.items())

    with open(path, "wb") as f:
        f.truncate(size_bytes)  # sparse: the holes read as zeros
        for lba, data in sectors:
            f.seek(lba * SECTOR)
            f.write(data)
        f.flush()


def build_malformed_iso(path: str, size_bytes: int = 512 * SECTOR) -> None:
    """A small valid-shaped ISO whose root record is broken (length 33)."""
    build_win7_like_iso(path, size_bytes, label="CLOUDEX_MALFORMED", udf=False)
    with open(path, "r+b") as f:
        f.seek(PVD_LBA * SECTOR + 156)
        f.write(bytes([33]))  # root record length < the mandatory 34


def build_truncated_iso(path: str, full_size: int, keep_bytes: int) -> None:
    """The first ``keep_bytes`` of a huge declared volume — a truncated
    download, caught by the volume-size-vs-file-size check."""
    build_win7_like_iso(path, full_size, label="CLOUDEX_TRUNCATED")
    with open(path, "r+b") as f:
        f.truncate(keep_bytes)
