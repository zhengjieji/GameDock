//! Build one offline, unconditional flop response from a full checkpoint.
//! Input is a trusted local practice-library directory, never HTTP data.
use postflop_solver::{checkpoint, leg_with_profile, Profile};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{env, fs, io::Write, path::Path};
use strategy_engine::suits::canonical;

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let args: Vec<String> = env::args().collect();
    if args.len() != 3 || args[2].len() != 32 || !args[2].bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err("usage: flop_export <practice-library> <entry-id>".into());
    }
    let dir = Path::new(&args[1]);
    let name = &args[2];
    let data = fs::read(dir.join(format!("{name}.rrcp")))?;
    let raw = fs::read(dir.join(format!("{name}.flop")))?;
    let (id, mut request, initial): (String, Value, Value) = serde_json::from_slice(&raw)?;
    if id != *name || request["board"].as_array().map(Vec::len) != Some(3) {
        return Err("incorrect lesson".into());
    }
    let meta = checkpoint::open_metadata(&data, Profile::Workstation)?;
    let suits = canonical(&mut request);
    if meta.input != request || initial["iterations"] != meta.iterations {
        return Err("checkpoint settings or iteration differ from saved lesson".into());
    }

    // Restore every cell from the solver's own format and integrate all
    // remaining chances. No policy from another training run is substituted.
    let mut view = leg_with_profile(&data, &[], Profile::Workstation)?;
    suits.restore(&mut view);
    for key in [
        "nodes",
        "node_count",
        "iterations",
        "oop_ev",
        "ip_ev",
        "gap",
        "mean_gap_pct",
    ] {
        if view[key] != initial[key] {
            return Err(format!("unconditional projection differs in {key}").into());
        }
    }
    let quality = view["flop_quality"].take();
    if quality.as_object().map(|v| v.len()) != initial["nodes"].as_array().map(Vec::len) {
        return Err("incomplete response rows".into());
    }
    let output = json!({"id":id,"archive":format!("{:x}",Sha256::digest(&data)),
        "initial":format!("{:x}",Sha256::digest(&raw)), "flop_quality":quality});
    std::io::stdout()
        .lock()
        .write_all(&serde_json::to_vec(&output)?)?;
    Ok(())
}
