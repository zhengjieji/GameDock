//! Plan the turns after a candidate move. Every partition is a disjoint
//! cover of the actual hand. Memoization is local to a single decision.
use super::{power, table::Table, Play};
use crate::cards::{rank, wild};
use std::collections::{HashMap, HashSet};

#[derive(Copy, Clone, Debug, Default, PartialEq, Eq)]
pub(super) struct Plan {
    pub debt: i32,
    pub turns: u8,
    pub controls: u8,
    pub secure: u8,
    pub bombs: u8,
    // Only a bomb of six or more or the four jokers beats every flush.
    pub over_flush: u8,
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
            over_flush: (p.kind == "kings" || (p.kind == "bomb" && p.cards.len() >= 6)).into(),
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
        self.over_flush += p.over_flush;
        self.weak += p.weak;
        for (high, other) in self.returns.iter_mut().zip(p.returns) {
            *high = (*high).max(other);
        }
        self
    }
}

#[derive(Clone, Copy)]
struct Group {
    need: u128,
    declaration: usize,
    size: i32,
    plan: Plan,
}

// A move may have been scored before a later search improves one of its
// suffixes. Point at the exact chain we scored, not mutable cache entries.
#[derive(Clone, Copy, Default)]
struct Route {
    plan: Plan,
    group: usize,
    tail: usize,
    complete: bool,
    evaluated: bool,
}

pub(super) struct Planner {
    pub all: u128,
    unit: [u128; 108],
    guards: u128,
    groups: Vec<Group>,
    rows: Vec<(u128, Vec<usize>)>,
    flushes: Vec<(u8, u128)>,
    routes: Vec<Route>,
    cache: HashMap<u128, usize>,
    finishes: HashMap<(u128, bool), Option<usize>>,
    finish_budget: usize,
    seeded: bool,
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
        let actions = crate::cards::moves(&free, level);
        let mut planner = Planner::new(&free, level, &actions, table);
        planner.prepare_kickers(&actions);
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
            groups: vec![],
            rows: vec![],
            flushes: vec![],
            routes: vec![Route {
                complete: true,
                ..Route::default()
            }],
            cache: HashMap::from([(0, 0)]),
            finishes: HashMap::new(),
            finish_budget: 0,
            seeded: false,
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
            // The same physical wild can declare either end of a run.
            // When both are controls, take the one the opponents cannot
            // beat rather than whichever the generator happened to emit.
            let priority =
                |plan: Plan, high: u8| (plan.debt, std::cmp::Reverse((plan.secure, high)));
            if priority(plan, p.high)
                < priority(groups[i].plan, actions[groups[i].declaration].high)
            {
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
                    .enumerate()
                    .filter_map(|(i, g)| (g.need & key != 0).then_some(i))
                    .collect(),
            ));
        }
        if hand.len() <= 16 && groups.iter().any(|g| g.plan.secure > 0) {
            planner.finish_budget = 12_000;
        }
        planner.groups = groups;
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
        if !self.seeded && cards != self.all {
            if let Some(&root) = self.cache.get(&self.all) {
                self.seed_remainders(root);
                self.seeded = true;
            }
        }
        let route = self.search(cards, true);
        let plan = self.routes[route].plan;
        if self.finish_budget > 0 && (plan.turns > 2 || plan.turns > plan.secure + 1) {
            self.finish(cards, true);
        }
        self.routes[self.selected(cards)].plan
    }

    // A low-debt cover can still require winning the lead back twice.
    // As in balanced arrangement, seek a route where every play except
    // the last is provably secure. Keep those routes separate from the
    // cheap covers that are still useful for other candidate replies.
    fn finish(&mut self, cards: u128, spare: bool) -> Option<usize> {
        if cards == 0 {
            return Some(0);
        }
        if let Some(&route) = self.finishes.get(&(cards, spare)) {
            return route;
        }
        let row = self.rows.iter().position(|(mask, _)| mask & cards != 0)?;
        let mut best: Option<Route> = None;
        for i in 0..self.rows[row].1.len() {
            if self.finish_budget == 0 {
                break;
            }
            self.finish_budget -= 1;
            let group = self.rows[row].1[i];
            let g = self.groups[group];
            if (!spare && g.plan.secure == 0)
                || ((cards | self.guards) - g.need) & self.guards != self.guards
            {
                continue;
            }
            let Some(tail) = self.finish(cards - g.need, spare && g.plan.secure != 0) else {
                continue;
            };
            let plan = self.routes[tail].plan.with(g.plan);
            if best.is_none_or(|r| (plan.turns, plan.debt) < (r.plan.turns, r.plan.debt)) {
                best = Some(Route {
                    plan,
                    group,
                    tail,
                    ..Route::default()
                });
            }
        }
        let index = best.map(|route| {
            self.routes.push(route);
            self.routes.len() - 1
        });
        self.finishes.insert((cards, spare), index);
        index
    }

    fn selected(&self, cards: u128) -> usize {
        let regular = self.cache[&cards];
        if let Some(&Some(i)) = self.finishes.get(&(cards, true)) {
            let prior = self.routes[regular].plan;
            if prior.secure + 1 < prior.turns || self.routes[i].plan.turns < prior.turns {
                return i;
            }
        }
        regular
    }

    // Any group from the initial cover can go first. Removing one group
    // leaves a legal continuation even when we have no search budget left.
    // Reuse cheaper known suffixes, but do not claim these bounds are exact.
    fn seed_remainders(&mut self, root: usize) {
        let groups = self.chain(root);
        for omitted in 0..groups.len() {
            self.offer(
                groups[..omitted]
                    .iter()
                    .chain(&groups[omitted + 1..])
                    .rev()
                    .copied(),
            );
        }
    }

    // If a full house spends a joker pair but leaves a loose pair on the
    // rack, the same triple may carry that pair instead. Preserve the other
    // groups, including their exact wild assignments, as a feasible bound.
    // Never break a group to invent a kicker or forbid a finishing play.
    pub fn prepare_kickers(&mut self, actions: &[Play]) {
        let joker_side = |p: &Play| p.kind == "full" && p.cards[3] % 54 >= 52;
        if !actions.iter().any(joker_side) {
            return;
        }
        // Score the same states in the same order before comparing siblings.
        self.solve(self.all);
        let mut alternatives = HashSet::new();
        for p in actions {
            self.continuation(self.all - self.key(&p.cards), actions.len());
            if p.kind == "full" && !joker_side(p) {
                alternatives.insert((p.high, self.key(&p.cards[..3]), self.key(&p.cards[3..])));
            }
        }
        let mut seen = HashSet::new();
        for p in actions.iter().filter(|p| joker_side(p)) {
            let rest = self.all - self.key(&p.cards);
            if rest == 0 || !seen.insert((p.high, rest)) {
                continue;
            }
            let triple = self.key(&p.cards[..3]);
            let pair = self.key(&p.cards[3..]);
            let joker = self.groups.iter().position(|g| g.need == pair).unwrap();
            let groups = self.chain(self.cache[&rest]);
            for (i, &index) in groups.iter().enumerate() {
                let g = self.groups[index];
                if g.size == 2 && alternatives.contains(&(p.high, triple, g.need)) {
                    self.offer(groups.iter().enumerate().rev().map(|(j, &group)| {
                        if i == j {
                            joker
                        } else {
                            group
                        }
                    }));
                }
            }
        }
    }

    fn chain(&self, mut root: usize) -> Vec<usize> {
        let mut groups = Vec::new();
        while root != 0 {
            let route = self.routes[root];
            groups.push(route.group);
            root = route.tail;
        }
        groups
    }

    fn offer(&mut self, reversed: impl Iterator<Item = usize>) {
        let (mut cards, mut tail) = (0, 0);
        for group in reversed {
            let g = self.groups[group];
            cards += g.need;
            let plan = self.routes[tail].plan.with(g.plan);
            if let Some(&index) = self.cache.get(&cards) {
                let old = self.routes[index].plan;
                if (old.debt, old.turns) <= (plan.debt, plan.turns) {
                    tail = index;
                    continue;
                }
            }
            self.routes.push(Route {
                plan,
                group,
                tail,
                ..Route::default()
            });
            tail = self.routes.len() - 1;
            self.cache.insert(cards, tail);
        }
    }

    fn search(&mut self, cards: u128, candidate: bool) -> usize {
        let mut best = Route {
            plan: Plan {
                debt: i32::MAX,
                ..Plan::default()
            },
            ..Route::default()
        };
        if let Some(&index) = self.cache.get(&cards) {
            best = self.routes[index];
            // Give a bounded suffix its own budget when it becomes a real
            // candidate. Equivalent physical copies must get the same score.
            if best.complete || best.evaluated || !candidate {
                return index;
            }
        }
        // Anchor on a scarce card. Once the work budget is spent, follow
        // the first fitting continuation to a complete, still legal cover.
        let row = self
            .rows
            .iter()
            .position(|(mask, _)| mask & cards != 0)
            .unwrap();
        let mut complete = true;
        for i in 0..self.rows[row].1.len() {
            if self.budget == 0 && best.plan.debt != i32::MAX {
                complete = false;
                break;
            }
            let group = self.rows[row].1[i];
            let g = self.groups[group];
            if ((cards | self.guards) - g.need) & self.guards != self.guards
                || g.plan.debt > best.plan.debt
            {
                continue;
            }
            // Charge legal branches only. A long row of overlapping
            // straights that no longer fit mustn't starve other branches.
            self.budget = self.budget.saturating_sub(1);
            let tail = self.search(cards - g.need, false);
            complete &= self.routes[tail].complete;
            let plan = self.routes[tail].plan.with(g.plan);
            if (plan.debt, plan.turns) < (best.plan.debt, best.plan.turns) {
                best.plan = plan;
                best.group = group;
                best.tail = tail;
            }
        }
        best.complete = complete;
        best.evaluated = candidate;
        let index = self.routes.len();
        self.routes.push(best);
        self.cache.insert(cards, index);
        index
    }

    pub fn layout(&self, hand: &[u8], actions: &[Play], spent: &[u8]) -> Vec<Play> {
        let mut free: Vec<_> = hand
            .iter()
            .copied()
            .filter(|id| !spent.contains(id))
            .collect();
        let mut left = self.selected(self.key(&free));
        let mut result = Vec::new();
        while left != 0 {
            let route = self.routes[left];
            let mut group = actions[self.groups[route.group].declaration].clone();
            left = route.tail;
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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ai::View;
    use crate::cards::{moves, resolve};

    // Over a thousand legal declarations. In the first deal the old search
    // valued a lone big joker over 334455 by inventing two extra turns in
    // the latter's continuation. In the second it spent both jokers on 999.
    const OPENINGS: [[u8; 27]; 2] = [
        [
            74, 88, 85, 84, 39, 40, 3, 54, 46, 42, 63, 47, 56, 32, 103, 53, 21, 67, 7, 34, 77, 2,
            12, 11, 96, 58, 95,
        ],
        [
            92, 48, 85, 5, 84, 31, 27, 4, 34, 53, 40, 42, 22, 55, 89, 107, 56, 11, 71, 18, 88, 78,
            59, 30, 12, 82, 37,
        ],
    ];

    fn opening(hand: &[u8]) -> View<'_> {
        View {
            hand,
            seat: 0,
            level: 2,
            levels: [2; 2],
            ace_tries: [0; 2],
            counts: [27; 4],
            top: None,
            leader: 0,
            played: &[],
            history: &[],
        }
    }

    fn summarize(groups: &[Play], table: &Table) -> Plan {
        groups
            .iter()
            .fold(Plan::default(), |plan, p| plan.with(Plan::group(p, table)))
    }

    #[test]
    fn a_secure_cover_matches_the_independent_balanced_arranger() {
        use crate::arrange::arrange_with_context;
        use rand::{rngs::StdRng, seq::SliceRandom, SeedableRng};
        let mut rng = StdRng::seed_from_u64(34104);
        let mut checked = 0;
        for level in 2..=14 {
            let mut deck: Vec<_> = (0..108u8).filter(|&id| !wild(id, level)).collect();
            for n in 2..=9 {
                deck.shuffle(&mut rng);
                let wild = 4 * (level - 2) + 2;
                let mut hand = deck[..7].to_vec();
                hand.extend([wild, wild + 54]);
                let played = &deck[7 + n..];
                let v = View {
                    counts: [9, n, 0, 0],
                    played,
                    level,
                    levels: [level; 2],
                    ..opening(&hand)
                };
                let table = Table::new(&v);
                let balanced = arrange_with_context(&hand, level, "balanced", played, &[]);
                if balanced.groups.iter().filter(|g| !table.secure(g)).count() > 1 {
                    continue;
                }
                let actions = moves(&hand, level);
                let mut planner = Planner::new(&hand, level, &actions, &table);
                let plan = planner.solve(planner.all);
                let layout = planner.layout(&hand, &actions, &[]);
                assert_eq!(summarize(&layout, &table), plan);
                assert!(plan.secure + 1 >= plan.turns, "{hand:?} {level} {layout:?}");
                assert!(layout.len() <= balanced.groups.len());
                checked += 1;
            }
        }
        assert!(checked >= 10);
    }

    #[test]
    fn any_group_can_go_first_even_with_zero_budget() {
        for hand in OPENINGS {
            let table = Table::new(&opening(&hand));
            let actions = moves(&hand, 2);
            let mut planner = Planner::new(&hand, 2, &actions, &table);
            let before = planner.solve(planner.all);
            let groups = planner.layout(&hand, &actions, &[]);
            planner.budget = 0;
            for group in &groups {
                let rest = planner.all - planner.key(&group.cards);
                let after = planner.continuation(rest, 3001);
                let restored = after.with(Plan::group(group, &table));
                assert!(
                    (restored.debt, restored.turns) <= (before.debt, before.turns),
                    "{group:?}: {restored:?} vs {before:?}"
                );
                let layout = planner.layout(&hand, &actions, &group.cards);
                assert_eq!(after, summarize(&layout, &table));
                let mut ids = group.cards.clone();
                for p in layout {
                    assert!(resolve(&p.cards, 2)
                        .iter()
                        .any(|q| q.kind == p.kind && q.high == p.high && q.wild_as == p.wild_as));
                    ids.extend(p.cards);
                }
                ids.sort_unstable();
                let mut expected = hand;
                expected.sort_unstable();
                assert_eq!(ids, expected);
            }
        }
    }

    #[test]
    fn improved_suffixes_cannot_rewrite_previously_scored_layouts() {
        for hand in OPENINGS {
            let table = Table::new(&opening(&hand));
            let actions = moves(&hand, 2);
            let mut planner = Planner::new(&hand, 2, &actions, &table);
            planner.solve(planner.all);
            let initial = planner.layout(&hand, &actions, &[]);
            let mut scored = Vec::new();
            for action in &actions {
                let rest = planner.all - planner.key(&action.cards);
                let plan = planner.continuation(rest, actions.len());
                scored.push((action, plan));
            }
            assert_eq!(initial, planner.layout(&hand, &actions, &[]));
            for (action, plan) in scored {
                let layout = planner.layout(&hand, &actions, &action.cards);
                assert_eq!(plan, summarize(&layout, &table));
            }
        }
    }

    #[test]
    fn loose_pair_can_replace_a_joker_kicker_without_breaking_a_bomb() {
        for (hand, triple, side) in [
            (
                [
                    101, 60, 107, 105, 29, 53, 47, 13, 71, 83, 94, 24, 21, 63, 66, 65, 8, 82, 84,
                    12, 56, 2, 37, 25, 81, 62, 79,
                ],
                [8, 62, 63],
                [66, 13],
            ),
            (
                [
                    73, 82, 23, 89, 53, 35, 62, 107, 79, 26, 55, 58, 24, 67, 92, 12, 2, 94, 4, 13,
                    70, 22, 36, 83, 44, 29, 91,
                ],
                [12, 13, 67],
                [70, 73],
            ),
        ] {
            let v = opening(&hand);
            let table = Table::new(&v);
            let actions = moves(&hand, 2);
            let mut planner = Planner::new(&hand, 2, &actions, &table);
            planner.prepare_kickers(&actions);
            let rem = planner.all - planner.key(&triple);
            let spent = planner.continuation(rem - planner.key(&[53, 107]), actions.len());
            let saved = planner.continuation(rem - planner.key(&side), actions.len());
            let mut used = triple.to_vec();
            used.extend(side);
            let layout = planner.layout(&hand, &actions, &used);
            assert_eq!(summarize(&layout, &table), saved);
            assert!(saved.turns <= spent.turns && saved.bombs >= spent.bombs);
            assert!(saved.controls > spent.controls && saved.debt < spent.debt);
            assert!(layout.iter().any(|p| p.kind == "pair" && p.high == 17));
            let (play, groups) = crate::ai::delegated_play(&v).unwrap();
            assert!(!play.cards.iter().any(|id| id % 54 == 53));
            assert_eq!(crate::ai::delegated_play(&v).unwrap(), (play, groups));
        }
    }

    #[test]
    fn a_winning_full_house_can_still_spend_the_joker_pair() {
        let mut v = opening(&[8, 9, 10, 53, 107]);
        v.counts[0] = v.hand.len();
        let (play, groups) = crate::ai::delegated_play(&v).unwrap();
        assert_eq!(play.kind, "full");
        assert!(groups.is_empty());
    }
}
