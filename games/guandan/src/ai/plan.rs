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
    pub(super) fn group(p: &Play, t: &Table) -> Self {
        let bomb = power(p);
        let secure = t.secure(p);
        let control = secure
            || bomb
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
            secure: secure.into(),
            bombs: bomb.into(),
            weak: weak.into(),
            returns: [0; 7],
        };
        if let Some(i) = super::table::kind(p).filter(|_| control) {
            plan.returns[i] = p.high;
        }
        plan
    }

    pub(super) fn with(mut self, p: Self) -> Self {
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
    declaration: usize,
    size: i32,
    plan: Plan,
}

pub(super) struct Planner {
    pub all: u128,
    unit: [u128; 108],
    guards: u128,
    rows: Vec<(u128, Vec<Group>)>,
    flushes: Vec<(u8, u128)>,
    // Keep the winning declaration as well as its aggregate score. This
    // lets an entrusted seat display the actual continuation we evaluated.
    cache: HashMap<u128, (Plan, usize)>,
    budget: usize,
}

/// A separate search on free cards. Locked groups remain available as
/// intact controls and recoveries, but not as ingredients of another play.
pub(super) struct Rack {
    pub free: Vec<u8>,
    free_mask: u128,
    fixed: Vec<(u128, Plan, u8)>,
    planner: Planner,
}

impl Rack {
    pub fn new(hand: &[u8], level: u8, pins: &[Play], table: &Table) -> Self {
        let free: Vec<_> = hand
            .iter()
            .copied()
            .filter(|id| !pins.iter().any(|g| g.cards.contains(id)))
            .collect();
        let fixed = pins
            .iter()
            .map(|g| {
                (
                    super::table::mask(&g.cards),
                    Plan::group(g, table),
                    if g.kind == "flush" { g.high } else { 0 },
                )
            })
            .collect();
        let planner = Planner::new(&free, level, &crate::cards::moves(&free, level), table);
        Self {
            free_mask: super::table::mask(&free),
            free,
            fixed,
            planner,
        }
    }

    /// A partial lock break requires the unrestricted line instead.
    pub fn after(&mut self, play: Option<&Play>, candidates: usize) -> Option<(Plan, u8)> {
        let used = play.map_or(0, |p| super::table::mask(&p.cards));
        let mut left = Plan::default();
        let mut flush = 0;
        for &(mask, plan, high) in &self.fixed {
            if used & mask == 0 {
                left = left.with(plan);
                flush = flush.max(high);
            } else if used & mask != mask {
                return None;
            }
        }
        let mut rest = self.planner.all;
        for id in super::table::cards(used & self.free_mask) {
            rest -= self.planner.unit[id as usize];
        }
        let tail = self.planner.continuation(rest, candidates);
        Some((tail.with(left), flush.max(self.planner.flush_high(rest))))
    }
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
            flushes: vec![],
            cache: HashMap::new(),
            budget: if hand.len() <= 12 { 300_000 } else { 9_000 },
        };
        planner.all = planner.key(hand);
        let mut groups = Vec::<Group>::new();
        let mut index = HashMap::new();
        for (declaration, p) in actions.iter().enumerate() {
            let need = planner.key(&p.cards);
            if p.kind == "flush" {
                planner.flushes.push((p.high, need));
            }
            let plan = Plan::group(p, t);
            let i = *index.entry(need).or_insert_with(|| {
                groups.push(Group {
                    need,
                    declaration,
                    size: p.cards.len() as i32,
                    plan,
                });
                groups.len() - 1
            });
            if plan.debt < groups[i].plan.debt {
                groups[i].plan = plan;
                groups[i].declaration = declaration;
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
        // Anchor natural bombs before enumerating all the ways to split
        // them into different straights and kickers. This also gives the
        // bounded search a cheap intact line when the hand has many wild
        // combinations. Revisit the split whenever it pays off.
        planner.rows.sort_by_key(|(mask, row)| {
            let copies = (planner.all & mask) >> mask.trailing_zeros();
            (copies < 4, row.len())
        });
        planner.flushes.sort_unstable_by(|a, b| b.cmp(a));
        planner
    }

    pub fn key(&self, ids: &[u8]) -> u128 {
        ids.iter().map(|&id| self.unit[id as usize]).sum()
    }

    /// Best *available* flush, even if the chosen cover uses its cards in
    /// other groups. This is a tie-break, never another counted control.
    pub fn flush_high(&self, cards: u128) -> u8 {
        self.flushes
            .iter()
            .find(|(_, need)| ((cards | self.guards) - need) & self.guards == self.guards)
            .map_or(0, |&(high, _)| high)
    }

    pub fn continuation(&mut self, cards: u128, candidates: usize) -> Plan {
        // A rich opening hand can exhaust the initial search. Reserve
        // work for later candidates, including alternative kickers.
        self.budget = self.budget.max(3000 / candidates.max(1));
        self.solve(cards)
    }

    pub fn solve(&mut self, cards: u128) -> Plan {
        if cards == 0 {
            return Plan::default();
        }
        if let Some((plan, _)) = self.cache.get(&cards) {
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
        let mut declaration = 0;
        for i in 0..self.rows[row].1.len() {
            if self.budget == 0 && best.debt != i32::MAX {
                break;
            }
            let g = self.rows[row].1[i];
            if ((cards | self.guards) - g.need) & self.guards != self.guards
                || g.plan.debt >= best.debt
            {
                continue;
            }
            // Charge legal branches only. A long row of overlapping
            // straights that no longer fit mustn't starve other branches.
            self.budget = self.budget.saturating_sub(1);
            let candidate = self.solve(cards - g.need).with(g.plan);
            if (candidate.debt, candidate.turns) < (best.debt, best.turns) {
                best = candidate;
                declaration = g.declaration;
            }
        }
        self.cache.insert(cards, (best, declaration));
        best
    }

    pub fn layout(&self, hand: &[u8], actions: &[Play], spent: &[u8]) -> Vec<Play> {
        let mut free: Vec<_> = hand
            .iter()
            .copied()
            .filter(|id| !spent.contains(id))
            .collect();
        let mut left = self.key(&free);
        let mut result = Vec::new();
        while left != 0 {
            let (_, index) = self.cache[&left];
            let mut group = actions[index].clone();
            left -= self.key(&group.cards);
            // The table search coalesces interchangeable copies. Assign
            // distinct physical cards without losing a flush or wild rank.
            for id in &mut group.cards {
                let unit = self.unit[*id as usize];
                let pos = free
                    .iter()
                    .position(|c| c == id)
                    .or_else(|| free.iter().position(|&c| self.unit[c as usize] == unit))
                    .expect("the chosen cover fits the residual hand");
                *id = free.remove(pos);
            }
            result.push(group);
        }
        result.sort_by_key(|p| (super::power(p), p.cards.len(), p.high));
        result
    }
}
