//! Map a public preflop action to an observation likelihood for each class.
//! Use exactly the same position, effective depth, sizing and legality rules
//! as live lookup. No access to an actor's cards when projecting the market.
use super::{nearest, Book, Market, Spot, ANTES, CLASSES, DEPTHS, RATIOS, UNITS};
use arena_core::{Hand, Observation, PublicDecision};

impl Spot {
    pub(super) fn from_observation(o: &Observation) -> Self {
        Self::from_public(o.public_decision(), o.raises_before)
    }

    fn from_public(o: PublicDecision<'_>, raises: usize) -> Self {
        let n = o.seats.len();
        let i = o.seat;
        let p = (i + n - (o.button + if n == 2 { 0 } else { 3 }) % n) % n;
        let bb = o.stakes.bb;
        let hero = o.seats[i];
        let others = || {
            o.seats
                .iter()
                .enumerate()
                .filter(|(j, s)| *j != i && !s.folded)
        };
        let high = others().map(|(_, s)| s.bet).max().unwrap();
        let equal = others().filter(|(_, s)| s.bet == high).count();
        let jam = others().any(|(_, s)| s.bet == high && s.stack == 0);
        let bb_seat = (o.button + if n == 2 { 1 } else { 2 }) % n;
        let limpers = others()
            .filter(|(j, s)| *j != bb_seat && s.bet == bb)
            .count();
        let effective = others()
            .map(|(_, s)| s.bet + s.stack)
            .max()
            .unwrap()
            .min(hero.bet + hero.stack);
        let actual_depth = (effective + o.stakes.ante) as f64 / bb as f64;
        let sb_ratio = o.stakes.sb as f64 / bb as f64;
        let ante_ratio = o.stakes.ante as f64 / bb as f64;
        let (min, max) = o.full_raise.unwrap_or((0, 0));
        let context = Market {
            call: o.call,
            stack: hero.stack,
            jam,
            high,
            bb,
            equal,
            limpers,
            raises,
            bet: hero.bet,
        }
        .context();
        let depth = nearest(&DEPTHS, actual_depth);
        let ratio = nearest(&RATIOS, sb_ratio);
        let ante = nearest(&ANTES, ante_ratio);
        Self {
            n,
            p,
            h: 0,
            context,
            depth,
            ratio,
            ante,
            exact: actual_depth == DEPTHS[depth]
                && sb_ratio == RATIOS[ratio]
                && ante_ratio == ANTES[ante],
            actual_depth,
            bb,
            call: o.call,
            price: hero.bet + o.call,
            pot: o.pot,
            limpers,
            min,
            max,
            can_jam: o.can_jam,
        }
    }
}

impl Spot {
    fn group(&self, mix: super::Mix) -> [u8; 4] {
        let mut units = [0; 4];
        self.distribute(mix, |action, _, weight| {
            let index = match action {
                "fold" => 0,
                "check" | "call" => 1,
                "raise_to" => 2,
                "all_in" => 3,
                _ => unreachable!("unknown chart action"),
            };
            units[index] += weight;
        });
        units
    }
}

fn fractions(units: [u8; 4]) -> [f64; 4] {
    units.map(|w| f64::from(w) / f64::from(UNITS))
}

/// Relative discount on a call versus the representative chart spot.
/// A negative value means the current call is more expensive.
#[derive(Clone, Copy)]
struct Quote(f64);

impl Quote {
    fn new(hand: &Hand, public: PublicDecision<'_>, s: &Spot) -> Option<Self> {
        // No adjustment to free checks, limps or unopened pots.
        if s.call == 0 || s.context < 3 {
            return None;
        }
        // Match the generator's position() in examples/training/policy.rs.
        // Measure both prices in cost / pot AFTER the call. The caller's
        // earlier chips cancel out of the reference pot, but not the cost.
        let cap = DEPTHS[s.depth] - ANTES[s.ante];
        let price = [2.25_f64, 3.5, 3., 9., 22., cap, cap][s.context - 3].min(cap);
        let blind = if s.p + 1 == s.n {
            1.
        } else if s.p + 2 == s.n {
            RATIOS[s.ratio]
        } else {
            0.
        };
        let old = match s.context {
            6 => blind.max(2.25),
            7 => blind.max(7.).min(cap / 2.),
            _ => blind,
        };
        let previous = if matches!(s.context, 5 | 9) && s.n > 2 {
            2
        } else {
            1
        };
        let behind = (s.n - 1 - s.p)
            .min(s.n - 1 - previous)
            .min(if s.context >= 6 { 1 } else { 8 });
        let blinds = match behind {
            0 => 0.,
            1 => 1.,
            _ => 1. + RATIOS[s.ratio],
        };
        let after = price * (1 + previous) as f64 + blinds + s.n as f64 * ANTES[s.ante];
        let reference = (price - old) / after;

        let layers = hand.call_layers(public.seat)?;
        let cost = s.call.saturating_sub(layers.net[0]);
        // Use the chips already in each eligible layer net of showdown
        // rake. Compare layers with a different field to the reference by
        // their equal shares. This is a prior, not an equity calculation.
        // A deeper seat that still owes a call is counted by call_layers
        // in every layer. As in the chart we do not assume that seat calls.
        let pending = public
            .seats
            .iter()
            .enumerate()
            .filter(|(i, t)| {
                *i != public.seat && !t.folded && t.bet < s.price && t.bet + t.stack >= s.price
            })
            .count();
        let eligible = layers
            .net
            .iter()
            .enumerate()
            .skip(1)
            .map(|(k, &chips)| {
                let opponents = k.saturating_sub(pending).max(1);
                chips as f64 * (1 + previous) as f64 / (1 + opponents) as f64
            })
            .sum::<f64>();
        let shift = if cost == 0 {
            1.
        } else if eligible == 0. {
            -1.
        } else {
            let actual = cost as f64 / eligible;
            (reference - actual) / reference.max(actual)
        };
        (shift.abs() > 1e-12).then_some(Self(shift))
    }

    fn apply(self, mut p: [f64; 4], percentile: u8) -> [f64; 4] {
        let strength = 1. - f64::from(percentile) / 255.;
        let d = self.0.abs();
        // On a discount d, release between d² and 1-(1-d)² of the folds,
        // strongest hands first. On a premium protect the top of the range.
        // Do not create raises or move mass between raise sizes.
        let transfer = if self.0 > 0. {
            p[0] * (d * (d + 2. * (1. - d) * strength)).min(1.)
        } else if self.0 == -1. {
            // A positive call into a pot consumed entirely by rake.
            -p[1]
        } else {
            -p[1] * d * (1. - strength * strength)
        };
        p[0] -= transfer;
        p[1] += transfer;
        p
    }
}

/// Projected response weights for one public betting history. Contains
/// neither a dealt holding nor a learned policy.
pub struct ResponseChart {
    rows: [[u8; 4]; CLASSES],
    quote: Option<(Quote, [u8; CLASSES])>,
}

impl ResponseChart {
    /// Fold, passive, ordinary raise, jam. Applies the quote only for a
    /// chart requested through [Book::priced_response_chart].
    pub fn prior(&self, class: usize) -> Option<[f64; 4]> {
        let p = fractions(*self.rows.get(class)?);
        Some(match &self.quote {
            Some((q, percentiles)) => q.apply(p, percentiles[class]),
            None => p,
        })
    }
}

impl Book<'_> {
    /// Decode each run once when many classes visit the same public node.
    pub fn response_chart(&self, hand: &Hand, raises_before: usize) -> Option<ResponseChart> {
        hand.with_public_preflop(|p| self.chart(&Spot::from_public(p, raises_before), None))
    }

    /// As [Book::response_chart], with opt-in price-sensitive call/fold
    /// priors. Reads only publicly visible contributions and legal actions.
    pub fn priced_response_chart(
        &self,
        hand: &Hand,
        raises_before: usize,
    ) -> Option<ResponseChart> {
        hand.with_public_preflop(|p| {
            let spot = Spot::from_public(p, raises_before);
            self.chart(&spot, Quote::new(hand, p, &spot))
        })
    }

    fn chart(&self, spot: &Spot, quote: Option<Quote>) -> ResponseChart {
        let offset = super::word(self.offsets, spot.block() * 4);
        let mut rows = [[0; 4]; CLASSES];
        let mut start = 0;
        for run in self.stream[offset..].chunks_exact(3) {
            let index = 5 * super::code(run);
            let mix = self.dictionary[index..index + 5].try_into().unwrap();
            let end = start + usize::from(run[0]);
            rows[start..end].fill(spot.group(mix));
            start = end;
            if start == CLASSES {
                break;
            }
        }
        ResponseChart {
            rows,
            quote: quote.map(|q| (q, self.percentile.try_into().unwrap())),
        }
    }

    /// Same order and legality as [Book::response_prior]. This heuristic
    /// adjusts only call and fold to the actual price of a raised pot.
    pub fn priced_response_prior(
        &self,
        hand: &Hand,
        raises_before: usize,
        class: usize,
    ) -> Option<[f64; 4]> {
        let percentile = *self.percentile.get(class)?;
        hand.with_public_preflop(|public| {
            let spot = Spot::from_public(public, raises_before);
            let p = fractions(spot.group(self.mix(spot.block(), class)));
            Quote::new(hand, public, &spot).map_or(p, |q| q.apply(p, percentile))
        })
    }

    /// Chart prior for a hypothetical hand class at the current public
    /// preflop node. Supply the total number of preceding voluntary raises,
    /// including the original history. Returns fold, check/call, ordinary
    /// raise and all-in bet/raise probabilities. Unknown classes and
    /// non-preflop decisions have no prior. No cards are read from the hand.
    pub fn response_prior(
        &self,
        hand: &Hand,
        raises_before: usize,
        class: usize,
    ) -> Option<[f64; 4]> {
        if class >= CLASSES {
            return None;
        }
        hand.with_public_preflop(|public| {
            let spot = Spot::from_public(public, raises_before);
            fractions(spot.group(self.mix(spot.block(), class)))
        })
    }

    pub(crate) fn strength(&self, hole: [u8; 2]) -> f64 {
        1. - self.percentile[super::class(hole)] as f64 / 255.
    }
    pub fn preflop_likelihoods(&self, o: &Observation) -> [f64; CLASSES] {
        PreflopLikelihood::new(o).evaluate(self)
    }
}

/// Sufficient statistics for one public action, independent of any private
/// hand or prior. Bitwise equality preserves the original arithmetic, even
/// for adjacent bet sizes. Use only within the same strategy book.
#[derive(Clone, PartialEq, Eq, Hash)]
pub struct PreflopLikelihood {
    block: usize,
    action: &'static str,
    masks: [u8; 5],
    kernels: [u64; 5],
    cut: u64,
    top: Option<u64>,
}

impl PreflopLikelihood {
    pub fn new(o: &Observation) -> Self {
        let s = Spot::from_observation(o);
        let b = s.block();
        let actor = o.seats[o.seat];
        let price = s.price;
        let scale = (o.pot + o.call) as f64;
        let observed = o.to.saturating_sub(price) as f64 / scale;
        let facing = price.max(s.bb) as f64 / s.bb as f64;
        // All 169 classes use the same public projection. Tag the five
        // inputs with separate bits so merged legal actions still sum
        // integer weights before converting to floating point. Compute
        // the size kernel once per legal amount, not once per class.
        let mut masks = [0; 5];
        let mut kernels = [0; 5];
        let mut n = 0;
        for (name, to, mask) in s.action_weights([1, 2, 4, 8, 16]) {
            let kernel = if o.action == "raise_to" {
                let total = match name {
                    "raise_to" => to,
                    "all_in" => actor.bet + actor.stack,
                    _ => continue,
                };
                let miss = ((o.to - price) as f64 / (total - price) as f64).ln();
                (-1.6 * miss * miss).exp()
            } else if o.action == name {
                1.
            } else {
                continue;
            };
            masks[n] = mask;
            kernels[n] = kernel.to_bits();
            n += 1;
        }
        let late = if o.seat == o.button { 0.055 } else { 0. };
        let pressure = (0.08 * facing.ln()).min(0.31);
        let opponents = o.seats.iter().filter(|s| !s.folded).count() - 1;
        let short = 0.03 * (4usize.saturating_sub(opponents)) as f64;
        let cut = 0.64 + pressure - short - late;
        let top =
            cut + if facing > 1. { 0.15 } else { 0.065 } + 0.03 * (observed - 0.65).clamp(-0.5, 3.);
        Self {
            block: b,
            action: o.action,
            masks,
            kernels,
            cut: cut.min(0.97).to_bits(),
            top: o.can_jam.then_some(top.to_bits()),
        }
    }

    pub fn evaluate(&self, book: &Book<'_>) -> [f64; CLASSES] {
        let cut = f64::from_bits(self.cut);
        let offset = super::word(book.offsets, self.block * 4);
        let mut runs = book.stream[offset..].chunks_exact(3);
        let mut end = 0;
        let mut probability = 0.;
        std::array::from_fn(|h| {
            if h == end {
                let run = runs.next().expect("validated chart block");
                end += usize::from(run[0]);
                let offset = 5 * super::code(run);
                let mix = &book.dictionary[offset..offset + 5];
                probability = self
                    .masks
                    .into_iter()
                    .zip(self.kernels)
                    .take_while(|&(mask, _)| mask != 0)
                    .map(|(mut mask, bits)| {
                        let kernel = f64::from_bits(bits);
                        let mut weight = 0;
                        while mask != 0 {
                            weight += mix[mask.trailing_zeros() as usize];
                            mask &= mask - 1;
                        }
                        f64::from(weight) / f64::from(UNITS) * kernel
                    })
                    .sum::<f64>();
            }
            // Chart zeros are modelling assumptions. Blend a broad smooth
            // range for nonstandard sizes, then allow departures everywhere.
            let (a, b) = ((12 - h / 13) as u8, (12 - h % 13) as u8);
            let representative = [a * 4, b * 4 + u8::from(a <= b)];
            debug_assert_eq!(super::class(representative), h);
            let strength = crate::preflop_score(representative);
            let continue_p = 1. / (1. + ((cut - strength) * 22.).exp());
            let fire = if let Some(bits) = self.top {
                let top = f64::from_bits(bits);
                0.66 / (1. + ((top - strength) * 22.).exp())
            } else {
                0.
            };
            let smooth = match self.action {
                "fold" => 1. - continue_p,
                "check" => 1. - fire,
                "call" => (continue_p - fire).max(0.),
                _ => fire,
            };
            0.42 * probability + 0.57 * smooth + 0.01
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use arena_core::{Hand, Stakes};
    use rand::{rngs::StdRng, SeedableRng};

    fn game(stacks: [u64; 3], stakes: Stakes, line: &[(&str, u64)]) -> Hand {
        let mut rng = StdRng::seed_from_u64(33);
        let mut h = Hand::with_stakes_rng(stacks.to_vec(), 0, stakes, &mut rng).unwrap();
        for &(action, to) in line {
            h.act(h.actor().unwrap(), action, to).unwrap();
        }
        h
    }

    fn discount(h: &Hand, raises: usize) -> f64 {
        h.with_public_preflop(|p| {
            Quote::new(h, p, &Spot::from_public(p, raises)).map_or(0., |q| q.0)
        })
        .unwrap()
    }

    fn check_all(h: &Hand, raises: usize, unchanged: bool) -> ResponseChart {
        let book = super::super::embedded().unwrap();
        let other = h
            .sample_public(
                &[[0, 7], [15, 27], [48, 51]],
                &mut StdRng::seed_from_u64(18),
            )
            .unwrap();
        let base = book.response_chart(h, raises).unwrap();
        let chart = book.priced_response_chart(&other, raises).unwrap();
        for k in 0..CLASSES {
            let row = chart.prior(k).unwrap();
            assert_eq!(Some(row), book.priced_response_prior(h, raises, k));
            assert_eq!(Some(row), book.priced_response_prior(&other, raises, k));
            assert!(row.iter().all(|x| (0.0..=1.).contains(x)));
            assert!((row.iter().sum::<f64>() - 1.).abs() < 1e-14);
            let before = base.prior(k).unwrap();
            assert_eq!(&row[2..], &before[2..]);
            if unchanged {
                assert_eq!(row, before);
            }
        }
        assert!(book.priced_response_prior(h, raises, CLASSES).is_none());
        assert!(chart.prior(CLASSES).is_none());
        chart
    }

    #[test]
    fn priced_reraise_uses_real_pot_and_keeps_the_reference_chart() {
        let make = |bb: u64, ante, open, to| {
            game(
                [200 * bb; 3],
                Stakes {
                    sb: bb / 2,
                    bb,
                    ante,
                    ..Default::default()
                },
                &[("raise_to", open), ("raise_to", to), ("fold", 0)],
            )
        };
        // The generated three-bet spot: 2.25 BB to 9 BB, a dead BB and
        // three antes of 1/8 BB. No adjustment to any of its 169 rows.
        let reference = make(8, 1, 18, 72);
        assert_eq!(discount(&reference, 2), 0.);
        check_all(&reference, 2, true);

        let cheap = make(10, 1, 24, 38);
        let dear = make(10, 1, 24, 85);
        let expected = 1. - (14. / 89.) / (54. / 155.);
        assert!((discount(&cheap, 2) - expected).abs() < 1e-14);
        let low = check_all(&cheap, 2, false);
        let high = check_all(&dear, 2, false);
        let scaled = check_all(&make(1000, 100, 2400, 3800), 2, false);
        for k in 0..CLASSES {
            assert_eq!(low.prior(k), scaled.prior(k));
            assert!(low.prior(k).unwrap()[1] >= high.prior(k).unwrap()[1]);
        }
        let kq = super::super::class([44, 41]);
        let trash = super::super::class([20, 1]);
        let book = super::super::embedded().unwrap();
        let released = |k| {
            let old = book.response_prior(&cheap, 2, k).unwrap()[0];
            (old - low.prior(k).unwrap()[0]) / old
        };
        assert!(released(kq) > released(trash));
        assert!(low.prior(kq).unwrap()[1] > high.prior(kq).unwrap()[1]);
    }

    #[test]
    fn priced_response_respects_caps_side_pots_and_rake() {
        let stake = Stakes {
            sb: 5,
            bb: 10,
            ..Default::default()
        };
        let over = game([1000, 200, 2000], stake, &[("all_in", 0)]);
        let smaller = game([1000, 200, 2000], stake, &[("raise_to", 500)]);
        // The SB contests only 200 from the BTN and 10 from the pending
        // big blind. Neither a larger wager nor the BB's stack is a gift.
        assert_eq!(discount(&over, 1), 0.);
        let a = check_all(&over, 1, true);
        let b = check_all(&smaller, 1, true);
        for k in 0..CLASSES {
            assert_eq!(a.prior(k), b.prior(k));
        }
        let line = [("all_in", 0), ("call", 0)];
        let plain = game([1000, 60, 200], stake, &line);
        let taxed = game(
            [1000, 60, 200],
            Stakes {
                rake_bps: 500,
                rake_cap: 12,
                ..stake
            },
            &line,
        );
        // After BB calls 190: main 180 less 9 with two opponents,
        // side 280 less the remaining cap 3 against one opponent.
        assert_eq!(discount(&plain, 1), 0.);
        let expected = (19. / 40.) / (190. / (171. * 2. / 3. + 277.)) - 1.;
        assert!((discount(&taxed, 1) - expected).abs() < 1e-14);
        let raw = check_all(&plain, 1, true);
        let priced = check_all(&taxed, 1, false);
        assert!((0..CLASSES).any(|k| raw.prior(k).unwrap()[1] > priced.prior(k).unwrap()[1]));

        for scale in [1, 100] {
            let gone = game(
                [1000, 60, 200].map(|v| v * scale),
                Stakes {
                    sb: 5 * scale,
                    bb: 10 * scale,
                    rake_bps: 10_000,
                    rake_cap: 500 * scale,
                    ..stake
                },
                &line,
            );
            assert_eq!(discount(&gone, 1), -1.);
            let empty = check_all(&gone, 1, false);
            for k in 0..CLASSES {
                assert_eq!(empty.prior(k), Some([1., 0., 0., 0.]));
            }
        }
    }

    #[test]
    fn priced_response_preserves_unraised_pots_and_rejects_postflop() {
        let mut h = game(
            [500; 3],
            Stakes {
                sb: 5,
                bb: 10,
                ..Default::default()
            },
            &[],
        );
        for (i, action) in ["call", "call", "check"].into_iter().enumerate() {
            check_all(&h, 0, true);
            h.act(i, action, 0).unwrap();
        }
        let book = super::super::embedded().unwrap();
        assert!(book.priced_response_chart(&h, 0).is_none());
        assert!(book.priced_response_prior(&h, 0, 0).is_none());
    }

    // Independent scalar projection via the original per-class lookup.
    // Includes chart aliases, merged bet sizes and off-menu observations.
    fn check_likelihoods(o: &Observation) {
        let book = super::super::embedded().unwrap();
        let spot = Spot::from_observation(o);
        let price = spot.price;
        let observed = o.to.saturating_sub(price) as f64 / (o.pot + o.call) as f64;
        let facing = price.max(spot.bb) as f64 / spot.bb as f64;
        let opponents = o.seats.iter().filter(|s| !s.folded).count() - 1;
        let cut = 0.64 + (0.08 * facing.ln()).min(0.31)
            - 0.03 * 4usize.saturating_sub(opponents) as f64
            - if o.seat == o.button { 0.055 } else { 0. };
        let top =
            cut + if facing > 1. { 0.15 } else { 0.065 } + 0.03 * (observed - 0.65).clamp(-0.5, 3.);
        for (h, value) in book.preflop_likelihoods(o).into_iter().enumerate() {
            let probability = spot
                .action_weights(book.mix(spot.block(), h))
                .into_iter()
                .filter_map(|(name, to, weight)| {
                    let w = f64::from(weight) / f64::from(UNITS);
                    if o.action != "raise_to" {
                        return (o.action == name).then_some(w);
                    }
                    let total = match name {
                        "raise_to" => to,
                        "all_in" => o.seats[o.seat].bet + o.seats[o.seat].stack,
                        _ => return None,
                    };
                    let miss = ((o.to - price) as f64 / (total - price) as f64).ln();
                    Some(w * (-1.6 * miss * miss).exp())
                })
                .sum::<f64>();
            let (a, b) = ((12 - h / 13) as u8, (12 - h % 13) as u8);
            let strength = crate::preflop_score([a * 4, b * 4 + u8::from(a <= b)]);
            let pass = 1. / (1. + ((cut.min(0.97) - strength) * 22.).exp());
            let fire = if o.can_jam {
                0.66 / (1. + ((top - strength) * 22.).exp())
            } else {
                0.
            };
            let smooth = match o.action {
                "fold" => 1. - pass,
                "check" => 1. - fire,
                "call" => (pass - fire).max(0.),
                _ => fire,
            };
            assert_eq!(
                value.to_bits(),
                (0.42 * probability + 0.57 * smooth + 0.01).to_bits()
            );
        }
    }

    #[test]
    fn reconstructed_public_context_matches_live_projection() {
        let mut rng = StdRng::seed_from_u64(42);
        for n in 2..=9 {
            let stakes = Stakes {
                sb: 3,
                bb: 7,
                ante: 1,
                ..Default::default()
            };
            let mut h = Hand::with_stakes_rng(vec![300; n], 0, stakes, &mut rng).unwrap();
            let actions = [
                ("raise_to", 16),
                ("raise_to", 47),
                ("call", 0),
                ("raise_to", 140),
            ];
            for (action, to) in actions {
                let i = h.actor().unwrap();
                if !h.decision(i).unwrap().board.is_empty() {
                    break;
                }
                let actual = Spot::from_view(&h.policy_view(i)).unwrap();
                h.act(i, action, to).unwrap();
                let row = h.observations().unwrap();
                check_likelihoods(row.last().unwrap());
                let projected = Spot::from_observation(row.last().unwrap());
                assert_eq!(projected.block(), actual.block());
                assert_eq!(projected.projection(), actual.projection());
                assert_eq!(projected.pot, actual.pot);
                assert_eq!(projected.price, actual.price);
                let mix = [1, 2, 4, 8, 17];
                assert_eq!(projected.action_weights(mix), actual.action_weights(mix));
            }
        }
    }

    #[test]
    fn legal_action_likelihoods_reflect_position_and_off_menu_bet_size() {
        let book = super::super::embedded().unwrap();
        let calc = |folds, action, to| {
            let mut h =
                Hand::with_rng(vec![200; 6], 0, 1, 2, &mut StdRng::seed_from_u64(312)).unwrap();
            for _ in 0..folds {
                h.act(h.actor().unwrap(), "fold", 0).unwrap();
            }
            h.act(h.actor().unwrap(), action, to).unwrap();
            for o in h.observations().unwrap().iter() {
                check_likelihoods(o);
            }
            book.preflop_likelihoods(h.observations().unwrap().last().unwrap())
        };
        let raise = calc(0, "raise_to", 6);
        let limp = calc(0, "call", 0);
        let big = calc(0, "raise_to", 17);
        let button = calc(3, "raise_to", 6);
        assert_ne!(raise, big);
        assert_ne!(raise, button);
        let aa = super::super::class([48, 49]);
        let trash = super::super::class([20, 1]);
        assert!(raise[aa] / raise[trash] > limp[aa] / limp[trash]);
        assert!(big.iter().all(|x| x.is_finite() && *x > 0.));
    }
}
