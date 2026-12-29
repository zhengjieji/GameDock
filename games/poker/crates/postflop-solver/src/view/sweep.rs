//! A horizontal comparison varies one public card, not one hand. The chance
//! denominator (45 on the flop, 44 on the turn) is constant over compatible
//! private deals. It cancels when conditioning on the complete action line.
use super::{Config, Deck, Next, Node, Runner};
use crate::{
    cards::name,
    tree::{export_limit, output_bytes, Budget},
};
use serde_json::{json, Value};

const INVALID: &str = "Invalid sweep path: choose a decision on the next street";

/// Check every destination and the exact output budget before reading even
/// the first branch. Mark the required children of each deal for replay.
pub(super) fn plan(
    cfg: &Config,
    deck: &Deck,
    root: &Node,
    runout: &[String],
    path: &[usize],
    budget: &mut Budget,
) -> Result<(), String> {
    let street = cfg.board.len() + runout.len() + 1;
    if street > 5 || path.len() >= budget.depth {
        return Err(INVALID.into());
    }
    budget.projected.resize(budget.nodes, usize::MAX);
    let mut plan = Plan {
        deck,
        street,
        selected: &mut budget.projected,
        bytes: 0,
    };
    plan.visit(root, runout, path)?;
    if plan.bytes > export_limit(cfg.profile()) as u64 {
        return Err("Node output exceeds budget. Reduce sizes or ranges.".into());
    }
    Ok(())
}

struct Plan<'a> {
    deck: &'a Deck,
    street: usize,
    selected: &'a mut [usize],
    bytes: u64,
}

impl Plan<'_> {
    fn visit(&mut self, node: &Node, prefix: &[String], path: &[usize]) -> Result<(), String> {
        let Some((&action, tail)) = path.split_first() else {
            let board = &self.deck.boards[node.board];
            if board.cards.len() != self.street {
                return Err(INVALID.into());
            }
            // The comparison exports response diagnostics but no child links.
            self.bytes += output_bytes(node.actions.len(), 1, board.order[node.actor].len(), 0);
            return Ok(());
        };
        match &node.actions.get(action).ok_or(INVALID)?.next {
            Next::Same(child) => self.visit(child, prefix, tail),
            Next::Deal(lanes) => {
                let mut draws = lanes.iter().flatten();
                if let Some((card, rest)) = prefix.split_first() {
                    let (_, child) = draws
                        .find(|(c, _)| name(*c) == *card)
                        .ok_or("Invalid or blocked export_runout card")?;
                    self.selected[child.id] = 0;
                    self.visit(child, rest, tail)
                } else {
                    for (_, child) in draws {
                        self.selected[child.id] = 0;
                        self.visit(child, prefix, tail)?;
                    }
                    Ok(())
                }
            }
            _ => Err(INVALID.into()),
        }
    }
}

type Reach = [Vec<f64>; 2];

pub(super) fn run(
    deck: &Deck,
    root: &mut Node,
    path: &[usize],
    runner: &mut Runner<'_>,
    load: &mut impl FnMut(&mut Node) -> Result<(), String>,
) -> Result<Vec<Value>, String> {
    let mut sweep = Sweep {
        deck,
        runner,
        load,
        nodes: Vec::new(),
        log_mass: Vec::new(),
    };
    let reach = std::array::from_fn(|s| deck.hands[s].iter().map(|h| h.weight).collect());
    sweep.visit(root, reach, path)?;
    // A strategy may assign zero probability to the entire line. In that
    // case all nodes remain visible but no card gets a conditional frequency.
    let high = sweep
        .log_mass
        .iter()
        .copied()
        .fold(f64::NEG_INFINITY, f64::max);
    let mut sum = 0.;
    if high.is_finite() {
        for mass in &mut sweep.log_mass {
            *mass = (*mass - high).exp2();
            sum += *mass;
        }
    }
    for (node, mass) in sweep.nodes.iter_mut().zip(sweep.log_mass) {
        node["weight"] = json!(if sum > 0. { mass / sum } else { 0. });
    }
    Ok(sweep.nodes)
}

struct Sweep<'a, 'b, F> {
    deck: &'a Deck,
    runner: &'a mut Runner<'b>,
    load: &'a mut F,
    nodes: Vec<Value>,
    log_mass: Vec<f64>,
}

impl<F: FnMut(&mut Node) -> Result<(), String>> Sweep<'_, '_, F> {
    fn visit(&mut self, node: &mut Node, mut reach: Reach, path: &[usize]) -> Result<(), String> {
        let Some((&action, tail)) = path.split_first() else {
            let (mut row, log_mass) = self.runner.decision(node, [&reach[0], &reach[1]]);
            row["id"] = json!(self.nodes.len());
            self.nodes.push(row);
            self.log_mass.push(log_mass);
            return Ok(());
        };
        // Keep both unnormalized reaches through the final street's actions.
        // Blockers enter via Deck::compatible at the target, as in Walk::visit.
        let mut policy = vec![0.; node.cells.len()];
        node.write_policy(true, &mut policy);
        for (weight, strategy) in reach[node.actor]
            .iter_mut()
            .zip(policy.chunks_exact(node.actions.len()))
        {
            *weight *= strategy[action];
        }
        match &mut node.actions[action].next {
            Next::Same(child) => self.visit(child, reach, tail),
            Next::Deal(lanes) => {
                // Consume a branch as soon as it has contributed its row(s).
                // A turn branch already contains every river continuation.
                for (_, mut child) in std::mem::take(lanes).into_iter().flatten() {
                    if node.board == 0 {
                        child.walk_mut(&mut |n| n.allocate(self.deck))?;
                        (self.load)(&mut child)?;
                    }
                    self.visit(&mut child, reach.clone(), tail)?;
                }
                Ok(())
            }
            _ => Err(INVALID.into()),
        }
    }
}
