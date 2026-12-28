//! Bind each constraint exactly once, after node ids and action order are final.
use super::{
    cards::Deck,
    tree::{Next, Node},
};
use serde::Deserialize;
use std::collections::BTreeMap;

#[derive(Deserialize, Clone)]
#[serde(deny_unknown_fields)]
pub struct Lock {
    node: usize,
    combo: String,
    strategy: Vec<f64>,
}
pub fn apply(locks: &[Lock], deck: &Deck, root: &mut Node) -> Result<(), String> {
    let mut pending: BTreeMap<usize, Vec<&Lock>> = BTreeMap::new();
    for lock in locks {
        pending.entry(lock.node).or_default().push(lock);
    }
    bind(root, deck, &mut pending)?;
    if let Some(id) = pending.keys().next() {
        return Err(format!("Unknown lock node {id}"));
    }
    Ok(())
}
fn bind(
    node: &mut Node,
    deck: &Deck,
    pending: &mut BTreeMap<usize, Vec<&Lock>>,
) -> Result<(), String> {
    if pending.is_empty() {
        return Ok(());
    }
    if let Some(rows) = pending.remove(&node.id) {
        let k = node.actions.len();
        node.locked = vec![false; deck.hands[node.actor].len()];
        for row in rows {
            let context = format!("Lock at node {} ({})", node.id, row.combo);
            let i = deck
                .find_hand(node.board, node.actor, &row.combo)
                .ok_or_else(|| {
                    format!("{context}: missing, blocked or incompatible combo for actor")
                })?;
            if node.locked[i] {
                return Err(format!("{context}: duplicate lock"));
            }
            let sum = row.strategy.iter().sum::<f64>();
            if row.strategy.len() != k
                || row.strategy.iter().any(|x| !(0.0..=1.0).contains(x))
                || (sum - 1.0).abs() > 1e-8
            {
                return Err(format!(
                    "{context}: expected {k} probabilities from 0 to 1 summing to 1"
                ));
            }
            node.locked[i] = true;
            node.fixed
                .push((i, row.strategy.iter().map(|&p| p / sum).collect()));
        }
    }
    for edge in &mut node.actions {
        match &mut edge.next {
            Next::Same(child) => bind(child, deck, pending)?,
            Next::Deal(lanes) => {
                for (_, child) in lanes.iter_mut().flatten() {
                    bind(child, deck, pending)?;
                }
            }
            _ => {}
        }
    }
    Ok(())
}
