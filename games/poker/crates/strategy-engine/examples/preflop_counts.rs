//! Exhaustive heads-up preflop showdown counts. No sampled cards or policies.
//!
//! cargo run --release --locked -p strategy-engine --example preflop_counts
//! Append -- --verify to regenerate in memory and compare every byte.
//! Optional arguments: --threads N (1..=16), --output PATH.
use arena_core::hand_rank;
use std::{env, fs, path::PathBuf, thread, time::Instant};

// Use the exact class order used by the live strategy book.
#[allow(dead_code)]
#[path = "../../arena-bots/src/book/schema.rs"]
mod schema;
use schema::{class, CLASSES};

const MAGIC: &[u8; 8] = b"RRHU169A";
const CELLS: usize = CLASSES * CLASSES;
const RUNOUTS: u64 = 48 * 47 * 46 * 45 * 44 / 120;
const BOARDS: u64 = 52 * 51 * 50 * 49 * 48 / 120;
const DEALS: u64 = (52 * 51 / 2) * (50 * 49 / 2) * RUNOUTS;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
struct Counts {
    wins: u64,
    ties: u64,
}

fn boards(mut visit: impl FnMut([u8; 5])) {
    for a in 0..48 {
        for b in a + 1..49 {
            for c in b + 1..50 {
                for d in c + 1..51 {
                    for e in d + 1..52 {
                        visit([a, b, c, d, e]);
                    }
                }
            }
        }
    }
}

fn mask(cards: &[u8]) -> u64 {
    cards.iter().fold(0, |m, &id| m | 1 << id)
}

// A board is exactly four sets of ranks, one per suit. Sorting these masks
// gives one representative. Permuting suits preserves both rank and class.
// The stabilizer contains every permutation of each run of equal masks,
// including the empty suits. Its order is the product of their factorials.
fn orbit(board: [u8; 5]) -> u64 {
    let mut suits = [0u16; 4];
    for c in board {
        suits[(c % 4) as usize] |= 1 << (c / 4);
    }
    if !suits.is_sorted() {
        return 0;
    }
    let mut weight = 24;
    for equal in suits.chunk_by(|a, b| a == b) {
        for divisor in 2..=equal.len() {
            weight /= divisor as u64;
        }
    }
    weight
}

struct Hole {
    cards: [u8; 2],
    mask: u64,
}

fn holdings() -> Vec<Vec<Hole>> {
    let mut classes: Vec<Vec<Hole>> = (0..CLASSES).map(|_| Vec::new()).collect();
    for a in 0..51 {
        for b in a + 1..52 {
            let cards = [a, b];
            classes[class(cards)].push(Hole {
                cards,
                mask: mask(&cards),
            });
        }
    }
    classes
}

fn rank(board: [u8; 5], [a, b]: [u8; 2]) -> u64 {
    let [c, d, e, f, g] = board;
    let [h, i, j, k, l, m] = hand_rank(&[c, d, e, f, g, a, b]).unwrap();
    u64::from_be_bytes([0, 0, h, i, j, k, l, m])
}

// All members of a group have identical outcomes against any fixed hand.
// For different groups each illegal pair shares exactly one card. For a
// group's diagonal the same hand shares both cards with itself.
struct Group {
    rank: u64,
    class: usize,
    count: u64,
    mask: u64,
    hits: [u8; 52],
}

fn overlap(a: &Group, b: &Group) -> u64 {
    let mut common = a.mask & b.mask;
    let mut conflicts = 0;
    while common != 0 {
        let card = common.trailing_zeros() as usize;
        common &= common - 1;
        conflicts += u64::from(a.hits[card]) * u64::from(b.hits[card]);
    }
    conflicts
}

fn accumulate(
    board: [u8; 5],
    weight: u64,
    classes: &[Vec<Hole>],
    groups: &mut Vec<Group>,
    counts: &mut [Counts],
) {
    groups.clear();
    let used = mask(&board);
    for (class, holes) in classes.iter().enumerate() {
        let start = groups.len();
        for h in holes {
            if h.mask & used != 0 {
                continue;
            }
            let rank = rank(board, h.cards);
            let group = if let Some(id) = groups[start..].iter().position(|g| g.rank == rank) {
                &mut groups[start + id]
            } else {
                groups.push(Group {
                    rank,
                    class,
                    count: 0,
                    mask: 0,
                    hits: [0; 52],
                });
                groups.last_mut().unwrap()
            };
            group.count += 1;
            group.mask |= h.mask;
            for card in h.cards {
                group.hits[card as usize] += 1;
            }
        }
    }
    groups.sort_unstable_by_key(|g| g.rank);
    for (i, a) in groups.iter().enumerate() {
        let row = a.class * CLASSES;
        // Add back n self-pairs after the two shared cards subtracted them
        // twice. The diagonal tie total counts both seat assignments.
        let diagonal = a.count * (a.count + 1) - overlap(a, a);
        counts[row + a.class].ties += diagonal * weight;
        for b in &groups[..i] {
            let deals = (a.count * b.count - overlap(a, b)) * weight;
            if a.rank == b.rank {
                counts[row + b.class].ties += deals;
                counts[b.class * CLASSES + a.class].ties += deals;
            } else {
                // Sorted ascending, so a wins. Reversing the seats produces
                // the corresponding loss, which is implicit in the file.
                counts[row + b.class].wins += deals;
            }
        }
    }
}

fn generate(classes: &[Vec<Hole>], workers: usize) -> Vec<Counts> {
    let mut reps = Vec::new();
    boards(|b| {
        let w = orbit(b);
        if w != 0 {
            reps.push((b, w));
        }
    });
    assert_eq!(reps.len(), 134_459);
    assert_eq!(reps.iter().map(|(_, w)| w).sum::<u64>(), BOARDS);
    println!(
        "boards={BOARDS} representatives={} threads={workers}",
        reps.len()
    );
    let mut merged = vec![Counts::default(); CELLS];
    thread::scope(|scope| {
        let reps = &reps;
        let mut handles = Vec::new();
        for shard in 0..workers {
            handles.push(scope.spawn(move || {
                let mut local = vec![Counts::default(); CELLS];
                let mut groups = Vec::with_capacity(1081);
                for &(board, weight) in reps.iter().skip(shard).step_by(workers) {
                    accumulate(board, weight, classes, &mut groups, &mut local);
                }
                local
            }));
        }
        for handle in handles {
            for (to, from) in merged.iter_mut().zip(handle.join().unwrap()) {
                to.wins += from.wins;
                to.ties += from.ties;
            }
        }
    });
    merged
}

fn validate(table: &[Counts], classes: &[Vec<Hole>]) {
    let (mut wins, mut ties) = (0, 0);
    for (i, left) in classes.iter().enumerate() {
        for (j, right) in classes.iter().enumerate() {
            let mut pairs = 0;
            for a in left {
                for b in right {
                    pairs += u64::from(a.mask & b.mask == 0);
                }
            }
            let forward = table[i * CLASSES + j];
            let reverse = table[j * CLASSES + i];
            assert_eq!(forward.ties, reverse.ties, "tie asymmetry at ({i},{j})");
            assert_eq!(
                forward.wins + reverse.wins + forward.ties,
                pairs * RUNOUTS,
                "outcome count at ({i},{j})"
            );
            wins += forward.wins;
            ties += forward.ties;
        }
    }
    assert_eq!(wins * 2 + ties, DEALS);
    println!("cells={CELLS} wins={wins} ties={ties} losses={wins} deals={DEALS}");
}

fn encode(counts: &[Counts]) -> Vec<u8> {
    let mut bytes = Vec::with_capacity(8 + CELLS * 16);
    bytes.extend_from_slice(MAGIC);
    for c in counts {
        bytes.extend_from_slice(&c.wins.to_le_bytes());
        bytes.extend_from_slice(&c.ties.to_le_bytes());
    }
    bytes
}

// Independent check: fix both hands and enumerate every legal board with
// neither suit reduction on the board nor grouping of the seven-card ranks.
fn verify_matchup(table: &[Counts], name: &str, left: [u8; 2], right: &[([u8; 2], u64)]) {
    let column = class(right[0].0);
    let mut direct = Counts::default();
    let mut pairs = 0;
    for &(other, weight) in right {
        assert_eq!(class(other), column);
        let used = mask(&left) | mask(&other);
        assert_eq!(used.count_ones(), 4);
        let mut n = 0;
        boards(|b| {
            if mask(&b) & used == 0 {
                n += 1;
                let (x, y) = (rank(b, left), rank(b, other));
                direct.wins += weight * u64::from(x > y);
                direct.ties += weight * u64::from(x == y);
            }
        });
        assert_eq!(n, RUNOUTS);
        pairs += weight;
    }
    assert_eq!(table[class(left) * CLASSES + column], direct);
    println!(
        "{name} pairs={pairs} wins={} ties={}",
        direct.wins, direct.ties
    );
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let started = Instant::now();
    let mut path = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("models/hu169-v1.bin");
    let mut verify = false;
    let mut workers = thread::available_parallelism().map_or(1, |n| n.get().min(12));
    let mut args = env::args().skip(1);
    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--threads" => workers = args.next().ok_or("missing thread count")?.parse()?,
            "--output" => path = PathBuf::from(args.next().ok_or("missing output path")?),
            "--verify" => verify = true,
            _ => return Err("expected [--verify] [--threads 1..16] [--output PATH]".into()),
        }
    }
    if !(1..=16).contains(&workers) {
        return Err("expected 1..16 workers".into());
    }
    let existing = if verify { Some(fs::read(&path)?) } else { None };
    let classes = holdings();
    let table = generate(&classes, workers);
    validate(&table, &classes);
    // Six suited choices for AA. KK shares two, one, or no suits with AA.
    verify_matchup(
        &table,
        "AA vs KK",
        [48, 49],
        &[([44, 45], 6), ([44, 46], 24), ([46, 47], 6)],
    );
    verify_matchup(&table, "AA vs AA", [48, 49], &[([50, 51], 6)]);
    // For each of 12 offsuit AKs, the opponent can match both suits in
    // reverse order, match only one (2+2 ways), or use two new suits (2).
    verify_matchup(
        &table,
        "AKo vs AKo",
        [48, 45],
        &[
            ([49, 44], 12),
            ([49, 46], 24),
            ([50, 44], 24),
            ([50, 47], 24),
        ],
    );
    // Suited hands sharing an ace must always use two different suits.
    verify_matchup(&table, "AKs vs AQs", [51, 47], &[([48, 40], 12)]);
    let data = encode(&table);
    if let Some(old) = existing {
        if old != data {
            return Err("file differs from exhaustive counts".into());
        }
    } else {
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent)?;
        }
        fs::write(&path, &data)?;
    }
    println!(
        "{} {} bytes={} checksum={:016x} seconds={:.3}",
        if verify { "verified" } else { "wrote" },
        path.display(),
        data.len(),
        schema::checksum(&data),
        started.elapsed().as_secs_f64()
    );
    Ok(())
}
