// Shared by the offline generator and the runtime. A layout or policy change
// requires a new magic/version, even if the resulting byte length is unchanged.
pub const MAGIC: &[u8; 8] = b"RRBOOK01";
pub const DEPTHS: [f64; 8] = [5., 10., 15., 20., 30., 50., 100., 200.];
pub const RATIOS: [f64; 5] = [1. / 3., 0.4, 0.5, 2. / 3., 1.];
pub const ANTES: [f64; 3] = [0., 0.125, 0.25];
pub const CONTEXTS: [&str; 10] = [
    "unopened",
    "limped",
    "multi_limp",
    "small_open",
    "open",
    "overcall",
    "three_bet",
    "four_bet",
    "shove",
    "multi_shove",
];
pub const CLASSES: usize = 169;
pub const BLOCKS: usize = 44 * DEPTHS.len() * RATIOS.len() * ANTES.len() * CONTEXTS.len();
pub const UNITS: u8 = 32;
pub const SAMPLES: usize = 8192;
pub const HEADER: usize = 28;
pub type Mix = [u8; 5]; // fold, check/call, smaller raise, larger raise, jam

pub fn class([a, b]: [u8; 2]) -> usize {
    let (hi, lo) = (12 - a.max(b) / 4, 12 - a.min(b) / 4);
    if a % 4 == b % 4 {
        (hi * 13 + lo) as usize
    } else {
        (lo * 13 + hi) as usize
    }
}

pub fn index(
    n: usize,
    pos: usize,
    depth: usize,
    ratio: usize,
    ante: usize,
    context: usize,
) -> usize {
    let seat = n * (n - 1) / 2 - 1 + pos;
    (((seat * DEPTHS.len() + depth) * RATIOS.len() + ratio) * ANTES.len() + ante) * CONTEXTS.len()
        + context
}

/// Accidental-corruption check for reproducible locally generated files.
pub fn checksum(bytes: &[u8]) -> u64 {
    bytes.iter().fold(0xcbf29ce484222325u64, |x, &b| {
        (x ^ u64::from(b)).wrapping_mul(0x100000001b3)
    })
}
