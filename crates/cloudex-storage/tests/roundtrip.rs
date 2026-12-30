//! End-to-end tests for the `.cdx` container: raw import -> read -> export.

use cloudex_storage::chunk::{export_raw, import_raw, ChunkedImage};
use std::fs;
use std::path::PathBuf;

fn temp(name: &str, ext: &str) -> PathBuf {
    std::env::temp_dir().join(format!("cloudex-e2e-{name}-{}.{}", std::process::id(), ext))
}

#[test]
fn import_raw_creates_holes_and_export_restores_bytes() {
    let raw = temp("src", "raw");
    let cdx = temp("img", "cdx");
    let out = temp("dst", "raw");

    // 3 MiB raw image: first MiB patterned, second MiB zeros, third MiB pattern.
    let mib = 1024 * 1024usize;
    let mut raw_data = Vec::with_capacity(3 * mib);
    raw_data.extend((0..mib).map(|i| (i % 256) as u8));
    raw_data.extend(std::iter::repeat(0u8).take(mib));
    raw_data.extend((0..mib).map(|i| ((i * 7) % 256) as u8));
    fs::write(&raw, &raw_data).unwrap();

    let blocks = import_raw(&raw, &cdx, 2048).unwrap();
    assert_eq!(blocks, 3 * mib as u64 / 512);

    let mut img = ChunkedImage::open(&cdx).unwrap();
    assert_eq!(img.header().total_blocks, blocks);
    // Only the first and third MiB chunks occupy space.
    assert_eq!(img.stored_chunks(), 2);
    assert_eq!(img.verify().unwrap(), 0);

    export_raw(&cdx, &out).unwrap();
    let restored = fs::read(&out).unwrap();
    assert_eq!(restored.len(), raw_data.len());
    assert_eq!(restored, raw_data);

    let _ = fs::remove_file(&raw);
    let _ = fs::remove_file(&cdx);
    let _ = fs::remove_file(&out);
}
