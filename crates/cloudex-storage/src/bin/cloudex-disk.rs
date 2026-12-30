//! `cloudex-disk` — offline virtual-disk utility for Cloudex-OS.
//!
//! Commands:
//!   cloudex-disk create   <out.cdx> <size-mib> [chunk-mib]   blank sparse disk
//!   cloudex-disk inspect  <file.cdx>                          header + holes + CRC
//!   cloudex-disk mbr      <disk-image.raw>                   partition summary
//!   cloudex-disk import   <in.raw> <out.cdx> [chunk-mib]     raw -> chunked
//!   cloudex-disk export   <in.cdx> <out.raw>                 chunked -> raw

use std::path::Path;
use std::process::ExitCode;

use cloudex_storage::chunk::{export_raw, import_raw, ChunkedImage, ChunkedImageWriter};
use cloudex_storage::mbr::{detect_layout, parse_mbr};

fn usage() -> ! {
    eprintln!(
        "usage: cloudex-disk <command> [args]
  create  <out.cdx> <size-mib> [chunk-mib]   create a blank sparse disk (default chunk 1 MiB)
  inspect <file.cdx>                          verify CRCs and print a summary
  mbr     <disk-image.raw>                    print the MBR partition table
  import  <in.raw> <out.cdx> [chunk-mib]      import a raw image (holes are discarded)
  export  <in.cdx> <out.raw>                  export to a raw image"
    );
    std::process::exit(2);
}

fn parse_mib(s: &str) -> u64 {
    s.parse().unwrap_or_else(|_| usage())
}

fn chunk_blocks_from_mib(chunk_mib: u32) -> u32 {
    chunk_mib * 2048 // MiB -> 512-byte blocks
}

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    match args.first().map(String::as_str) {
        Some("create") => {
            if args.len() < 4 {
                usage();
            }
            let out = Path::new(&args[1]);
            let size_mib = parse_mib(&args[2]) as u64;
            let chunk_mib: u32 = args.get(3).map(|s| s.parse().unwrap_or(1)).unwrap_or(1);
            let total_blocks = size_mib * 2048;
            match ChunkedImageWriter::create(out, total_blocks, chunk_blocks_from_mib(chunk_mib)) {
                Ok(w) => {
                    let h = w.finish().expect("empty disk must finish");
                    println!(
                        "created {} ({} blocks = {} MiB, {} chunks of {} MiB, all holes)",
                        out.display(),
                        h.total_blocks,
                        size_mib,
                        h.chunk_count,
                        chunk_mib
                    );
                    ExitCode::SUCCESS
                }
                Err(e) => {
                    eprintln!("error: {e}");
                    ExitCode::FAILURE
                }
            }
        }
        Some("inspect") => {
            if args.len() != 2 {
                usage();
            }
            match ChunkedImage::open(Path::new(&args[1])) {
                Ok(mut img) => {
                    let h = img.header();
                    println!("version:      {}", h.version);
                    println!("block size:   {}", h.block_size);
                    println!("total blocks: {}", h.total_blocks);
                    println!("size:         {} MiB", h.total_blocks * 512 / (1024 * 1024));
                    println!("chunk blocks: {}", h.chunk_blocks);
                    println!("chunks:       {} ({} stored, {} holes)",
                        h.chunk_count, img.stored_chunks(), h.chunk_count - img.stored_chunks());
                    match img.verify() {
                        Ok(0) => {
                            println!("crc:          OK (all stored chunks match)");
                            ExitCode::SUCCESS
                        }
                        Ok(n) => {
                            println!("crc:          {n} corrupted chunk(s)");
                            ExitCode::FAILURE
                        }
                        Err(e) => {
                            eprintln!("error: {e}");
                            ExitCode::FAILURE
                        }
                    }
                }
                Err(e) => {
                    eprintln!("error: {e}");
                    ExitCode::FAILURE
                }
            }
        }
        Some("mbr") => {
            if args.len() != 2 {
                usage();
            }
            let mut f = match std::fs::File::open(&args[1]) {
                Ok(f) => f,
                Err(e) => {
                    eprintln!("error: {e}");
                    return ExitCode::FAILURE;
                }
            };
            use std::io::Read;
            let mut first_1k = [0u8; 1024];
            if let Err(e) = f.read_exact(&mut first_1k) {
                eprintln!("error: {e}");
                return ExitCode::FAILURE;
            }
            println!("layout: {:?}", detect_layout(&first_1k));
            if let Some(parts) = parse_mbr(&first_1k[..512]) {
                if parts.is_empty() {
                    println!("MBR signature present, no partitions");
                }
                for p in parts {
                    println!(
                        "partition {}{} type 0x{:02X} start {} sectors {} ({} MiB)",
                        p.index,
                        if p.bootable { " (boot)" } else { "" },
                        p.partition_type,
                        p.start_lba,
                        p.sectors,
                        p.size_bytes() / (1024 * 1024)
                    );
                }
            }
            ExitCode::SUCCESS
        }
        Some("import") => {
            if args.len() < 3 {
                usage();
            }
            let chunk_mib: u32 = args.get(3).map(|s| s.parse().unwrap_or(1)).unwrap_or(1);
            match import_raw(Path::new(&args[1]), Path::new(&args[2]), chunk_blocks_from_mib(chunk_mib)) {
                Ok(blocks) => {
                    println!("imported {} blocks", blocks);
                    ExitCode::SUCCESS
                }
                Err(e) => {
                    eprintln!("error: {e}");
                    ExitCode::FAILURE
                }
            }
        }
        Some("export") => {
            if args.len() != 3 {
                usage();
            }
            match export_raw(Path::new(&args[1]), Path::new(&args[2])) {
                Ok(blocks) => {
                    println!("exported {} blocks", blocks);
                    ExitCode::SUCCESS
                }
                Err(e) => {
                    eprintln!("error: {e}");
                    ExitCode::FAILURE
                }
            }
        }
        _ => usage(),
    }
}
