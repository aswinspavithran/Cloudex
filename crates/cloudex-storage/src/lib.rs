//! # cloudex-storage
//!
//! Virtual-disk tooling for Cloudex-OS.
//!
//! The browser emulator (Aero) persists guest disks as raw images inside the
//! Origin Private File System (OPFS). This crate provides the offline
//! companion for the same job: a **chunked, sparse on-disk container** (`.cdx`)
//! that can hold multi-gigabyte Windows 7 disks without storing zero blocks,
//! plus raw import/export and MBR/GPT inspection.
//!
//! ## Container format (`.cdx`, version 1)
//!
//! All integers are little-endian.
//!
//! ```text
//! Header (32 bytes):
//!   [0..4]    magic "CDX1"
//!   [4..6]    version (u16) = 1
//!   [6..8]    block size (u16) = 512
//!   [8..12]   reserved (u32) = 0
//!   [12..16]  chunk size in blocks (u32)
//!   [16..24]  total blocks (u64)
//!   [24..32]  chunk count (u64)
//!
//! Chunk table (chunk_count × 16 bytes):
//!   [0..8]    offset of chunk data in this file (u64); u64::MAX = hole (all zeros)
//!   [8..12]   stored length (u32)
//!   [12..16]  CRC-32/IEEE of the stored data (u32)
//!
//! Chunk data follows the table. Holes occupy no file space.
//! ```
//!
//! ## Usage
//!
//! ```
//! use cloudex_storage::chunk::{ChunkedImageWriter, ChunkedImage, DiskError};
//!
//! # fn main() -> Result<(), DiskError> {
//! let path = std::env::temp_dir().join("example.cdx");
//! let blocks_per_chunk = 2048; // 1 MiB chunks
//! let total_blocks = 2 * blocks_per_chunk as u64;
//!
//! let mut w = ChunkedImageWriter::create(&path, total_blocks, blocks_per_chunk)?;
//! let first = vec![0xABu8; blocks_per_chunk as usize * 512];
//! w.append_chunk(0, &first)?; // stored
//! w.append_chunk(1, &[0u8; 8])?; // short tail of zeros -> becomes a hole
//! w.finish()?;
//!
//! let img = ChunkedImage::open(&path)?;
//! assert_eq!(img.header().total_blocks, total_blocks);
//! assert_eq!(img.stored_chunks(), 1);
//! # Ok(())
//! # }
//! ```

pub mod chunk;
pub mod crc32;
pub mod mbr;

pub use chunk::{ChunkedImage, ChunkedImageWriter, DiskError, HEADER_SIZE as CHUNK_HEADER_SIZE};
pub use mbr::{detect_layout, parse_mbr, DiskLayout, MbrPartition};
