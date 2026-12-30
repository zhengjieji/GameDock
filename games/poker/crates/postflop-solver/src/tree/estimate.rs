//! The betting rules after a deal do not depend on card identities. Visit
//! each betting sequence once, weighted by the exact number of live public
//! boards. Keep board-specific blocker counts and projected exports separate.
use super::{
    exact_menu, export_boards, export_limit, max_nodes, max_work_per_pass, memory_limit,
    node_bytes, output_bytes, work_limit, Config, Deck, ExactMenu, State, REPORT_PASSES,
};
use serde_json::{json, Value};

#[derive(Default)]
struct Street {
    boards: usize,
    exported: usize,
    rows: [usize; 2],
    links: usize,
    showdown: u64,
}

struct Plan<'a> {
    cfg: &'a Config,
    streets: [Street; 6],
    widths: [usize; 2],
    nodes: u64,
    cells: u64,
    tree: u64,
    output: u64,
    work: u64,
    exported: u64,
    complete: bool,
}

impl Plan<'_> {
    fn end(
        &mut self,
        street: usize,
        committed: u64,
        menu: Option<&ExactMenu<'_>>,
    ) -> Result<(), String> {
        if street == 5 || committed == self.cfg.stack {
            self.work += self.streets[street].showdown;
            return Ok(());
        }
        self.visit(
            State::street(street + 1, committed, self.cfg.min_bet),
            menu.and_then(|m| m.deal.as_deref()),
        )
    }

    fn visit(&mut self, s: State, menu: Option<&ExactMenu<'_>>) -> Result<(), String> {
        // Bound planning even for deliberately enormous raise menus. All
        // accepted trees fit below this threshold. Return proven lower bounds
        // for truncated measurements, never a false precision or a green light.
        if self.nodes > 2_000_000 {
            self.complete = false;
            return Ok(());
        }
        let street = s.board; // a street number in this grouped traversal
        let stats = &self.streets[street];
        let actor = s.actor;
        let price = s.street[1 - actor];
        let cap = self.cfg.stack - s.base;
        let targets = s.targets(self.cfg, street, menu)?;
        let count = targets.len() + if price > 0 { 2 } else { 1 };
        let boards = stats.boards as u64;
        if !self.cfg.root_only || self.nodes == 0 {
            let deals = if (actor == 1 || price > 0) && price < cap {
                stats.links
            } else {
                0
            };
            self.output += output_bytes(count, stats.exported, stats.rows[actor], deals);
            self.exported += stats.exported as u64;
        }
        self.nodes += boards;
        self.cells += boards * (count * self.widths[actor]) as u64;
        self.tree += boards * node_bytes(count, self.widths[actor]) as u64;
        self.work += boards * (count * (self.widths[0] + self.widths[1])) as u64;
        if actor == 0 && price == 0 {
            self.visit(
                State { actor: 1, ..s },
                menu.and_then(|m| m.children.get(&0)),
            )?;
        } else {
            self.end(street, s.base + price, menu)?;
        }
        for to in targets {
            if !self.complete {
                break;
            }
            self.visit(s.after_wager(to), menu.and_then(|m| m.children.get(&to)))?;
        }
        Ok(())
    }
}

pub(crate) fn measure(
    cfg: &Config,
    deck: &Deck,
    workstation: bool,
    completed: usize,
) -> Result<Value, String> {
    let allowed = max_work_per_pass(cfg, completed, false)?;
    let projected = export_boards(cfg, deck)?;
    let mut plan = Plan {
        cfg,
        streets: Default::default(),
        widths: deck.hands.each_ref().map(Vec::len),
        nodes: 0,
        cells: 0,
        tree: 0,
        output: 0,
        work: 0,
        exported: 0,
        complete: true,
    };
    for (id, board) in deck.boards.iter().enumerate() {
        let row = &mut plan.streets[board.cards.len()];
        row.boards += 1;
        row.showdown += board.show_cost as u64;
        if cfg.rake_bps != 0 {
            row.showdown += (board.order[0].len() + board.order[1].len()) as u64;
        }
        if cfg.export_runout.is_none() || projected.contains(&id) {
            row.exported += 1;
            row.rows[0] += board.order[0].len();
            row.rows[1] += board.order[1].len();
            row.links += if cfg.export_runout.is_some() {
                board.next.len().min(1)
            } else {
                board.next.len()
            };
        }
    }
    plan.visit(
        State::street(cfg.board.len(), 0, cfg.min_bet),
        Some(&exact_menu(cfg)),
    )?;
    let large = cfg.large_tree;
    let mut reasons = Vec::new();
    if large && !workstation {
        reasons.push("workstation");
    }
    if plan.nodes > max_nodes(large) as u64 {
        reasons.push("node_count");
    }
    if plan.tree > memory_limit(cfg.profile()) as u64 {
        reasons.push("tree_bytes");
    }
    if plan.output > export_limit(cfg.profile()) as u64 {
        reasons.push("export_bytes");
    }
    let passes = work_limit(cfg.profile()) / plan.work;
    let iterations = if passes < REPORT_PASSES {
        0
    } else {
        (completed as u64 + passes - REPORT_PASSES).min(20_000)
    };
    if plan.work > allowed {
        reasons.push("work");
    }
    Ok(json!({
        "complete":plan.complete, "fits":plan.complete&&reasons.is_empty(), "reasons":reasons,
        "large_tree":large,"node_count":plan.nodes,"exported_nodes":plan.exported,
        "strategy_cells":plan.cells,"tree_bytes":plan.tree,"export_bytes":plan.output,
        "work_per_pass":plan.work,"max_iterations":if plan.complete {iterations}else{0},
        "limits":{"node_count":max_nodes(large),"tree_bytes":memory_limit(cfg.profile()),
            "export_bytes":export_limit(cfg.profile()),"work":work_limit(cfg.profile())}
    }))
}
