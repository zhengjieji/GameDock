//! Conditional best responses below an exported decision. We carry a
//! second vector beside the ordinary profile evaluation. Neither strategy
//! cells nor the values used for training and scoring are changed.
use super::{Deck, Node, Runner, Scratch};
use serde_json::{json, Map, Value};

#[derive(Clone, Default)]
pub(super) struct Responses {
    pub values: Vec<f64>,
    pub actions: Vec<f64>,
}

impl Responses {
    pub fn prepare(&mut self, hands: usize, actions: usize) {
        self.values.resize(hands, 0.0);
        self.values.fill(0.0);
        self.actions.resize(hands * actions, 0.0);
    }

    // At a villain node every child already contains the corresponding
    // reach-weighted villain probability. Add those values before the next
    // hero maximization. Maximizing by villain hand would allow clairvoyance.
    pub fn include(
        &mut self,
        child: &[f64],
        own: bool,
        action: usize,
        k: usize,
        locked: &[bool],
        policy: &[f64],
    ) {
        for (i, (&v, total)) in child.iter().zip(&mut self.values).enumerate() {
            if !own {
                *total += v;
            } else {
                let j = i * k + action;
                if !self.actions.is_empty() {
                    self.actions[j] = v;
                }
                if locked.get(i) == Some(&true) {
                    *total += policy[j] * v;
                } else if action == 0 || v > *total {
                    *total = v;
                }
            }
        }
    }
}

#[derive(Default)]
pub(super) struct Report {
    // Both passes use the same independent reaches. A single normalizer
    // includes the joint mass of compatible hands exactly once.
    gains: [f64; 2],
    pub mass: f64,
    rows: Vec<Value>,
}

impl Report {
    pub fn record_gain(
        &mut self,
        seat: usize,
        own: &[f64],
        best: &[f64],
        profile: &[f64],
        scales: [f64; 2],
    ) {
        self.gains[seat] = own
            .iter()
            .zip(best)
            .zip(profile)
            .map(|((&w, &best), &base)| (w * scales[seat]) * ((best - base) * scales[1 - seat]))
            .sum();
    }

    pub fn record_rows(
        &mut self,
        deck: &Deck,
        node: &Node,
        own: &[f64],
        buf: &Scratch,
        mass: f64,
        combos: &[Value],
    ) {
        self.mass = mass;
        let k = node.actions.len();
        let board = &deck.boards[node.board].cards;
        let mut rows = Vec::with_capacity(combos.len());
        for (i, hand) in deck.hands[node.actor].iter().enumerate() {
            if hand.ids.iter().any(|c| board.contains(c)) {
                continue;
            }
            let row = &combos[rows.len()];
            if row["reach"].as_f64() == Some(0.0) {
                rows.push(Value::Null);
                continue;
            }
            // No chance factor or opponent cards in this ratio. The own
            // reach arrived via our earlier *average* action probabilities.
            let path = (own[i] / hand.weight).clamp(0., 1.);
            let mut entry = Vec::with_capacity(k + 2);
            entry.push(Value::String(hand.label.clone()));
            entry.push(json!(path));
            for (j, &value) in buf.response.actions[i * k..(i + 1) * k].iter().enumerate() {
                let ev = deck.half + value / buf.child[i];
                // The old policy is feasible. Suppress tiny negative
                // differences from summation at ties and locked decisions.
                let old = row["action_ev"][j].as_f64().unwrap();
                debug_assert!(ev + 1e-7 * (1.0 + old.abs() + deck.half) >= old);
                entry.push(json!(ev.max(old)));
            }
            rows.push(Value::Array(entry));
        }
        self.rows = rows;
    }

    pub fn into_json(self, node: &Value) -> Value {
        let gain = |s: usize| (self.mass > 0.0).then(|| (self.gains[s] / self.mass).max(0.0));
        let mut item = json!({
            "source_id":node.get("source_id").unwrap_or(&node["id"]),
            "board":node["board"],"actor":node["actor"],
            "oop_gain":gain(0),"ip_gain":gain(1)
        });
        item["rows"] = Value::Array(self.rows);
        item
    }
}

impl Runner<'_> {
    pub(crate) fn finish_report(&mut self, report: &mut Value) {
        let mut flops = Map::new();
        let mut turns = Map::new();
        let mut rivers = Map::new();
        for (id, audit) in std::mem::take(&mut self.quality) {
            let node = &self.output[id];
            let street = match node["board"].as_array().unwrap().len() {
                3 => &mut flops,
                4 => &mut turns,
                5 => &mut rivers,
                _ => unreachable!("postflop decision"),
            };
            street.insert(id.to_string(), audit.into_json(node));
        }
        // A seek summary can only supply root metrics, never the quality
        // of this projection. Do not inherit diagnostics from an older view.
        for (name, items) in [
            ("flop_quality", flops),
            ("turn_quality", turns),
            ("river_quality", rivers),
        ] {
            report.as_object_mut().unwrap().remove(name);
            if !items.is_empty() {
                report[name] = Value::Object(items);
            }
        }
        report["nodes"] = Value::Array(std::mem::take(&mut self.output));
    }
}
