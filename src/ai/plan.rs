//! Plan the turns after a candidate move. Every partition is a disjoint
//! cover of the actual hand. Memoization is local to a single decision.
use super::{power, table::Table, Play};
use crate::cards::{rank, wild};
use std::collections::HashMap;

#[derive(Copy, Clone, Debug, Default)]
pub(super) struct Plan {
    pub debt: i32,
    pub turns: u8,
    pub controls: u8,
    pub secure: u8,
    pub bombs: u8,
    pub weak: u8,
    pub returns: [u8; 7],
}

impl Plan {
    fn group(p: &Play, t: &Table) -> Self {
        let bomb = power(p);
        let control = bomb
            || t.ceiling(p)
            || match p.kind.as_str() {
                "single" => p.high >= 15,
                "pair" => p.high >= 14,
                "triple" | "full" | "straight" => p.high >= 13,
                _ => p.high >= 11,
            };
        let weak = p.kind == "single" && p.high < 12 && !control;
        let debt = if bomb {
            match p.kind.as_str() {
                "kings" => 1,
                "flush" => 4,
                _ => (14 - (p.cards.len() as i32 - 4) * 2 - i32::from(p.high) / 3).max(2),
            }
        } else if control {
            19
        } else {
            let base = match p.kind.as_str() {
                "single" => 54,
                "pair" => 45,
                "triple" => 39,
                _ => 34,
            };
            base - i32::from(p.high)
        };
        let mut plan = Self {
            debt,
            turns: 1,
            controls: control.into(),
            secure: t.secure(p).into(),
            bombs: bomb.into(),
            weak: weak.into(),
            returns: [0; 7],
        };
        if let Some(i) = super::table::kind(p).filter(|_| control) {
            plan.returns[i] = p.high;
        }
        plan
    }

    fn with(mut self, p: Self) -> Self {
        self.debt += p.debt;
        self.turns += p.turns;
        self.controls += p.controls;
        self.secure += p.secure;
        self.bombs += p.bombs;
        self.weak += p.weak;
        for (high, other) in self.returns.iter_mut().zip(p.returns) {
            *high = (*high).max(other);
        }
        self
    }

    pub fn recover(&self, p: &Play) -> bool {
        super::table::kind(p).is_some_and(|i| self.returns[i] > p.high)
    }
}

#[derive(Clone, Copy)]
struct Group {
    need: u128,
    size: i32,
    plan: Plan,
}

pub(super) struct Planner {
    pub all: u128,
    unit: [u128; 108],
    guards: u128,
    rows: Vec<(u128, Vec<Group>)>,
    cache: HashMap<u128, Plan>,
    budget: usize,
}

impl Planner {
    pub fn new(hand: &[u8], level: u8, actions: &[Play], t: &Table) -> Self {
        // Suits only affect future legality inside a straight flush. The
        // remaining ranks can be counted without distinguishing suits.
        let mut suited = [false; 54];
        for p in actions.iter().filter(|p| p.kind == "flush") {
            for &id in &p.cards {
                suited[usize::from(id % 54)] = true;
            }
        }
        let bucket = |id: u8| {
            let face = usize::from(id % 54);
            if suited[face] || wild(id, level) {
                face
            } else {
                54 + usize::from(rank(id))
            }
        };
        let mut counts = [0usize; 71];
        for &id in hand {
            counts[bucket(id)] += 1;
        }
        let mut offsets = [0u128; 71];
        let mut keys = Vec::new();
        let (mut guards, mut offset) = (0, 0);
        for (i, count) in counts.into_iter().enumerate().filter(|&(_, n)| n != 0) {
            offsets[i] = 1u128 << offset;
            offset += count.ilog2() + 1;
            guards |= 1u128 << offset;
            keys.push((1u128 << offset) - offsets[i]);
            offset += 1;
        }
        let mut planner = Self {
            all: 0,
            unit: std::array::from_fn(|id| offsets[bucket(id as u8)]),
            guards,
            rows: vec![],
            cache: HashMap::new(),
            budget: if hand.len() <= 12 { 300_000 } else { 18_000 },
        };
        planner.all = planner.key(hand);
        let mut groups = Vec::<Group>::new();
        let mut index = HashMap::new();
        for p in actions {
            let need = planner.key(&p.cards);
            let plan = Plan::group(p, t);
            let i = *index.entry(need).or_insert_with(|| {
                groups.push(Group {
                    need,
                    size: p.cards.len() as i32,
                    plan,
                });
                groups.len() - 1
            });
            if plan.debt < groups[i].plan.debt {
                groups[i].plan = plan;
            }
        }
        groups.sort_by_key(|g| g.plan.debt * 10 / g.size);
        for key in keys {
            planner.rows.push((
                key,
                groups
                    .iter()
                    .copied()
                    .filter(|g| g.need & key != 0)
                    .collect(),
            ));
        }
        planner.rows.sort_by_key(|row| row.1.len());
        planner
    }

    pub fn key(&self, ids: &[u8]) -> u128 {
        ids.iter().map(|&id| self.unit[id as usize]).sum()
    }

    pub fn solve(&mut self, cards: u128) -> Plan {
        if cards == 0 {
            return Plan::default();
        }
        if let Some(plan) = self.cache.get(&cards) {
            return *plan;
        }
        // Anchor on a scarce card. Once the work budget is spent, follow
        // the first fitting continuation to a complete, still legal cover.
        let row = self
            .rows
            .iter()
            .position(|(mask, _)| mask & cards != 0)
            .unwrap();
        let mut best = Plan {
            debt: i32::MAX,
            ..Plan::default()
        };
        for i in 0..self.rows[row].1.len() {
            if self.budget == 0 && best.debt != i32::MAX {
                break;
            }
            self.budget = self.budget.saturating_sub(1);
            let g = self.rows[row].1[i];
            if ((cards | self.guards) - g.need) & self.guards != self.guards
                || g.plan.debt >= best.debt
            {
                continue;
            }
            let candidate = self.solve(cards - g.need).with(g.plan);
            if (candidate.debt, candidate.turns) < (best.debt, best.turns) {
                best = candidate;
            }
        }
        self.cache.insert(cards, best);
        best
    }
}
