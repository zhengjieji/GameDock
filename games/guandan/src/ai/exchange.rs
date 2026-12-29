//! Exchange decisions use the holder's cards and announced transfers only.
//! The recipient's actual cards must never enter this calculation.
use super::{moves, Planner, Table, View};
use crate::{
    cards::{rank, strength, wild},
    game::Game,
};

/// A stand-alone hand has no known partner or announced tribute.
pub fn exchange(hand: &[u8], level: u8, options: &[u8]) -> u8 {
    select(
        &View {
            seat: 0,
            level,
            levels: [level; 2],
            ace_tries: [0; 2],
            hand,
            counts: [27; 4],
            top: None,
            leader: 1,
            played: &[],
            history: &[],
        },
        options,
    )
}
pub fn exchange_at(g: &Game, seat: usize) -> u8 {
    select(
        &View {
            seat,
            level: g.level,
            levels: g.levels,
            ace_tries: g.active_attempts(),
            hand: &g.hands[seat],
            counts: [27; 4],
            top: None,
            leader: g.leader,
            played: &[],
            history: &g.events,
        },
        &g.exchange_choices(seat),
    )
}

struct Recipient {
    partner: bool,
    first: bool,
    draws: usize,
    pool: usize,
    ranks: [usize; 17],
    suits: [[usize; 15]; 4],
    wilds: usize,
}
impl Recipient {
    fn new(v: &View<'_>) -> Self {
        // On single tribute the last finisher can be the winner's partner.
        // On double tribute both possible recipients are opponents. The
        // second payer has no access to the first payer's pending selection.
        let paid = v
            .history
            .iter()
            .find(|e| e.action == "tribute" && e.to == Some(v.seat));
        let to = paid.map_or(v.leader, |e| e.seat);
        let cap = paid.and_then(|e| e.play.as_ref()).map_or(17, |p| p.high);
        let mut unknown = (1u128 << 108) - 1;
        for &id in v.hand.iter().chain(
            v.history
                .iter()
                .filter_map(|e| e.play.as_ref())
                .flat_map(|p| &p.cards),
        ) {
            unknown &= !(1u128 << id);
        }
        let mut r = Self {
            partner: to % 2 == v.seat % 2,
            first: paid.is_some() && to == v.leader,
            draws: if paid.is_some() || v.hand.len() == 28 {
                26
            } else {
                27
            },
            pool: 0,
            ranks: [0; 17],
            suits: [[0; 15]; 4],
            wilds: 0,
        };
        for id in super::table::cards(unknown) {
            if wild(id, v.level) {
                r.wilds += 1;
            } else if strength(id, v.level) > cap {
                continue;
            } else {
                let k = usize::from(rank(id));
                r.ranks[k] += 1;
                if k <= 14 {
                    r.suits[usize::from(id % 54 % 4)][k] += 1;
                }
            }
            r.pool += 1;
        }
        r.draws = r.draws.min(r.pool);
        r
    }

    // Hypergeometric probabilities under a uniform draw from eligible
    // unseen cards. These are local estimates, not win probabilities.
    fn none(&self, n: usize) -> f64 {
        if self.pool - self.draws < n {
            return 0.0;
        }
        (0..n).fold(1.0, |p, i| {
            p * (self.pool - self.draws - i) as f64 / (self.pool - i) as f64
        })
    }
    fn bomb(&self, n: usize) -> f64 {
        if n < 3 {
            return 0.0;
        }
        // Probability of at least three matching cards or wilds.
        let min = n.saturating_sub(self.pool - self.draws);
        if min >= 3 {
            return 1.0;
        }
        let mut p = 0.0;
        for k in min..=2.min(self.draws) {
            let choose = if k == 0 {
                1
            } else if k == 1 {
                n
            } else {
                n * (n - 1) / 2
            };
            let mut term = choose as f64;
            for i in 0..n {
                let count = if i < k {
                    self.draws - i
                } else {
                    self.pool - self.draws - (i - k)
                };
                term *= count as f64 / (self.pool - i) as f64;
            }
            p += term;
        }
        (1.0 - p).clamp(0., 1.)
    }
    fn flush(&self, id: u8) -> f64 {
        let k = usize::from(rank(id));
        if k > 14 {
            return 0.;
        }
        let suited = &self.suits[usize::from(id % 54 % 4)];
        let mut risk = 0.;
        // Count newly completed natural windows, including A2345. A second
        // copy of the offered face cannot complete a run that already exists.
        for low in 1..=10 {
            let window: [usize; 5] =
                std::array::from_fn(|i| if low + i == 1 { 14 } else { low + i });
            if !window.contains(&k) {
                continue;
            }
            let mut counts = [0; 4];
            for (n, r) in window.into_iter().filter(|&r| r != k).enumerate() {
                counts[n] = suited[r];
            }
            if counts.contains(&0) {
                continue;
            }
            // Inclusion/exclusion keeps duplicate faces and finite-deck
            // dependence, which multiplying four marginal odds loses.
            for mask in 0..16usize {
                let absent = counts
                    .iter()
                    .enumerate()
                    .filter(|(i, _)| mask & (1 << i) != 0)
                    .map(|(_, c)| *c)
                    .sum::<usize>();
                let p = self.none(suited[k] + absent);
                risk += if mask.count_ones() % 2 == 0 { p } else { -p };
            }
        }
        risk.max(0.0)
    }
    fn gift(&self, id: u8) -> i32 {
        let r = usize::from(rank(id));
        if r > 14 {
            return 0;
        }
        let bomb = self.bomb(self.ranks[r] + self.wilds);
        let expected = 50. * bomb + 68. * self.flush(id);
        let weight = if self.partner {
            -0.8
        } else if self.first {
            1.15
        } else {
            1.0
        };
        (weight * expected).round() as i32
    }
}

fn select(v: &View<'_>, options: &[u8]) -> u8 {
    if let [only] = options {
        return *only;
    }
    let receiver = Recipient::new(v);
    let mut seen = [false; 54];
    // Equivalent copies have exactly the same strategic effect.
    let mut candidates = options.to_vec();
    candidates.sort_unstable();
    candidates
        .into_iter()
        .filter(|&id| !std::mem::replace(&mut seen[(id % 54) as usize], true))
        .min_by_key(|&id| {
            let rest: Vec<_> = v.hand.iter().copied().filter(|&c| c != id).collect();
            let mut counts = v.counts;
            counts[v.seat] = rest.len();
            let table = Table::new(&View {
                hand: &rest,
                counts,
                ..*v
            });
            let actions = moves(&rest, v.level);
            let mut planner = Planner::new(&rest, v.level, &actions, &table);
            let plan = planner.solve(planner.all);
            let groups = planner.layout(&rest, &actions, &[]);
            let uncovered = groups
                .iter()
                .filter(|g| {
                    g.high < 11
                        && matches!(g.kind.as_str(), "single" | "pair" | "straight" | "full")
                        && !plan.recover(g)
                })
                .count() as i32;
            let cost = plan.debt + 5 * i32::from(plan.turns) - 30 * i32::from(plan.bombs)
                + 5 * i32::from(plan.weak)
                + 4 * uncovered
                - 3 * i32::from(plan.controls)
                + receiver.gift(id);
            let high = strength(id, v.level);
            (
                cost,
                std::cmp::Reverse(planner.flush_high(planner.all)),
                if receiver.partner { 17 - high } else { high },
                id,
            )
        })
        .expect("a pending exchange must have legal options")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn start(finish: &[usize], deck: Vec<u8>) -> Game {
        let mut g = Game::new((0..108).collect(), 9, 0);
        g.finish = finish.to_vec();
        g.phase = "round_end".into();
        g.next_round(deck).unwrap();
        g
    }

    fn seat_one(hand: [u8; 27]) -> Vec<u8> {
        let mut rest = (0..108).filter(|id| !hand.contains(id));
        (0..108)
            .map(|i| {
                if i % 4 == 1 {
                    hand[i / 4]
                } else {
                    rest.next().unwrap()
                }
            })
            .collect()
    }

    fn receiver(g: &Game) -> Recipient {
        Recipient::new(&View {
            seat: g.turn,
            hand: &g.hands[g.turn],
            counts: [27; 4],
            leader: g.leader,
            level: g.level,
            levels: g.levels,
            ace_tries: g.active_attempts(),
            history: &g.events,
            top: None,
            played: &[],
        })
    }

    fn commit(g: &mut Game) -> u8 {
        let id = exchange_at(g, g.turn);
        g.apply(g.turn, &g.phase.clone(), &[id], "", 0).unwrap();
        id
    }

    #[test]
    fn same_ace_choice_reverses_when_the_single_tribute_goes_to_a_partner() {
        // Neither ace can complete our own flush. We hold every club two
        // and ten, so a recipient cannot finish A2345 or TJQKA with AC.
        // Both diamond windows remain open, with the same bomb risk.
        let deck = seat_one([
            48, 49, 0, 54, 32, 86, 6, 7, 60, 61, 10, 11, 64, 65, 14, 15, 68, 69, 18, 19, 72, 73,
            22, 23, 76, 77, 26,
        ]);
        for (finish, partner, expected) in [([0, 3, 2, 1], false, 48), ([3, 0, 2, 1], true, 49)] {
            let mut g = start(&finish, deck.clone());
            assert_eq!(g.exchange_options(), [48, 49]);
            let r = receiver(&g);
            assert_eq!(r.partner, partner);
            assert_eq!(r.flush(48), 0.);
            assert!(r.flush(49) > 0.);
            assert!(r.gift(expected) < r.gift(if partner { 48 } else { 49 }));
            assert_eq!(commit(&mut g), expected);
            assert_eq!(g.turn, finish[0]);
            let r = receiver(&g);
            assert_eq!((r.partner, r.first), (partner, true));
            commit(&mut g);
            assert_eq!(g.events[1].to, Some(1));
            assert_eq!(g.turn, 1);
        }
    }

    #[test]
    fn double_tribute_tracks_the_actual_payer_after_swapping_recipients() {
        let mut deck: Vec<u8> = (0..108).collect();
        deck.swap(52, 53); // seat 1 pays a small joker, seat 3 the big one
        let mut g = start(&[0, 2], deck);
        assert_eq!(commit(&mut g), 52);
        assert!(g.events.is_empty(), "first choice stays private");
        assert_eq!(commit(&mut g), 107);
        assert_eq!((g.leader, g.turn), (3, 0));
        assert_eq!((g.events[0].seat, g.events[0].to), (1, Some(2)));
        assert_eq!((g.events[1].seat, g.events[1].to), (3, Some(0)));
        let r = receiver(&g);
        assert!(!r.partner && r.first);
        let original = exchange_at(&g, 2);
        commit(&mut g);
        assert_eq!(g.events.len(), 2);
        assert_eq!(g.turn, 2);
        let r = receiver(&g);
        assert!(!r.partner && !r.first);
        assert_eq!(
            r.ranks[16], 0,
            "the small-joker payer cannot also hold a big joker"
        );
        assert_eq!(commit(&mut g), original);
        assert_eq!((g.events[2].seat, g.events[2].to), (0, Some(3)));
        assert_eq!((g.events[3].seat, g.events[3].to), (2, Some(1)));
        assert_eq!(g.turn, 3);
    }

    #[test]
    fn the_public_tribute_cap_rules_out_giving_a_new_bomb_above_it() {
        // Seat 1 can pay only an eight. The winner can return a four
        // or a ten. Even two wilds cannot make a ten bomb from one ten.
        // Keep three big bombs and a small joker in the winner's hand.
        // The three legal returns are isolated cards and differ in risk.
        let mut mine = vec![8, 32, 52];
        mine.extend((0..108).filter(|&id| matches!(rank(id), 11 | 13 | 14)));
        let payer: Vec<_> = (0..28).filter(|&id| id != 8).collect();
        let mut rest = (0..108).filter(|id| !mine.contains(id) && !payer.contains(id));
        let deck = (0..108)
            .map(|i| match i % 4 {
                0 => mine[i / 4],
                1 => payer[i / 4],
                _ => rest.next().unwrap(),
            })
            .collect();
        let mut g = start(&[0, 3, 2, 1], deck);
        assert_eq!(rank(commit(&mut g)), 8);
        let r = receiver(&g);
        assert_eq!(r.draws, 26);
        assert_eq!(r.ranks[10], 0);
        assert_eq!(r.bomb(r.ranks[10] + r.wilds), 0.);
        assert!(r.bomb(r.ranks[4] + r.wilds) > 0.);
        assert_eq!(
            g.exchange_options()
                .iter()
                .map(|&id| rank(id))
                .collect::<Vec<_>>(),
            [4, 10, 8]
        );
        let take = exchange_at(&g, g.turn);
        assert_eq!(rank(take), 10);
        let mut changed = g.clone();
        let (left, right) = changed.hands.split_at_mut(2);
        let hidden = right[0].iter_mut().find(|id| rank(**id) == 4).unwrap();
        std::mem::swap(&mut left[1][0], hidden);
        assert_eq!(exchange_at(&changed, g.turn), take);
    }
}
