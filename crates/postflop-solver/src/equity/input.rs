use super::{Entry, Request, Sum, PRECISION};

pub(super) struct Hand {
    pub cards: [u8; 2],
    pub mask: u64,
    pub weight: [f64; 2],
    pub compatible: [Sum; 2],
}

pub(super) struct Ranges {
    pub hands: Vec<Hand>,
    pub labels: [Vec<(String, usize)>; 2],
    pub pairs: usize,
    pub mass: f64,
}

fn card(s: &[u8]) -> Result<u8, String> {
    let &[rank, suit] = s else {
        return Err("Expected a card such as As".into());
    };
    let r = b"23456789TJQKA"
        .iter()
        .position(|&c| c == rank)
        .ok_or("Invalid rank")?;
    let t = b"cdhs"
        .iter()
        .position(|&c| c == suit)
        .ok_or("Invalid suit")?;
    Ok((r * 4 + t) as u8)
}

fn range(
    entries: &[Entry],
    seat: usize,
    mask: u64,
    indices: &mut [usize; 52 * 52],
    hands: &mut Vec<Hand>,
) -> Result<Vec<(String, usize)>, String> {
    let available = 52 - mask.count_ones() as usize;
    if entries.is_empty() || entries.len() > available * (available - 1) / 2 {
        return Err("Expected a non-empty range of distinct unblocked hands".into());
    }
    let mut labels = Vec::with_capacity(entries.len());
    for entry in entries {
        let (label, weight) = match entry {
            Entry::Bare(s) => (s, 1.),
            Entry::Weighted { combo, weight } => (combo, *weight),
        };
        if !weight.is_finite() || weight <= 0. || label.len() != 4 {
            return Err("Expected a combo such as AsKd and positive finite weight".into());
        }
        let (a, b) = label.as_bytes().split_at(2);
        let mut cards = [card(a)?, card(b)?];
        cards.sort_unstable();
        let key = usize::from(cards[0]) * 52 + usize::from(cards[1]);
        let holding = (1u64 << cards[0]) | (1u64 << cards[1]);
        if cards[0] == cards[1] || holding & mask != 0 {
            return Err(format!("Invalid or blocked combo {label}"));
        }
        if indices[key] == usize::MAX {
            indices[key] = hands.len();
            hands.push(Hand {
                cards,
                mask: holding,
                weight: [0.; 2],
                compatible: [Sum::default(); 2],
            });
        }
        let i = indices[key];
        if hands[i].weight[seat] != 0. {
            return Err(format!("Duplicate combo {label}"));
        }
        hands[i].weight[seat] = weight;
        labels.push((label.clone(), i));
    }
    // Check normalized support without summing unscaled large priors or
    // rounding any weights used by the actual joint computation.
    let (mut min, mut max) = (f64::MAX, 0f64);
    for &(_, i) in &labels {
        let w = hands[i].weight[seat];
        min = min.min(w);
        max = max.max(w);
    }
    let mass = labels
        .iter()
        .map(|&(_, i)| hands[i].weight[seat] / max)
        .sum::<f64>();
    if (min / max) / mass == 0. {
        return Err(PRECISION.into());
    }
    Ok(labels)
}

fn exponent(w: f64) -> i32 {
    let bits = w.to_bits();
    let exp = (bits >> 52) as i32;
    if exp == 0 {
        -1074 + (63 - bits.leading_zeros()) as i32
    } else {
        exp - 1023
    }
}

fn rescale(mut x: f64, mut shift: i32) -> f64 {
    while shift != 0 {
        let step = shift.clamp(-1022, 1023);
        x *= f64::from_bits(((step + 1023) as u64) << 52);
        shift -= step;
    }
    x
}

impl Ranges {
    fn weight(&mut self) -> Result<(), String> {
        // Inspect exponents without multiplying raw likelihoods. In deep
        // lines a product may underflow even when every posterior is large.
        let [left, right] = &self.labels;
        let mut supported = vec![[false; 2]; self.hands.len()];
        let mut upper = [i32::MAX; 2];
        let mut lower = [i32::MIN; 2];
        let (mut max_pair, mut min_pair) = (i32::MIN, i32::MAX);
        for &(_, i) in left {
            let h = &self.hands[i];
            let a = exponent(h.weight[0]);
            for &(_, j) in right {
                let opp = &self.hands[j];
                if h.mask & opp.mask != 0 {
                    continue;
                }
                let pair = a + exponent(opp.weight[1]);
                max_pair = max_pair.max(pair);
                min_pair = min_pair.min(pair);
                supported[i][0] = true;
                supported[j][1] = true;
                self.pairs += 1;
            }
        }
        if self.pairs == 0 {
            return Err("No compatible opponent combinations".into());
        }
        for (h, live) in self.hands.iter_mut().zip(&supported) {
            for p in 0..2 {
                if !live[p] {
                    h.weight[p] = 0.;
                    continue;
                }
                let exp = exponent(h.weight[p]);
                lower[p] = lower[p].max(-1000 - exp);
                upper[p] = upper[p].min(970 - exp);
            }
        }
        // At most 1,176 hands per side and 1,176 final boards. Leave
        // exponent headroom for all marginal sums and joint products.
        let both = (950 - max_pair).min(upper[0] + upper[1]);
        let low = lower[0].max(both - upper[1]);
        let high = upper[0].min(both - lower[1]);
        if low > high || min_pair + both < -1000 {
            return Err(PRECISION.into());
        }
        let oop = ((both + upper[0] - upper[1]) / 2).clamp(low, high);
        for h in &mut self.hands {
            h.weight = [rescale(h.weight[0], oop), rescale(h.weight[1], both - oop)];
        }
        // One positive pass over the input pairs gives exact support and
        // stable conditionals, including hands blocked by all but one rival.
        for &(_, i) in left {
            for &(_, j) in right {
                if self.hands[i].mask & self.hands[j].mask != 0 {
                    continue;
                }
                let [w, v] = [self.hands[i].weight[0], self.hands[j].weight[1]];
                self.hands[i].compatible[0].add(v);
                self.hands[j].compatible[1].add(w);
            }
        }
        let mut mass = Sum::default();
        for h in &self.hands {
            mass.add(h.weight[0] * h.compatible[0].value);
        }
        self.mass = mass.value;
        Ok(())
    }
}

pub(super) fn prepare(q: &Request) -> Result<([u8; 5], Vec<u8>, Ranges), String> {
    if !(3..=5).contains(&q.board.len()) {
        return Err("Expected a flop, turn or river board".into());
    }
    let mut board = [0u8; 5];
    let mut seen = 0u64;
    for (dest, text) in board.iter_mut().zip(&q.board) {
        *dest = card(text.as_bytes())?;
        let bit = 1u64 << *dest;
        if seen & bit != 0 {
            return Err("Duplicate board card".into());
        }
        seen |= bit;
    }
    let deck = (0..52).filter(|id| seen & (1u64 << id) == 0).collect();
    let mut hands = Vec::new();
    let mut indices = [usize::MAX; 52 * 52];
    let labels = [
        range(&q.oop, 0, seen, &mut indices, &mut hands)?,
        range(&q.ip, 1, seen, &mut indices, &mut hands)?,
    ];
    let mut ranges = Ranges {
        hands,
        labels,
        pairs: 0,
        mass: 0.,
    };
    ranges.weight()?;
    Ok((board, deck, ranges))
}
