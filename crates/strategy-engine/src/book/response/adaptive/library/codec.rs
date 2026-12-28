//! Lossless payload for the production fit only. The library envelope binds
//! the game, rule version, training seed and checksum. No deals or EVs here.
use super::*;

const MAX_CELLS: usize = 1 << 20;
const MAX_BYTES: usize = 64 << 20;
const MAX_BITS: u32 = 6 + 68 + 10 + 24; // See Line::root.
const INVALID: &str = "翻前策略库的策略数据无效";
const BAD_PATH: &str = "翻前策略库的应对路径无效";
const TOO_LARGE: &str = "翻前策略库的单项策略过大";
const EPS: f64 = 1e-12;

// Only the production rule set is implicit on disk. Destructure all
// fields so adding a new rule requires reviewing this representation.
fn production(r: Rules) -> bool {
    let Rules {
        respond,
        chart,
        close,
        aligned,
        root_reach,
        priced,
        merge_cover,
        fair,
        separate,
        informed,
        exploration,
        integrate_jam,
    } = r;
    let c = Rules::CURRENT;
    respond == c.respond
        && chart == c.chart
        && close == c.close
        && aligned == c.aligned
        && root_reach == c.root_reach
        && priced == c.priced
        && merge_cover == c.merge_cover
        && fair == c.fair
        && separate == c.separate
        && informed == c.informed
        && integrate_jam == c.integrate_jam
        && exploration.to_bits() == c.exploration.to_bits()
}

fn probabilities(row: &[f64]) -> bool {
    row.iter().all(|x| (0.0..=1.0).contains(x)) && (row.iter().sum::<f64>() - 1.).abs() <= EPS
}

fn validate_roots(fit: &Fitted, n: usize) -> Result<(), String> {
    let adjusted = fit.original.is_some();
    if !(2..=LIMIT).contains(&n)
        || !production(fit.rules)
        || fit.root.len() != CLASSES
        || fit
            .original
            .as_ref()
            .is_some_and(|rows| rows.len() != CLASSES)
        || fit.adjustment_per_class
            != if adjusted {
                (STEPS / 32).clamp(2, 256)
            } else {
                0
            }
    {
        return Err(INVALID.into());
    }
    let mut remaining = STEPS * LANES;
    for (k, r) in fit.root.iter().enumerate() {
        remaining = remaining.checked_sub(r.visits).ok_or(INVALID)?;
        if r.average.len() != n
            || !probabilities(&r.average)
            || r.regret.len() != n
            || !r.regret.iter().all(|x| x.is_finite())
            || !r.variation.is_finite()
            || r.variation < 0.
            || (r.visits == 0 && (r.variation != 0. || r.regret.iter().any(|&x| x != 0.)))
            || r.prior.len() != if adjusted { n } else { 0 }
            || !r.prior.iter().all(|x| (0.01..=1.01 + EPS).contains(x))
        {
            return Err(INVALID.into());
        }
        if let Some(original) = &fit.original {
            let old = &original[k];
            // Each pair can transfer at most p_i * p_j in adjust_openings.
            if old.len() != n
                || !probabilities(old)
                || old
                    .iter()
                    .zip(&r.average)
                    .any(|(&p, &q)| (q - p).abs() > p * (1. - p) + EPS)
            {
                return Err(INVALID.into());
            }
        }
    }
    if remaining != 0 {
        return Err(INVALID.into());
    }
    Ok(())
}

// Low nibble: non-zero coordinates (by bits, preserving negative zero).
// High nibble: optional 1-based coordinate recoverable *bit exactly* from
// the rest. Never normalize or round on either side of the codec.
fn mask(p: &Mass) -> u8 {
    let mut bits = 0;
    for (i, x) in p.iter().enumerate() {
        if x.to_bits() != 0 {
            bits |= 1u8 << i;
        }
    }
    for i in (0..4).rev() {
        if bits & (1 << i) != 0 {
            let mut rest = *p;
            rest[i] = 0.;
            if p[i].to_bits() == (1. - rest.iter().sum::<f64>()).to_bits() {
                return bits | ((i as u8 + 1) << 4);
            }
        }
    }
    bits
}

fn path_root(path: u128, n: usize) -> Result<(usize, u32), String> {
    let bits = 128 - path.leading_zeros();
    if !(6..=MAX_BITS).contains(&bits) {
        return Err(BAD_PATH.into());
    }
    let shift = bits - 6;
    let root = (path >> shift) as usize - 32;
    if root >= n {
        return Err(BAD_PATH.into());
    }
    Ok((root, shift))
}

// Reverse the prefix code in Line::push. A truncated final action is invalid.
fn next_action(path: u128, bits: &mut u32) -> Result<usize, String> {
    let mut bit = || {
        *bits = bits.checked_sub(1).ok_or(BAD_PATH)?;
        Ok::<_, String>(((path >> *bits) & 1) as usize)
    };
    if bit()? == 0 {
        Ok(1)
    } else if bit()? == 0 {
        Ok(0)
    } else {
        Ok(2 + bit()?)
    }
}

pub(super) fn encode(policy: &Fitted) -> Result<Vec<u8>, String> {
    let n = policy.root.first().ok_or(INVALID)?.average.len();
    validate_roots(policy, n)?;
    if policy.cells.len() > MAX_CELLS {
        return Err(TOO_LARGE.into());
    }
    let mut bytes = vec![n as u8];
    bytes.extend_from_slice(&(policy.adjustment_per_class as u16).to_le_bytes());
    bytes.extend_from_slice(&(policy.cells.len() as u32).to_le_bytes());
    for (k, r) in policy.root.iter().enumerate() {
        bytes.extend_from_slice(&(r.visits as u32).to_le_bytes());
        bytes.extend_from_slice(&r.variation.to_le_bytes());
        for x in r.regret.iter().chain(&r.average).chain(&r.prior) {
            bytes.extend_from_slice(&x.to_le_bytes());
        }
        if let Some(old) = &policy.original {
            for x in &old[k] {
                bytes.extend_from_slice(&x.to_le_bytes());
            }
        }
    }
    // Sort by (public path, class) independently of the HashMap's seed.
    // Within each public path store a class count and sparse rows only.
    let mut rows = Vec::new();
    rows.try_reserve_exact(policy.cells.len())
        .map_err(|_| TOO_LARGE)?;
    rows.extend(&policy.cells);
    rows.sort_unstable_by_key(|(key, _)| **key);
    let mut previous = 0;
    for group in rows.chunk_by(|a, b| a.0 .0 == b.0 .0) {
        let path = group[0].0 .0;
        let (_, mut bits) = path_root(path, n)?;
        while bits > 0 {
            next_action(path, &mut bits)?;
        }
        let delta = path - previous;
        let len = (128 - delta.leading_zeros()).div_ceil(8) as usize;
        bytes.push(len as u8);
        bytes.extend_from_slice(&delta.to_le_bytes()[..len]);
        bytes.push(group.len() as u8);
        previous = path;
        for &(&(_, class), p) in group {
            if class as usize >= CLASSES || !probabilities(p) {
                return Err(INVALID.into());
            }
            let tag = mask(p);
            bytes.extend_from_slice(&[class, tag]);
            for (i, x) in p.iter().enumerate() {
                if tag & (1 << i) != 0 && tag >> 4 != i as u8 + 1 {
                    bytes.extend_from_slice(&x.to_le_bytes());
                }
            }
        }
    }
    // Even a distinct 14-byte path and four explicit floats per cell fit.
    if bytes.len() > MAX_BYTES {
        return Err(TOO_LARGE.into());
    }
    Ok(bytes)
}

struct Reader<'a>(&'a [u8]);

impl Reader<'_> {
    fn take<const N: usize>(&mut self) -> Result<[u8; N], String> {
        let (head, rest) = self.0.split_first_chunk::<N>().ok_or(INVALID)?;
        self.0 = rest;
        Ok(*head)
    }
    fn byte(&mut self) -> Result<u8, String> {
        Ok(self.take::<1>()?[0])
    }
    fn row(&mut self, n: usize) -> Result<Vec<f64>, String> {
        (0..n)
            .map(|_| Ok(f64::from_le_bytes(self.take()?)))
            .collect()
    }
    fn path(&mut self, previous: u128) -> Result<u128, String> {
        let len = self.byte()? as usize;
        if !(1..=MAX_BITS.div_ceil(8) as usize).contains(&len) {
            return Err(BAD_PATH.into());
        }
        let (head, tail) = self.0.split_at_checked(len).ok_or(INVALID)?;
        self.0 = tail;
        if head[len - 1] == 0 {
            return Err(BAD_PATH.into());
        }
        let mut delta = [0; 16];
        delta[..len].copy_from_slice(head);
        previous
            .checked_add(u128::from_le_bytes(delta))
            .ok_or_else(|| BAD_PATH.into())
    }
    fn mass(&mut self, n: usize) -> Result<Mass, String> {
        let tag = self.byte()?;
        let omitted = (tag >> 4) as usize;
        if omitted > n || (tag & 15) >> n != 0 {
            return Err(INVALID.into());
        }
        let mut p = [0.; 4];
        for (i, v) in p[..n].iter_mut().enumerate() {
            if tag & (1 << i) != 0 && i + 1 != omitted {
                *v = f64::from_le_bytes(self.take()?);
            }
        }
        if omitted != 0 {
            p[omitted - 1] = 1. - p.iter().sum::<f64>();
        }
        if !probabilities(&p) || mask(&p) != tag {
            return Err(INVALID.into());
        }
        Ok(p)
    }
}

// Replay once per distinct public path, never per private class. Reuse the
// actual game rules for legality, short raises and merged covering actions.
fn response_width(game: &Game<'_>, start: &Hand, path: u128) -> Result<usize, String> {
    let (slot, mut bits) = path_root(path, game.options.len())?;
    let play = game.options[slot];
    if play == Play::Fold {
        return Err(BAD_PATH.into());
    }
    let mut h = start.clone();
    play.apply(&mut h, game.actor)?;
    let mut line = Rules::CURRENT.root(slot, play);
    loop {
        let seat = h.actor().ok_or(BAD_PATH)?;
        let d = h.decision(seat).ok_or(BAD_PATH)?;
        if !d.board.is_empty() {
            return Err(BAD_PATH.into());
        }
        let (moves, n, _) = Rules::CURRENT.responses(&h, line, d);
        if bits == 0 {
            return Ok(n);
        }
        let j = next_action(path, &mut bits)?;
        if j >= n {
            return Err(BAD_PATH.into());
        }
        moves[j].apply(&mut h, seat)?;
        line = line.push(j, moves[j]);
    }
}

pub(super) fn decode(bytes: &[u8], game: &Game<'_>) -> Result<Fitted, String> {
    if bytes.len() > MAX_BYTES {
        return Err(TOO_LARGE.into());
    }
    let mut input = Reader(bytes);
    let n = input.byte()? as usize;
    let adjustment_per_class = u16::from_le_bytes(input.take()?) as usize;
    let count = u32::from_le_bytes(input.take()?) as usize;
    let adjusted = game.options.iter().any(|p| matches!(p, Play::Raise(_)));
    if n != game.options.len()
        || !(2..=LIMIT).contains(&n)
        || adjusted != (adjustment_per_class > 0)
    {
        return Err(INVALID.into());
    }
    if count > MAX_CELLS {
        return Err(TOO_LARGE.into());
    }
    let mut policy = Fitted {
        rules: Rules::CURRENT,
        adjustment_per_class,
        root: Vec::with_capacity(CLASSES),
        original: adjusted.then(|| Vec::with_capacity(CLASSES)),
        cells: HashMap::new(),
    };
    for _ in 0..CLASSES {
        policy.root.push(Root {
            visits: u32::from_le_bytes(input.take()?) as usize,
            variation: f64::from_le_bytes(input.take()?),
            regret: input.row(n)?,
            average: input.row(n)?,
            prior: if adjusted { input.row(n)? } else { Vec::new() },
        });
        if let Some(old) = &mut policy.original {
            old.push(input.row(n)?);
        }
    }
    validate_roots(&policy, n)?;
    if adjusted {
        let mut expected: Vec<_> = (0..CLASSES).map(|_| Root::new(n)).collect();
        game.initialize_openings(&mut expected)?;
        for (a, b) in expected.iter().zip(&policy.root) {
            if a.prior
                .iter()
                .zip(&b.prior)
                .any(|(x, y)| (x - y).abs() > EPS)
            {
                return Err(INVALID.into());
            }
        }
    }
    // Each cell needs a class and a mask, each group at least three bytes.
    if input.0.len() < count * 2 + count.div_ceil(CLASSES) * 3 {
        return Err(INVALID.into());
    }
    let holes: [[u8; 2]; MAX] = std::array::from_fn(|i| [2 * i as u8, 2 * i as u8 + 1]);
    let start = game
        .hand
        .sample_public(&holes[..game.seats], &mut StdRng::seed_from_u64(0))?;
    policy.cells.try_reserve(count).map_err(|_| TOO_LARGE)?;
    let mut path = 0;
    while policy.cells.len() < count {
        path = input.path(path)?;
        let size = input.byte()? as usize;
        if !(1..=CLASSES.min(count - policy.cells.len())).contains(&size) {
            return Err(INVALID.into());
        }
        let width = response_width(game, &start, path)?;
        let mut prev = None;
        for _ in 0..size {
            let k = input.byte()?;
            if k as usize >= CLASSES || prev.is_some_and(|old| old >= k) {
                return Err(INVALID.into());
            }
            prev = Some(k);
            policy.cells.insert((path, k), input.mass(width)?);
        }
    }
    if !input.0.is_empty() {
        return Err(INVALID.into());
    }
    // In a two-seat game Shove::finish enumerates the entire caller range,
    // including classes with zero calls. Missing rows would use a cold prior.
    if game.seats == 2 && game.options.last() == Some(&Play::Jam) {
        let key = Line::root(n - 1).path;
        if (0..CLASSES).any(|k| !policy.cells.contains_key(&(key, k as u8))) {
            return Err(INVALID.into());
        }
    }
    Ok(policy)
}

#[cfg(test)]
#[path = "codec_tests.rs"]
mod tests;
