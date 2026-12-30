use super::{cards::Deck, Config, Profile};
use std::collections::BTreeMap;

// Each edge follows a non-terminal action on this street. At a decision
// there is at most one way to close the street without ending the hand:
// a second check or a call. That edge is shared by all legal public cards.
#[derive(Default)]
struct ExactMenu<'a> {
    extra: &'a [u64],
    children: BTreeMap<u64, ExactMenu<'a>>,
    deal: Option<Box<ExactMenu<'a>>>,
}

impl ExactMenu<'_> {
    fn check_and_merge(
        &self,
        s: State,
        cap: u64,
        price: u64,
        targets: &mut Vec<u64>,
    ) -> Result<(), String> {
        for &to in self.extra {
            if to <= price
                || to > cap
                || (to < cap && to - price < s.last)
                || (price != 0 && s.raises >= 8)
            {
                return Err(format!("Illegal exact_actions wager {to} facing {price}"));
            }
            targets.push(to);
        }
        targets.sort_unstable();
        targets.dedup();
        if targets.len() + if price == 0 { 1 } else { 2 } > 11 {
            return Err("Too many actions at exact_actions node (maximum 11)".into());
        }
        // Only a first check or a non-terminal aggression can be followed
        // by another wager. In particular, 0 never means fold here.
        for &to in self.children.keys() {
            if !(to == 0 && price == 0 && s.actor == 0) && (to == cap || !targets.contains(&to)) {
                return Err(format!("Unreachable exact_actions path at {to}"));
            }
        }
        Ok(())
    }

    // Check the sparse action paths before measuring or building any boards.
    // Even a budget-truncated estimate must reject an unreachable request.
    // Here s.board is a street number, as in the grouped estimator.
    fn validate(&self, cfg: &Config, s: State) -> Result<(), String> {
        s.targets(cfg, s.board, Some(self))?;
        for (&to, child) in &self.children {
            let next = if to == 0 {
                State { actor: 1, ..s }
            } else {
                s.after_wager(to)
            };
            child.validate(cfg, next)?;
        }
        if let Some(deal) = &self.deal {
            let price = s.street[1 - s.actor];
            let base = s.base + price;
            if s.board >= 5 || base >= cfg.stack || (s.actor == 0 && price == 0) {
                return Err("Unreachable exact_actions street".into());
            }
            deal.validate(cfg, State::street(s.board + 1, base, cfg.min_bet))?;
        }
        Ok(())
    }
}

#[derive(Clone, Default)]
pub struct Cell {
    pub regret: f64,
    pub sum: f64,
}
pub const TREE_BYTES: usize = 96_000_000;
pub const MAX_CELLS: usize = TREE_BYTES / std::mem::size_of::<Cell>();
// Explicit local workstation profile. Byte ceilings cover the node estimates
// plus both f64 accumulators. The postflop solver never drops a holding.
pub const LARGE_TREE_BYTES: usize = 3_300_000_000;
pub const LARGE_MAX_CELLS: usize = LARGE_TREE_BYTES / std::mem::size_of::<Cell>();
#[cfg(target_pointer_width = "64")]
pub const HIGH_TREE_BYTES: usize = 10_000_000_000;
#[cfg(not(target_pointer_width = "64"))]
pub const HIGH_TREE_BYTES: usize = LARGE_TREE_BYTES;
pub const HIGH_MAX_CELLS: usize = HIGH_TREE_BYTES / std::mem::size_of::<Cell>();
pub const fn max_nodes(large: bool) -> usize {
    if large {
        300_000
    } else {
        110_000
    }
}
pub struct Node {
    pub id: usize,
    pub board: usize,
    pub pot: u64,
    pub actor: usize,
    pub actions: Vec<Action>,
    pub cells: Vec<Cell>,
    pub locked: Vec<bool>,
    pub fixed: Vec<(usize, Vec<f64>)>,
}
pub struct Action {
    pub label: String,
    pub to: u64,
    pub next: Next,
}
pub enum Next {
    Fold(usize, f64),
    Show(f64),
    Same(Box<Node>),
    Deal(Vec<Lane>),
}
pub type Lane = Vec<(u8, Node)>;

impl Node {
    pub(super) fn allocate(&mut self, deck: &Deck) -> Result<(), String> {
        let count = self.actions.len() * deck.hands[self.actor].len();
        self.cells
            .try_reserve_exact(count)
            .map_err(|_| "Insufficient host memory for strategy")?;
        self.cells.resize(count, Cell::default());
        Ok(())
    }

    // Checkpoint order follows the public ids, independent of how draws are
    // partitioned into worker lanes.
    pub fn walk_mut(
        &mut self,
        visit: &mut impl FnMut(&mut Self) -> Result<(), String>,
    ) -> Result<(), String> {
        visit(self)?;
        for action in &mut self.actions {
            match &mut action.next {
                Next::Same(child) => child.walk_mut(visit)?,
                Next::Deal(lanes) => {
                    for (_, child) in lanes.iter_mut().flatten() {
                        child.walk_mut(visit)?;
                    }
                }
                _ => {}
            }
        }
        Ok(())
    }
}
#[derive(Clone, Copy)]
struct State {
    board: usize,
    actor: usize,
    // Each seat had committed base chips before this street.
    base: u64,
    street: [u64; 2],
    last: u64,
    raises: usize,
}
mod estimate;
pub(super) use estimate::measure;

fn exact_menu(cfg: &Config) -> ExactMenu<'_> {
    let mut menu = ExactMenu::default();
    for extra in &cfg.exact_actions {
        let mut branch = &mut menu;
        for round in &extra.prior {
            // Config::validate requires the last total to repeat the previous
            // one. Consume that final check/call via the distinct deal edge.
            for &to in &round[..round.len() - 1] {
                branch = branch.children.entry(to).or_default();
            }
            branch = branch.deal.get_or_insert_default();
        }
        for &to in &extra.path {
            branch = branch.children.entry(to).or_default();
        }
        branch.extra = &extra.to;
    }

    menu
}

pub(super) fn validate_exact(cfg: &Config) -> Result<(), String> {
    if cfg.exact_actions.is_empty() {
        return Ok(());
    }
    exact_menu(cfg).validate(cfg, State::street(cfg.board.len(), 0, cfg.min_bet))
}

fn export_boards(cfg: &Config, deck: &Deck) -> Result<Vec<usize>, String> {
    let mut path_ids = Vec::new();
    if let Some(path) = &cfg.export_runout {
        let mut board = 0;
        path_ids.push(board);
        for card in path {
            board = deck.boards[board]
                .next
                .iter()
                .find(|(c, _)| super::cards::name(*c) == *card)
                .map(|&(_, id)| id)
                .ok_or("Invalid or blocked export_runout card")?;
            path_ids.push(board);
        }
    }

    Ok(path_ids)
}
pub(super) const fn export_limit(profile: Profile) -> usize {
    match profile {
        Profile::Standard => 50_000_000,
        Profile::Workstation => 96_000_000,
        // A river view includes its flop and turn ancestors. Keep the
        // lifetime of this projected result inside the exclusive large slot.
        Profile::HighMemory => 256_000_000,
    }
}
const fn work_limit(profile: Profile) -> u64 {
    match profile {
        Profile::Standard => 500_000_000,
        Profile::Workstation => 64_000_000_000,
        Profile::HighMemory => 360_000_000_000,
    }
}

// Every job still pays for the best-response and profile passes. A read
// pays for both even when no optimizer iterations are requested.
const REPORT_PASSES: u64 = 2;
fn max_work_per_pass(cfg: &Config, completed: usize, recheck_goal: bool) -> Result<u64, String> {
    let additional = cfg
        .iterations
        .checked_sub(completed)
        .ok_or("Iteration target is below completed iterations")?;
    Ok(work_limit(cfg.profile()) / (additional as u64 + REPORT_PASSES + u64::from(recheck_goal)))
}

const fn memory_limit(profile: Profile) -> usize {
    match profile {
        Profile::Standard => TREE_BYTES,
        Profile::Workstation => LARGE_TREE_BYTES,
        Profile::HighMemory => HIGH_TREE_BYTES,
    }
}
fn node_bytes(count: usize, n: usize) -> usize {
    256 + count * (144 + n * std::mem::size_of::<Cell>())
}
pub(super) fn output_bytes(count: usize, nodes: usize, rows: usize, deals: usize) -> u64 {
    // Each decision adds a row array (hand label, path probability, one
    // number per action) and one node-level record, never a map per combo.
    let quality = nodes as u64 * 1800 + rows as u64 * (144 + 36 * count) as u64;
    nodes as u64 * (1080 + count * 900) as u64
        + rows as u64 * (1080 + 72 * count) as u64
        + deals as u64 * 810
        + quality
}
impl State {
    fn after_wager(self, to: u64) -> Self {
        let s = self;
        let a = s.actor;
        let b = 1 - a;
        let price = s.street[b];
        let mut next = State {
            actor: b,
            last: to - price,
            raises: s.raises + usize::from(price > 0),
            ..s
        };
        next.street[a] = to;

        next
    }
    fn targets(
        self,
        cfg: &Config,
        street: usize,
        menu: Option<&ExactMenu<'_>>,
    ) -> Result<Vec<u64>, String> {
        let s = self;
        let a = s.actor;
        let price = s.street[1 - a];
        let call = price - s.street[a];
        let cap = cfg.stack - s.base;
        let pot = cfg.pot + 2 * s.base + s.street[a] + price;
        let mut targets = Vec::new();
        let (bets, raises, limit, jam) = match cfg
            .street_menus
            .iter()
            .find(|m| m.street as usize == street)
        {
            Some(m) => (&m.bets, &m.raises, m.max_raises, m.allow_all_in),
            None => (&cfg.bets, &cfg.raises, cfg.max_raises, cfg.allow_all_in),
        };
        if price == 0 || s.raises < limit {
            let sizes = if price == 0 { bets } else { raises };
            for &percent in sizes {
                let raw = ((pot + call) * percent + 50) / 100;
                let to = cap.min(price + raw.max(s.last));
                if to > price {
                    targets.push(to);
                }
            }
            if jam && cap > price {
                targets.push(cap);
            }
        }
        if let Some(branch) = menu {
            branch.check_and_merge(s, cap, price, &mut targets)?;
        } else {
            targets.sort_unstable();
            targets.dedup();
        }

        Ok(targets)
    }

    fn street(board: usize, base: u64, min_bet: u64) -> Self {
        Self {
            board,
            actor: 0,
            base,
            street: [0, 0],
            last: min_bet,
            raises: 0,
        }
    }
}

#[derive(Default)]
pub struct Budget {
    pub nodes: usize,
    pub cells: usize,
    pub depth: usize,
    pub bytes: usize,
    pub export: usize,
    pub exported_nodes: usize,
    // Original DFS node id -> dense output id. Empty for regular exports.
    pub projected: Vec<usize>,
    export_boards: Vec<usize>,
    pub work: usize,
    max_work_per_pass: u64,
}

pub struct Builder<'a> {
    pub cfg: &'a Config,
    pub deck: &'a Deck,
    pub budget: Budget,
    pub progress: &'a mut dyn FnMut(usize, usize) -> bool,
}

impl Builder<'_> {
    pub fn build(&mut self, completed: usize, recheck_goal: bool) -> Result<Node, String> {
        let mut root = self.topology(completed, recheck_goal)?;
        root.walk_mut(&mut |node| node.allocate(self.deck))?;
        Ok(root)
    }

    // Validate the whole game and size its exported path before allocating
    // any strategy cells. A read-only view can then discard unrelated draws.
    pub(super) fn topology(
        &mut self,
        completed: usize,
        recheck_goal: bool,
    ) -> Result<Node, String> {
        self.budget.max_work_per_pass = max_work_per_pass(self.cfg, completed, recheck_goal)?;
        self.budget.export_boards = export_boards(self.cfg, self.deck)?;
        let menu = exact_menu(self.cfg);
        self.node(
            State::street(0, 0, self.cfg.min_bet),
            1,
            (!self.cfg.exact_actions.is_empty()).then_some(&menu),
        )
    }
    fn check_budget(&self) -> Result<(), String> {
        let large = self.cfg.large_tree;
        let bytes = memory_limit(self.cfg.profile());
        if self.budget.bytes > bytes || self.budget.nodes > max_nodes(large) {
            return Err(
                "Tree memory limit. Reduce sizes, raise cap or ranges, or start later.".into(),
            );
        }
        if self.budget.export > export_limit(self.cfg.profile()) {
            return Err(
                "Node output exceeds budget. Use root_only, export_runout or reduce sizes, raises or ranges."
                    .into(),
            );
        }
        if self.budget.work as u64 > self.budget.max_work_per_pass {
            return Err("Work limit. Reduce iterations, sizes, raises or range lengths.".into());
        }
        Ok(())
    }

    fn end_street(
        &mut self,
        state: State,
        committed: u64,
        depth: usize,
        menu: Option<&ExactMenu<'_>>,
    ) -> Result<Next, String> {
        let deck = self.deck;
        let board = &deck.boards[state.board];
        if board.next.is_empty() || committed == self.cfg.stack {
            self.budget.work += board.show_cost;
            if self.cfg.rake_bps != 0 {
                self.budget.work += board.order[0].len() + board.order[1].len();
            }
            self.check_budget()?;
            return Ok(Next::Show(self.cfg.pot as f64 * 0.5 + committed as f64));
        }
        let continuation = menu.and_then(|m| m.deal.as_deref());
        let mut turns = Vec::with_capacity(board.next.len());
        for &(c, id) in &board.next {
            let next = State::street(id, committed, self.cfg.min_bet);
            turns.push((c, self.node(next, depth + 1, continuation)?));
        }
        let count = if state.board == 0 {
            self.cfg.threads
        } else {
            1
        };
        if count == 1 {
            return Ok(Next::Deal(vec![turns]));
        }
        let mut iter = turns.into_iter();
        let mut lanes = Vec::with_capacity(count);
        for remaining in (1..=count).rev() {
            let size = iter.len().div_ceil(remaining);
            lanes.push(iter.by_ref().take(size).collect());
        }
        Ok(Next::Deal(lanes))
    }

    fn node(
        &mut self,
        s: State,
        depth: usize,
        menu: Option<&ExactMenu<'_>>,
    ) -> Result<Node, String> {
        let id = self.budget.nodes;
        self.budget.nodes += 1;
        self.budget.depth = self.budget.depth.max(depth);
        if id.is_multiple_of(4096) && !(self.progress)(0, self.cfg.iterations) {
            return Err("Cancelled".into());
        }
        let a = s.actor;
        let b = 1 - a;
        let cap = self.cfg.stack - s.base;
        let price = s.street[b];
        let call = price - s.street[a];
        let pot = self.cfg.pot + 2 * s.base + s.street[a] + s.street[b];
        let targets = s.targets(self.cfg, self.deck.boards[s.board].cards.len(), menu)?;
        let count = targets.len() + if call > 0 { 2 } else { 1 };
        let n = self.deck.hands[a].len();
        self.budget.cells += count * n;
        self.budget.bytes += node_bytes(count, n);
        self.budget.work += count * (n + self.deck.hands[b].len());
        let export = if self.cfg.export_runout.is_some() {
            let include = self.budget.export_boards.contains(&s.board);
            self.budget.projected.push(if include {
                self.budget.exported_nodes
            } else {
                usize::MAX
            });
            include
        } else {
            !self.cfg.root_only || id == 0
        };
        if export {
            self.budget.exported_nodes += 1;
            let rows = self.deck.boards[s.board].order[a].len();
            let deals = if (a == 1 || call > 0) && price < cap {
                let cards = self.deck.boards[s.board].next.len();
                if self.cfg.export_runout.is_some() {
                    cards.min(1)
                } else {
                    cards
                }
            } else {
                0
            };
            self.budget.export += output_bytes(count, 1, rows, deals) as usize;
        }
        self.check_budget()?;
        let mut actions = Vec::with_capacity(count);
        if call > 0 {
            let stake = self.cfg.pot as f64 * 0.5 + (s.base + s.street[a]) as f64;
            actions.push(Action {
                label: "Fold".into(),
                to: 0,
                next: Next::Fold(b, stake),
            });
            actions.push(Action {
                label: format!("Call {call}"),
                to: price,
                next: self.end_street(s, s.base + price, depth, menu)?,
            });
        } else {
            let next = if a == 0 {
                Next::Same(Box::new(self.node(
                    State { actor: b, ..s },
                    depth + 1,
                    menu.and_then(|m| m.children.get(&0)),
                )?))
            } else {
                self.end_street(s, s.base, depth, menu)?
            };
            actions.push(Action {
                label: "Check".into(),
                to: 0,
                next,
            });
        }
        for to in targets {
            let next = s.after_wager(to);
            let label = if to == cap {
                format!("All-in {to}")
            } else if price == 0 {
                format!("Bet {to}")
            } else {
                format!("Raise to {to}")
            };
            actions.push(Action {
                label,
                to,
                next: Next::Same(Box::new(self.node(
                    next,
                    depth + 1,
                    menu.and_then(|m| m.children.get(&to)),
                )?)),
            });
        }
        let cells = Vec::new();
        Ok(Node {
            id,
            actor: a,
            board: s.board,
            pot,
            actions,
            cells,
            locked: vec![],
            fixed: vec![],
        })
    }
}
