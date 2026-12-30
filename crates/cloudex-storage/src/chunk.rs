//! Chunked sparse virtual-disk container (`.cdx`). See the crate docs for the
//! on-disk layout.

use std::fs::{File, OpenOptions};
use std::io::{self, Read, Seek, SeekFrom, Write};
use std::path::Path;

use crate::crc32::crc32;

pub const MAGIC: [u8; 4] = *b"CDX1";
pub const VERSION: u16 = 1;
pub const DEFAULT_BLOCK_SIZE: u16 = 512;
/// Largest chunk (in blocks) the API accepts. 16 MiB keeps the u32 stored
/// length well clear of overflow while bounding memory during imports.
pub const MAX_CHUNK_BLOCKS: u32 = 32_768; // 16 MiB in 512-byte blocks
/// Table entry sentinel marking a hole (an all-zero chunk).
pub const HOLE_OFFSET: u64 = u64::MAX;

pub const HEADER_SIZE: usize = 32;
pub const TABLE_ENTRY_SIZE: usize = 16;

#[derive(Debug)]
pub enum DiskError {
    Io(io::Error),
    NotADisk(&'static str),
    Corrupt(String),
}

impl std::fmt::Display for DiskError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            DiskError::Io(e) => write!(f, "io error: {e}"),
            DiskError::NotADisk(m) => write!(f, "not a Cloudex disk image: {m}"),
            DiskError::Corrupt(m) => write!(f, "corrupt disk image: {m}"),
        }
    }
}

impl std::error::Error for DiskError {}

impl From<io::Error> for DiskError {
    fn from(e: io::Error) -> Self {
        DiskError::Io(e)
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Header {
    pub version: u16,
    pub block_size: u16,
    pub chunk_blocks: u32,
    pub total_blocks: u64,
    pub chunk_count: u64,
}

impl Header {
    pub fn new(total_blocks: u64, chunk_blocks: u32) -> Result<Self, DiskError> {
        if chunk_blocks == 0 {
            return Err(DiskError::Corrupt("chunk_blocks must be non-zero".into()));
        }
        if chunk_blocks > MAX_CHUNK_BLOCKS {
            return Err(DiskError::Corrupt(format!(
                "chunk_blocks {chunk_blocks} exceeds maximum {MAX_CHUNK_BLOCKS}"
            )));
        }
        if total_blocks == 0 {
            return Err(DiskError::Corrupt("total_blocks must be non-zero".into()));
        }
        let chunk_count = total_blocks.div_ceil(chunk_blocks as u64);
        Ok(Header {
            version: VERSION,
            block_size: DEFAULT_BLOCK_SIZE,
            chunk_blocks,
            total_blocks,
            chunk_count,
        })
    }

    pub fn to_bytes(&self) -> [u8; HEADER_SIZE] {
        let mut b = [0u8; HEADER_SIZE];
        b[0..4].copy_from_slice(&MAGIC);
        b[4..6].copy_from_slice(&self.version.to_le_bytes());
        b[6..8].copy_from_slice(&self.block_size.to_le_bytes());
        // [8..12] reserved
        b[12..16].copy_from_slice(&self.chunk_blocks.to_le_bytes());
        b[16..24].copy_from_slice(&self.total_blocks.to_le_bytes());
        b[24..32].copy_from_slice(&self.chunk_count.to_le_bytes());
        b
    }

    pub fn from_bytes(b: &[u8]) -> Result<Self, DiskError> {
        if b.len() < HEADER_SIZE {
            return Err(DiskError::NotADisk("file shorter than the header"));
        }
        if b[0..4] != MAGIC {
            return Err(DiskError::NotADisk("bad magic"));
        }
        let version = u16::from_le_bytes([b[4], b[5]]);
        if version != VERSION {
            return Err(DiskError::NotADisk("unsupported version"));
        }
        let block_size = u16::from_le_bytes([b[6], b[7]]);
        if block_size != DEFAULT_BLOCK_SIZE {
            return Err(DiskError::Corrupt(format!(
                "unsupported block size {block_size}"
            )));
        }
        let chunk_blocks = u32::from_le_bytes([b[12], b[13], b[14], b[15]]);
        let total_blocks = u64::from_le_bytes(b[16..24].try_into().unwrap());
        let chunk_count = u64::from_le_bytes(b[24..32].try_into().unwrap());
        let h = Header {
            version,
            block_size,
            chunk_blocks,
            total_blocks,
            chunk_count,
        };
        let expected = h
            .total_blocks
            .div_ceil(h.chunk_blocks as u64)
            .max(1);
        if h.chunk_count != expected {
            return Err(DiskError::Corrupt(format!(
                "chunk count {} does not match {} blocks / {} chunk size",
                h.chunk_count, h.total_blocks, h.chunk_blocks
            )));
        }
        Ok(h)
    }

    pub fn chunk_bytes(&self) -> u64 {
        self.chunk_blocks as u64 * self.block_size as u64
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ChunkTableEntry {
    pub offset: u64,
    pub len: u32,
    pub crc32: u32,
}

impl ChunkTableEntry {
    pub fn hole() -> Self {
        ChunkTableEntry {
            offset: HOLE_OFFSET,
            len: 0,
            crc32: 0,
        }
    }

    pub fn is_hole(&self) -> bool {
        self.offset == HOLE_OFFSET
    }

    fn to_bytes(self) -> [u8; TABLE_ENTRY_SIZE] {
        let mut b = [0u8; TABLE_ENTRY_SIZE];
        b[0..8].copy_from_slice(&self.offset.to_le_bytes());
        b[8..12].copy_from_slice(&self.len.to_le_bytes());
        b[12..16].copy_from_slice(&self.crc32.to_le_bytes());
        b
    }

    fn from_bytes(b: &[u8; TABLE_ENTRY_SIZE]) -> Self {
        ChunkTableEntry {
            offset: u64::from_le_bytes(b[0..8].try_into().unwrap()),
            len: u32::from_le_bytes(b[8..12].try_into().unwrap()),
            crc32: u32::from_le_bytes(b[12..16].try_into().unwrap()),
        }
    }
}

fn is_zero(buf: &[u8]) -> bool {
    buf.iter().all(|&b| b == 0)
}

/// Reader for a `.cdx` container.
pub struct ChunkedImage {
    header: Header,
    table: Vec<ChunkTableEntry>,
    file: File,
}

impl ChunkedImage {
    pub fn open(path: &Path) -> Result<Self, DiskError> {
        let mut file = File::open(path)?;
        let mut hbuf = [0u8; HEADER_SIZE];
        file.read_exact(&mut hbuf)?;
        let header = Header::from_bytes(&hbuf)?;

        let table_bytes = (header.chunk_count as usize) * TABLE_ENTRY_SIZE;
        let mut tbuf = vec![0u8; table_bytes];
        file.read_exact(&mut tbuf)?;
        let table: Vec<ChunkTableEntry> = tbuf
            .chunks_exact(TABLE_ENTRY_SIZE)
            .map(|c| ChunkTableEntry::from_bytes(c.try_into().unwrap()))
            .collect();

        // Validate that stored chunks are sane: offset points inside the file
        // and the length does not exceed the chunk size.
        let file_len = file.metadata()?.len();
        let data_start = (HEADER_SIZE + table_bytes) as u64;
        let chunk_bytes = header.chunk_bytes();
        for e in &table {
            if e.is_hole() {
                continue;
            }
            if e.offset < data_start
                || e.offset >= file_len
                || e.offset.checked_add(e.len as u64).map_or(true, |end| end > file_len)
                || e.len as u64 > chunk_bytes
            {
                return Err(DiskError::Corrupt(format!(
                    "chunk entry out of bounds (offset {}, len {}, file {})",
                    e.offset, e.len, file_len
                )));
            }
        }

        Ok(ChunkedImage {
            header,
            table,
            file,
        })
    }

    pub fn header(&self) -> &Header {
        &self.header
    }

    /// Number of chunks that occupy space on disk (non-holes).
    pub fn stored_chunks(&self) -> u64 {
        self.table.iter().filter(|e| !e.is_hole()).count() as u64
    }

    pub fn entry(&self, chunk: u64) -> Option<ChunkTableEntry> {
        self.table.get(chunk as usize).copied()
    }

    /// Read guest blocks starting at LBA `lba` into `out`.
    /// `out.len()` must be a multiple of the block size. Holes read as zeros.
    pub fn read_blocks(&mut self, lba: u64, out: &mut [u8]) -> Result<(), DiskError> {
        let bs = self.header.block_size as usize;
        if out.len() % bs != 0 {
            return Err(DiskError::Corrupt("read length is not block-aligned".into()));
        }
        if lba.checked_add((out.len() / bs) as u64).map_or(true, |end| end > self.header.total_blocks) {
            return Err(DiskError::Corrupt("read past end of disk".into()));
        }
        out.fill(0);
        let first_chunk = lba / self.header.chunk_blocks as u64;
        let last_chunk =
            (lba + (out.len() / bs) as u64).div_ceil(self.header.chunk_blocks as u64) - 1;
        let chunk_bytes = self.header.chunk_bytes() as usize;
        let chunk_blocks = self.header.chunk_blocks as u64;

        for chunk in first_chunk..=last_chunk {
            let entry = match self.entry(chunk) {
                Some(e) => e,
                None => return Err(DiskError::Corrupt(format!("missing chunk {chunk}"))),
            };
            if entry.is_hole() {
                continue;
            }
            // Intersection of the requested range with this chunk.
            let chunk_start_lba = chunk * chunk_blocks;
            let chunk_end_lba = (chunk_start_lba + chunk_blocks).min(self.header.total_blocks);
            let req_start = lba;
            let req_end = lba + (out.len() / bs) as u64;
            let from = req_start.max(chunk_start_lba);
            let to = req_end.min(chunk_end_lba);
            if from >= to {
                continue;
            }
            let src_off = entry.offset + (from - chunk_start_lba) * bs as u64;
            self.file.seek(SeekFrom::Start(src_off))?;
            let mut remaining = (to - from) as usize * bs;
            let mut dst = ((from - req_start) as usize) * bs;
            while remaining > 0 {
                let want = remaining.min(chunk_bytes);
                self.file.read_exact(&mut out[dst..dst + want])?;
                dst += want;
                remaining -= want;
            }
        }
        Ok(())
    }

    /// Verify every stored chunk's CRC. Returns the number of corrupted chunks.
    pub fn verify(&mut self) -> Result<u64, DiskError> {
        let chunk_bytes = self.header.chunk_bytes() as usize;
        let mut buf = vec![0u8; chunk_bytes];
        let mut bad = 0u64;
        for (idx, e) in self.table.iter().enumerate() {
            if e.is_hole() {
                continue;
            }
            let n = e.len as usize;
            if n > buf.len() {
                return Err(DiskError::Corrupt(format!("chunk {idx} length exceeds chunk size")));
            }
            self.file.seek(SeekFrom::Start(e.offset))?;
            self.file.read_exact(&mut buf[..n])?;
            if crc32(&buf[..n]) != e.crc32 {
                bad += 1;
            }
        }
        Ok(bad)
    }
}

/// Writer for a `.cdx` container. Chunks must be appended in ascending order;
/// all-zero chunks become holes.
pub struct ChunkedImageWriter {
    file: File,
    header: Header,
    table: Vec<ChunkTableEntry>,
    data_offset: u64,
    next_chunk: u64,
}

impl ChunkedImageWriter {
    pub fn create(path: &Path, total_blocks: u64, chunk_blocks: u32) -> Result<Self, DiskError> {
        let header = Header::new(total_blocks, chunk_blocks)?;
        let mut file = File::create(path)?;
        file.write_all(&header.to_bytes())?;
        let hole = ChunkTableEntry::hole().to_bytes();
        for _ in 0..header.chunk_count {
            file.write_all(&hole)?;
        }
        let data_offset = (HEADER_SIZE + header.chunk_count as usize * TABLE_ENTRY_SIZE) as u64;
        file.flush()?;
        let table = vec![ChunkTableEntry::hole(); header.chunk_count as usize];
        Ok(ChunkedImageWriter {
            file,
            header,
            table,
            data_offset,
            next_chunk: 0,
        })
    }

    /// Append chunk `index` (ascending). `data` may be shorter than a full
    /// chunk for the final chunk. All-zero chunks are stored as holes.
    pub fn append_chunk(&mut self, index: u64, data: &[u8]) -> Result<(), DiskError> {
        if index != self.next_chunk {
            return Err(DiskError::Corrupt(format!(
                "chunks must be appended in order: expected {}, got {}",
                self.next_chunk, index
            )));
        }
        let chunk_bytes = self.header.chunk_bytes() as usize;
        if data.len() > chunk_bytes {
            return Err(DiskError::Corrupt("chunk data exceeds chunk size".into()));
        }
        let last = index + 1 == self.header.chunk_count;
        if !last && data.len() != chunk_bytes {
            return Err(DiskError::Corrupt("short chunk before the final chunk".into()));
        }
        if !is_zero(data) {
            let entry = ChunkTableEntry {
                offset: self.data_offset,
                len: data.len() as u32,
                crc32: crc32(data),
            };
            self.file.seek(SeekFrom::Start(self.data_offset))?;
            self.file.write_all(data)?;
            self.data_offset += data.len() as u64;
            self.table[index as usize] = entry;
        }
        self.next_chunk += 1;
        Ok(())
    }

    pub fn finish(mut self) -> Result<Header, DiskError> {
        if self.next_chunk != self.header.chunk_count {
            return Err(DiskError::Corrupt(format!(
                "expected {} chunks, got {}",
                self.header.chunk_count, self.next_chunk
            )));
        }
        // Rewrite the table now that hole entries were filled in.
        let table_pos = HEADER_SIZE as u64;
        self.file.seek(SeekFrom::Start(table_pos))?;
        for e in &self.table {
            self.file.write_all(&e.to_bytes())?;
        }
        self.file.flush()?;
        self.file.sync_all()?;
        Ok(self.header)
    }
}

/// Import a raw disk image into a `.cdx` container. Returns the block count.
pub fn import_raw(src: &Path, dst: &Path, chunk_blocks: u32) -> Result<u64, DiskError> {
    let mut in_file = File::open(src)?;
    let total_len = in_file.metadata()?.len();
    if total_len == 0 {
        return Err(DiskError::Corrupt("raw image is empty".into()));
    }
    let bs = DEFAULT_BLOCK_SIZE as u64;
    if total_len % bs != 0 {
        return Err(DiskError::Corrupt(
            "raw image size is not a multiple of the 512-byte block size".to_string(),
        ));
    }
    let total_blocks = total_len / bs;
    let mut w = ChunkedImageWriter::create(dst, total_blocks, chunk_blocks)?;
    let chunk_bytes = chunk_blocks as usize * DEFAULT_BLOCK_SIZE as usize;
    let mut buf = vec![0u8; chunk_bytes];
    let mut chunk = 0u64;
    loop {
        let n = in_file.read(&mut buf)?;
        if n == 0 {
            break;
        }
        if n != chunk_bytes {
            // Only the final chunk may be short; pad implicitly (the reader
            // treats the tail as part of the last chunk).
            let last_partial = total_len % chunk_bytes as u64;
            if last_partial != 0 && n as u64 == last_partial {
                w.append_chunk(chunk, &buf[..n])?;
                chunk += 1;
                break;
            }
            return Err(DiskError::Io(io::Error::new(
                io::ErrorKind::UnexpectedEof,
                "short read",
            )));
        }
        w.append_chunk(chunk, &buf)?;
        chunk += 1;
    }
    w.finish()?;
    Ok(total_blocks)
}

/// Export a `.cdx` container back into a raw disk image.
pub fn export_raw(src: &Path, dst: &Path) -> Result<u64, DiskError> {
    let mut img = ChunkedImage::open(src)?;
    let bs = img.header().block_size as usize;
    let mut out = OpenOptions::new().write(true).create(true).truncate(true).open(dst)?;
    let mut buf = vec![0u8; 512 * 1024]; // 2560 blocks per read
    debug_assert!(buf.len() % bs == 0);
    let per_read = (buf.len() / bs) as u64;
    let mut lba = 0u64;
    let total = img.header().total_blocks;
    while lba < total {
        let n_blocks = per_read.min(total - lba);
        let len = n_blocks as usize * bs;
        buf.truncate(len);
        img.read_blocks(lba, &mut buf)?;
        out.write_all(&buf)?;
        lba += n_blocks;
    }
    out.sync_all()?;
    Ok(total)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_file(name: &str) -> std::path::PathBuf {
        std::env::temp_dir().join(format!("cloudex-storage-test-{name}-{}.cdx", std::process::id()))
    }

    #[test]
    fn header_roundtrip_and_validation() {
        let h = Header::new(10_000, 2048).unwrap();
        assert_eq!(h.chunk_count, 5); // ceil(10000/2048)
        let b = h.to_bytes();
        let h2 = Header::from_bytes(&b).unwrap();
        assert_eq!(h, h2);

        let mut bad = b;
        bad[0] = b'X';
        assert!(matches!(Header::from_bytes(&bad), Err(DiskError::NotADisk(_))));
        assert!(Header::new(0, 2048).is_err());
        assert!(Header::new(100, 0).is_err());
    }

    #[test]
    fn write_read_roundtrip_with_holes() {
        let path = temp_file("roundtrip");
        let chunk_blocks = 4u32; // 2 KiB chunks for a tiny image
        let total_blocks = 12u64; // 3 chunks
        let mut w = ChunkedImageWriter::create(&path, total_blocks, chunk_blocks).unwrap();
        let chunk0: Vec<u8> = (0..chunk_blocks as usize * 512).map(|i| (i % 251) as u8).collect();
        let chunk1 = vec![0u8; chunk_blocks as usize * 512]; // hole
        let mut chunk2 = vec![0xCDu8; chunk_blocks as usize * 512];
        chunk2[511] = 0x00; // zero byte in the first block of the chunk
        chunk2[1500] = 0x42; // mutated byte in the third block (outside the block checked below)
        w.append_chunk(0, &chunk0).unwrap();
        w.append_chunk(1, &chunk1).unwrap();
        w.append_chunk(2, &chunk2).unwrap();
        let header = w.finish().unwrap();
        assert_eq!(header.total_blocks, total_blocks);

        let mut img = ChunkedImage::open(&path).unwrap();
        assert_eq!(img.stored_chunks(), 2);
        assert!(img.entry(1).unwrap().is_hole());
        assert!(!img.entry(0).unwrap().is_hole());
        assert_eq!(img.verify().unwrap(), 0);

        // Read the full image back.
        let mut out = vec![0u8; total_blocks as usize * 512];
        img.read_blocks(0, &mut out).unwrap();
        assert_eq!(&out[0..chunk0.len()], &chunk0[..]);
        assert!(out[chunk0.len()..chunk0.len() * 2].iter().all(|&b| b == 0));
        assert_eq!(&out[chunk0.len() * 2..], &chunk2[..]);

        // Unaligned read inside chunk 2.
        let mut part = vec![0u8; 512];
        img.read_blocks(9, &mut part).unwrap();
        assert_eq!(&part[..], &chunk2[512..1024]);
        assert!(part.iter().all(|&b| b == 0xCD));

        // Out-of-range read must fail.
        assert!(img.read_blocks(12, &mut vec![0u8; 512]).is_err());

        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn out_of_order_append_is_rejected() {
        let path = temp_file("order");
        let mut w = ChunkedImageWriter::create(&path, 8, 4).unwrap();
        assert!(w.append_chunk(1, &[1u8; 512]).is_err());
        let _ = std::fs::remove_file(&path);
    }
}
