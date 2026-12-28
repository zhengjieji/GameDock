//! Joint distribution over actual two-card combinations, including the
//! unknown raiser during training and the dead cards of prior folders.
use super::{Holes, CLASSES, MAX};
use arena_bots::book::{class, embedded};
use arena_core::Observation;
use rand::{rngs::StdRng, Rng};

struct Weighted {
    seat: usize,
    alias: Vec<(f64, [u8; 2])>,
    prior: [f64; CLASSES],
    total: f64,
    single: [f64; 52],
    both: Vec<[f64; 52]>,
}

pub(super) struct Proposal {
    distribution: Weighted,
    inverse: [f64; CLASSES],
}

impl Weighted {
    // Walker alias sampling keeps each rejected combination inexpensive
    // even with a full table of independently weighted public ranges.
    fn new(seat: usize, prior: [f64; CLASSES], pairs: &[[u8; 2]]) -> Self {
        let total: f64 = pairs.iter().map(|&p| prior[class(p)]).sum();
        let mut small = Vec::new();
        let mut large = Vec::new();
        let mut single = [0.; 52];
        let mut both = vec![[0.; 52]; 52];
        let mut alias: Vec<_> = pairs
            .iter()
            .enumerate()
            .map(|(i, &pair)| {
                let p = prior[class(pair)] * pairs.len() as f64 / total;
                let [a, b] = pair.map(usize::from);
                single[a] += p;
                single[b] += p;
                both[a][b] = p;
                if p < 1. {
                    small.push(i);
                } else {
                    large.push(i);
                }
                (p, pair)
            })
            .collect();
        while !small.is_empty() && !large.is_empty() {
            let a = small.pop().unwrap();
            let b = large.pop().unwrap();
            alias[a].1 = pairs[b];
            alias[b].0 -= 1. - alias[a].0;
            if alias[b].0 < 1. {
                small.push(b);
            } else {
                large.push(b);
            }
        }
        Self {
            seat,
            prior,
            alias,
            total,
            both,
            single,
        }
    }

    // Sum of surviving proposal probabilities. Subtract blocked cards
    // once and add back the mass of holdings with both cards blocked.
    fn available(&self, mut used: u64) -> f64 {
        let mut remain = self.alias.len() as f64;
        while used != 0 {
            let a = used.trailing_zeros() as usize;
            used &= used - 1;
            remain -= self.single[a];
            let mut others = used;
            while others != 0 {
                remain += self.both[a][others.trailing_zeros() as usize];
                others &= others - 1;
            }
        }
        remain / self.alias.len() as f64
    }

    fn pick(&self, pairs: &[[u8; 2]], rng: &mut StdRng) -> [u8; 2] {
        let x = rng.gen::<f64>() * pairs.len() as f64;
        let i = x as usize;
        let (p, alternate) = self.alias[i];
        if x - (i as f64) < p {
            pairs[i]
        } else {
            alternate
        }
    }
}

pub(super) struct Ranges {
    pairs: Vec<[u8; 2]>,
    weighted: Vec<Weighted>,
    uniform: Vec<usize>,
}

fn mask([a, b]: [u8; 2]) -> u64 {
    (1 << a) | (1 << b)
}

fn draw(used: &mut u64, rng: &mut StdRng) -> u8 {
    loop {
        let card = rng.gen_range(0..52u8);
        let bit = 1 << card;
        if *used & bit == 0 {
            *used |= bit;
            return card;
        }
    }
}

/// Temper once after accumulating all of a seat's log likelihoods.
/// Used both to deal the public prefix and to infer a seat at the flop.
pub(super) fn prior_weights(log: [f64; CLASSES]) -> [f64; CLASSES] {
    let max = log.iter().copied().fold(f64::NEG_INFINITY, f64::max);
    log.map(|v| ((v - max) * 0.93).exp().max(0.002))
}

impl Ranges {
    pub(super) fn new(seats: usize, line: &[Observation]) -> Result<Self, String> {
        let book = embedded()?;
        let mut scores = vec![None; seats];
        for o in line {
            let row = scores[o.seat].get_or_insert([0.; CLASSES]);
            for (log, p) in row.iter_mut().zip(book.preflop_likelihoods(o)) {
                *log += p.ln();
            }
        }
        let pairs: Vec<_> = (0..52).flat_map(|b| (0..b).map(move |a| [a, b])).collect();
        let mut weighted = Vec::new();
        let mut uniform = Vec::new();
        for (seat, score) in scores.into_iter().enumerate() {
            let Some(row) = score else {
                uniform.push(seat);
                continue;
            };
            // Match the public-history model's tempering and likelihood floor.
            let weight = prior_weights(row);
            weighted.push(Weighted::new(seat, weight, &pairs));
        }
        // Detect unlikely combinations cheaply. Seat order cannot change
        // the distribution because any collision rejects the whole tuple.
        weighted.sort_by(|a, b| a.total.total_cmp(&b.total));
        Ok(Self {
            pairs,
            weighted,
            uniform,
        })
    }

    pub(super) fn prior(&self, seat: usize) -> [f64; CLASSES] {
        self.weighted
            .iter()
            .find(|d| d.seat == seat)
            .map_or([1.; CLASSES], |d| d.prior)
    }

    // Mix the actual hand-class prior with equal mass for all 169 classes.
    // Use the same importance correction as the shove-only proposal.
    pub(super) fn balanced(&self, hero: usize) -> Proposal {
        let prior = self.prior(hero);
        let mut count = [0.; CLASSES];
        for &cards in &self.pairs {
            count[class(cards)] += 1.;
        }
        let total: f64 = prior.iter().zip(count).map(|(v, n)| v * n).sum();
        let q: [f64; CLASSES] =
            std::array::from_fn(|i| 0.4 * prior[i] + 0.6 * total / (CLASSES as f64 * count[i]));
        let distribution = Weighted::new(hero, q, &self.pairs);
        let inverse = std::array::from_fn(|i| prior[i] * distribution.total / (total * q[i]));
        Proposal {
            distribution,
            inverse,
        }
    }

    // Oversample hands that actually jam. Keep support for every alternative
    // and return the inverse proposal factor for the regret updates.
    pub(super) fn proposal(&self, hero: usize, jam: [f64; CLASSES]) -> Proposal {
        let prior = self.prior(hero);
        let mut total = 0.;
        let mut mass = 0.;
        for &pair in &self.pairs {
            let i = class(pair);
            total += prior[i];
            mass += prior[i] * jam[i];
        }
        let mean = (mass / total).max(0.01);
        let q = jam.map(|p| 0.4 + 0.6 * p / mean);
        let w = std::array::from_fn(|i| prior[i] * q[i]);
        let distribution = Weighted::new(hero, w, &self.pairs);
        let inverse = q.map(|x| distribution.total / (total * x));
        Proposal {
            distribution,
            inverse,
        }
    }

    fn complete(&self, holes: &mut Holes, used: &mut u64, fixed: usize, rng: &mut StdRng) {
        for &seat in &self.uniform {
            if seat != fixed {
                holes[seat] = [draw(used, rng), draw(used, rng)];
            }
        }
    }

    // Sequential importance sampling. Each weighted seat is proposed
    // conditional on the cards already taken. Multiplying by its surviving
    // mass undoes this conditioning to recover the joint product target.
    // Uniform seats have a constant number of completions.
    pub(super) fn training(
        &self,
        proposal: &Proposal,
        rng: &mut StdRng,
        budget: &mut usize,
    ) -> Result<(Holes, u64, f64), String> {
        let mut holes = [[0; 2]; MAX];
        let hero = proposal.distribution.seat;
        holes[hero] = proposal.distribution.pick(&self.pairs, rng);
        let mut used = mask(holes[hero]);
        let mut weight = proposal.inverse[class(holes[hero])];
        for d in &self.weighted {
            if d.seat == hero {
                continue;
            }
            weight *= d.available(used);
            loop {
                *budget = budget
                    .checked_sub(1)
                    .ok_or("翻前范围冲突过多，无法可靠采样")?;
                let pair = d.pick(&self.pairs, rng);
                let taken = mask(pair);
                if used & taken == 0 {
                    holes[d.seat] = pair;
                    used |= taken;
                    break;
                }
            }
        }
        self.complete(&mut holes, &mut used, hero, rng);
        Ok((holes, used, weight))
    }

    // Independent evaluation uses exact rejection, never importance weights.
    pub(super) fn sample(
        &self,
        fixed: usize,
        cards: [u8; 2],
        rng: &mut StdRng,
        budget: &mut usize,
    ) -> Result<Holes, String> {
        self.rejection(Some((fixed, cards)), rng, budget)
    }

    // A free draw samples the whole joint range of the acting seat as
    // well. Fixing a uniformly random hero first would ignore the card
    // removal effect of the observed opponents on the hero's range.
    pub(super) fn rejection(
        &self,
        known: Option<(usize, [u8; 2])>,
        rng: &mut StdRng,
        budget: &mut usize,
    ) -> Result<Holes, String> {
        let mut holes = [[0; 2]; MAX];
        let fixed = known.map_or(MAX, |(seat, _)| seat);
        let taken = if let Some((seat, cards)) = known {
            holes[seat] = cards;
            mask(cards)
        } else {
            0
        };
        let mut used = self.weighted_except(fixed, taken, &mut holes, rng, budget)?;
        self.complete(&mut holes, &mut used, fixed, rng);
        Ok(holes)
    }

    fn weighted_except(
        &self,
        fixed: usize,
        taken: u64,
        holes: &mut Holes,
        rng: &mut StdRng,
        budget: &mut usize,
    ) -> Result<u64, String> {
        'retry: loop {
            // Bound total work on pathological prefixes. Never substitute
            // independent, overlapping or uniform hands on exhaustion.
            *budget = budget
                .checked_sub(1)
                .ok_or("翻前范围冲突过多，无法可靠采样")?;
            let mut used = taken;
            for d in &self.weighted {
                if d.seat == fixed {
                    continue;
                }
                let pair = d.pick(&self.pairs, rng);
                let taken = mask(pair);
                if used & taken != 0 {
                    continue 'retry;
                }
                holes[d.seat] = pair;
                used |= taken;
            }
            return Ok(used);
        }
    }

    // Integrate out all uniform seats, and sum over every compatible
    // combination of hero for EACH draw of the remaining weighted seats.
    // Normalizing only at the end keeps the removal effect of previously
    // folded hands, as well as the actor's own earlier public actions.
    pub(super) fn class_reach(
        &self,
        actor: usize,
        rng: &mut StdRng,
    ) -> Result<([f64; CLASSES], usize), String> {
        let prior = self.prior(actor);
        let opponents = self.weighted.iter().filter(|d| d.seat != actor).count();
        let samples = if opponents == 0 { 0 } else { 8192usize };
        let mut budget = samples * 512 + 4096;
        let masks: Vec<_> = self
            .pairs
            .iter()
            .map(|&cards| (mask(cards), class(cards)))
            .collect();
        let mut count = [0u64; CLASSES];
        let mut holes = [[0; 2]; MAX];
        for _ in 0..samples.max(1) {
            let used = self.weighted_except(actor, 0, &mut holes, rng, &mut budget)?;
            for &(cards, k) in &masks {
                count[k] += u64::from(used & cards == 0);
            }
        }
        let mass: [f64; CLASSES] = std::array::from_fn(|k| count[k] as f64 * prior[k]);
        let total: f64 = mass.iter().sum();
        Ok((mass.map(|v| v / total), samples))
    }
}

pub(super) fn board(mut used: u64, rng: &mut StdRng) -> [u8; 5] {
    std::array::from_fn(|_| draw(&mut used, rng))
}

#[cfg(test)]
mod tests {
    use super::*;
    use rand::SeedableRng;

    #[test]
    fn range_mass_counts_removal_before_normalizing() {
        let mut ranges = Ranges::new(3, &[]).unwrap();
        let mut rng = StdRng::seed_from_u64(21);
        let (base, draws) = ranges.class_reach(1, &mut rng).unwrap();
        assert_eq!(draws, 0);
        for (k, probability) in base.iter().enumerate() {
            let count = ranges.pairs.iter().filter(|&&p| class(p) == k).count();
            assert_eq!(*probability, count as f64 / 1326.);
        }
        // If the other seat holds exactly AA, exactly one AA combination
        // remains. Hero previously bet and is twice as likely to hold it.
        let aces = class([48, 49]);
        let opponent = std::array::from_fn(|k| if k == aces { 1. } else { 0. });
        let hero = std::array::from_fn(|k| if k == aces { 2. } else { 1. });
        ranges.uniform = vec![2];
        ranges.weighted = vec![
            Weighted::new(0, opponent, &ranges.pairs),
            Weighted::new(1, hero, &ranges.pairs),
        ];
        let (posterior, draws) = ranges.class_reach(1, &mut rng).unwrap();
        assert_eq!(draws, 8192);
        assert_eq!(posterior[aces], 2. / 1226.);
        assert_eq!(posterior[class([44, 48])], 2. / 1226.);
        assert_eq!(posterior[class([44, 49])], 6. / 1226.);
        assert_eq!(posterior[class([4, 5])], 6. / 1226.);
    }

    #[test]
    fn weighted_alias_and_inclusion_exclusion_match_combination_sums() {
        let ranges = Ranges::new(2, &[]).unwrap();
        let pairs = &ranges.pairs;
        let prior = std::array::from_fn(|i| if i % 7 == 0 { 1. } else { 0.002 });
        let range = Weighted::new(1, prior, pairs);
        let mut represented = [0.; CLASSES];
        for (&cards, &(p, other)) in pairs.iter().zip(&range.alias) {
            let fraction = p.clamp(0., 1.);
            represented[class(cards)] += fraction;
            represented[class(other)] += 1. - fraction;
        }
        for (i, actual) in represented.into_iter().enumerate() {
            let count = pairs.iter().filter(|&&c| class(c) == i).count();
            let expected = count as f64 * prior[i] / range.total;
            assert!((actual / pairs.len() as f64 - expected).abs() < 1e-12);
        }
        for blocked in [0, mask([0, 51]), 0xffff, 0xf000aaaaff000u64] {
            let direct: f64 = pairs
                .iter()
                .filter(|&&p| mask(p) & blocked == 0)
                .map(|&p| prior[class(p)])
                .sum();
            assert!((range.available(blocked) - direct / range.total).abs() < 1e-12);
        }
    }

    #[test]
    fn adaptive_draws_recover_exact_joint_range_with_overlapping_premiums() {
        let mut ranges = Ranges::new(2, &[]).unwrap();
        ranges.uniform.clear();
        let prior = std::array::from_fn(|i| if i == 0 || i == 1 { 1. } else { 0.003 });
        let premium = |c| class(c) <= 1;
        let mut joint = 0.;
        let mut both = 0.;
        for &a in &ranges.pairs {
            for &b in &ranges.pairs {
                if mask(a) & mask(b) == 0 {
                    let weight = prior[class(a)] * prior[class(b)];
                    joint += weight;
                    if premium(a) && premium(b) {
                        both += weight;
                    }
                }
            }
        }
        for i in 0..2 {
            ranges.weighted.push(Weighted::new(i, prior, &ranges.pairs));
        }
        let proposal = ranges.proposal(0, std::array::from_fn(|i| if i <= 1 { 0.9 } else { 0.1 }));
        let mut rng = StdRng::seed_from_u64(729);
        let mut budget = 200_000;
        let mut total = 0.;
        let mut premium_mass = 0.;
        for _ in 0..30_000 {
            let (cards, used, w) = ranges.training(&proposal, &mut rng, &mut budget).unwrap();
            assert_eq!(used.count_ones(), 4);
            total += w;
            if premium(cards[0]) && premium(cards[1]) {
                premium_mass += w;
            }
        }
        assert!((premium_mass / total - both / joint).abs() < 0.012);
    }
}
