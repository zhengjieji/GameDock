//! Offline, reproducible preflop policy builder. No external training files.
#[path = "training/equity.rs"]
mod equity;
#[path = "training/policy.rs"]
mod policy;
#[path = "../src/book/schema.rs"]
mod schema;

use schema::*;
use std::collections::HashMap;

/// Pack action counts once, then encode runs of equal policies. Deduplicate
/// whole blocks too (e.g. blind ratios often don't change a late all-in).
fn encode(charts: &[[Mix; CLASSES]], percentiles: &[u8]) -> Vec<u8> {
    let mut ids = HashMap::new();
    let mut dictionary = Vec::new();
    let mut blocks = HashMap::new();
    let mut offsets = Vec::new();
    let mut stream = Vec::new();
    for chart in charts {
        let mut packed = Vec::new();
        let mut start = 0;
        while start < CLASSES {
            let mix = chart[start];
            assert_eq!(mix.iter().sum::<u8>(), UNITS);
            let end = start + chart[start..].iter().take_while(|&&m| m == mix).count();
            let id = *ids.entry(mix).or_insert_with(|| {
                let id = u16::try_from(dictionary.len() / 5).unwrap();
                dictionary.extend_from_slice(&mix);
                id
            });
            packed.push((end - start) as u8);
            packed.extend_from_slice(&id.to_le_bytes());
            start = end;
        }
        let at = if let Some(&at) = blocks.get(&packed) {
            at
        } else {
            let at = stream.len() as u32;
            stream.extend_from_slice(&packed);
            blocks.insert(packed, at);
            at
        };
        offsets.extend_from_slice(&at.to_le_bytes());
    }
    let mut bytes = MAGIC.to_vec();
    for n in [BLOCKS, dictionary.len() / 5, SAMPLES] {
        bytes.extend_from_slice(&(n as u32).to_le_bytes());
    }
    bytes.extend_from_slice(&[0; 8]);
    assert_eq!(bytes.len(), HEADER);
    bytes.extend_from_slice(percentiles);
    bytes.extend_from_slice(&dictionary);
    bytes.extend_from_slice(&offsets);
    bytes.extend_from_slice(&stream);
    let sum = checksum(&bytes[HEADER..]);
    bytes[HEADER - 8..HEADER].copy_from_slice(&sum.to_le_bytes());
    println!(
        "{} blocks, {} unique, {} policies, {} bytes, fnv1a {sum:016x}",
        charts.len(),
        blocks.len(),
        ids.len(),
        bytes.len()
    );
    bytes
}

fn main() -> Result<(), String> {
    let now = std::time::Instant::now();
    let data = equity::train();
    eprintln!(
        "Equity grids trained in {:.2}s",
        now.elapsed().as_secs_f64()
    );
    let charts = policy::generate(&data);
    let pct = data
        .iter()
        .map(|e| (e.percentile * 255.).round() as u8)
        .collect::<Vec<_>>();
    let bytes = encode(&charts, &pct);
    let path = std::env::args()
        .nth(1)
        .unwrap_or_else(|| "crates/arena-bots/models/preflop-v1.rrb".into());
    if std::env::args().nth(2).as_deref() == Some("--verify") {
        if std::fs::read(&path).map_err(|e| e.to_string())? != bytes {
            return Err("Model bytes differ".into());
        }
        println!("Verified {path}");
    } else {
        std::fs::write(path, bytes).map_err(|e| e.to_string())?;
    }
    Ok(())
}
