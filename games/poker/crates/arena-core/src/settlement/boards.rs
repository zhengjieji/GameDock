//! Prepared side pots for showdowns on sampled deals or boards.
//! Only hand ranks and winners change. The live event and settlement paths
//! do not use this cache.
use crate::{Hand, ShowdownBoard, ShowdownRank};

#[derive(Clone, Copy, Default)]
struct Layer {
    eligible: u16,
    amount: u64,
}

pub(super) struct Pots {
    order: [usize; 9],
    live: usize,
    layers: [Layer; 9],
    count: usize,
    pub(super) rake: u64,
}

impl Pots {
    pub(super) fn new(h: &Hand) -> Self {
        let mut paid = [0; 9];
        for (out, s) in paid.iter_mut().zip(&h.seats) {
            *out = s.paid;
        }
        let plan = Self::prepare(h, &paid[..h.seats.len()]);
        debug_assert_eq!(
            plan.layers.iter().map(|layer| layer.amount).sum::<u64>() + plan.rake,
            paid.iter().sum::<u64>()
        );
        plan
    }

    pub(super) fn prepare(h: &Hand, paid: &[u64]) -> Self {
        let mut plan = Self {
            order: [0; 9],
            live: 0,
            layers: [Layer::default(); 9],
            count: 0,
            rake: 0,
        };
        let n = h.seats.len();
        let mut levels = [0; 9];
        // Every eligibility bit denotes a live player in payout order,
        // starting at the first seat clockwise after the button.
        for offset in 1..=n {
            let seat = (h.button + offset) % n;
            if !h.seats[seat].folded {
                levels[plan.live] = paid[seat];
                plan.order[plan.live] = seat;
                plan.live += 1;
            }
        }
        levels[..plan.live].sort_unstable();
        let mut previous = 0;
        let mut net = 0;
        for &level in &levels[..plan.live] {
            if level == previous {
                continue;
            }
            // Only a live contribution can split the pot. Include folded
            // chips and take the cumulative capped fee before odd chips.
            let gross: u64 = paid.iter().map(|&p| p.min(level)).sum();
            if h.stakes.rake_bps != 0 && plan.rake < h.stakes.rake_cap {
                plan.rake = ((u128::from(gross) * u128::from(h.stakes.rake_bps) / 10_000) as u64)
                    .min(h.stakes.rake_cap);
            }
            let mut eligible = 0;
            for (i, &seat) in plan.order[..plan.live].iter().enumerate() {
                if paid[seat] >= level {
                    eligible |= 1 << i;
                }
            }
            let amount = gross - plan.rake - net;
            plan.layers[plan.count] = Layer { eligible, amount };
            plan.count += 1;
            previous = level;
            net = gross - plan.rake;
        }
        plan
    }

    pub(super) fn payouts(&self, holes: &[[u8; 2]], board: &[u8; 5]) -> [u64; 9] {
        let showdown = ShowdownBoard::new(*board).expect("unique board");
        let mut ranks = [ShowdownRank::default(); 9];
        for (rank, &i) in ranks.iter_mut().zip(&self.order[..self.live]) {
            *rank = showdown.rank(holes[i]).expect("unique cards");
        }
        let mut result = [0; 9];
        for &layer in &self.layers[..self.count] {
            let mut left = layer.eligible;
            let mut best = ranks[left.trailing_zeros() as usize];
            let mut winners = left & left.wrapping_neg();
            left &= left - 1;
            while left != 0 {
                let i = left.trailing_zeros() as usize;
                left &= left - 1;
                match ranks[i].cmp(&best) {
                    std::cmp::Ordering::Greater => {
                        best = ranks[i];
                        winners = 1 << i;
                    }
                    std::cmp::Ordering::Equal => winners |= 1 << i,
                    std::cmp::Ordering::Less => {}
                }
            }
            if winners.is_power_of_two() {
                result[self.order[winners.trailing_zeros() as usize]] += layer.amount;
                continue;
            }
            let count = u64::from(winners.count_ones());
            let mut odd = layer.amount % count;
            while winners != 0 {
                let seat = self.order[winners.trailing_zeros() as usize];
                result[seat] += layer.amount / count + u64::from(odd > 0);
                odd = odd.saturating_sub(1);
                winners &= winners - 1;
            }
        }
        result
    }
}
