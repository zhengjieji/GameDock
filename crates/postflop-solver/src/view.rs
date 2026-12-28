//! Random access to the exact average policy of a finished solve.
//!
//! At the first chance layer record both players' counterfactual values
//! *after* reducing over all legal cards in canonical order. To render the
//! next street we still propagate both starting ranges through every action,
//! visit all continuations of the selected first draw and export the desired
//! nodes. Only the reduction passed back to the starting street comes from
//! the original solve. Conditioning that reduction on a selected draw would
//! give the player knowledge of the future. The two best-response reductions
//! cover the same legal draws, whether starting on the flop or turn.
use super::{
    checkpoint::{Frame, Index},
    tree::{Next, Node},
    Builder, Config, Deck, Pass, Profile, Runner, Workers,
};
mod seek;
mod sweep;
use bytes::Bytes;
pub use seek::{project_seek, sweep_seek, Projected};
use serde_json::{json, Value};
use std::{collections::BTreeMap, sync::Arc};

pub(super) struct Encoded {
    pub data: Bytes,
    pub index: Index,
}

impl Frame<'_> {
    /// Only the final frame has a matching full-game EV report. Intermediate
    /// checkpoints remain ordinary portable files without an attached index.
    pub fn encode_for_browsing(&mut self, request: &Value) -> Result<Bytes, String> {
        if !self.finished || self.input["board"].as_array().is_none_or(|b| b.len() == 5) {
            return self.encode_request(request).map(Bytes::from);
        }
        let (data, index) = self.encode_indexed(request)?;
        let data = Bytes::from(data);
        self.browsing = index.map(|index| Encoded {
            data: data.clone(),
            index,
        });
        Ok(data)
    }
}

type Key = (usize, usize, usize);
type Values = BTreeMap<Key, Vec<f64>>;

struct Start {
    totals: Values,
    responses: Values,
    cells: BTreeMap<usize, Vec<super::tree::Cell>>,
    bytes: usize,
}

fn deal_bytes(width: usize, responses: bool) -> usize {
    (width * 8 + 256) * if responses { 2 } else { 1 }
}

pub(super) struct Boundaries {
    start: Arc<Start>,
    reading: bool,
}

impl Boundaries {
    pub fn has_full_response(&self) -> bool {
        !self.reading || !self.start.responses.is_empty()
    }

    pub fn prepare(deck: &Deck, root: &Node, profile: Profile) -> Option<Self> {
        fn save(
            node: &Node,
            start: &mut Start,
            per_deal: usize,
            limit: usize,
            draws: &mut bool,
        ) -> Option<()> {
            start.bytes += node.cells.len() * std::mem::size_of::<super::tree::Cell>() + 128;
            if start.bytes > limit {
                return None;
            }
            start.cells.insert(node.id, node.cells.clone());
            for action in &node.actions {
                match &action.next {
                    Next::Same(n) => save(n, start, per_deal, limit, draws)?,
                    Next::Deal(_) => {
                        *draws = true;
                        start.bytes += per_deal;
                        if start.bytes > limit {
                            return None;
                        }
                    }
                    _ => {}
                }
            }
            Some(())
        }
        let limit = match profile {
            Profile::Standard => 4,
            Profile::Workstation => 16,
            Profile::HighMemory => 32,
        } << 20;
        let mut start = Start {
            totals: BTreeMap::new(),
            responses: BTreeMap::new(),
            cells: BTreeMap::new(),
            bytes: 0,
        };
        let mut draws = false;
        save(
            root,
            &mut start,
            deal_bytes(deck.hands[0].len() + deck.hands[1].len(), true),
            limit,
            &mut draws,
        )?;
        draws.then(|| Self {
            start: Arc::new(start),
            reading: false,
        })
    }

    pub fn chance(
        &mut self,
        node: usize,
        action: usize,
        seat: usize,
        values: &mut [f64],
        response: &mut [f64],
    ) {
        let key = (node, action, seat);
        if self.reading {
            values.copy_from_slice(&self.start.totals[&key]);
            if !response.is_empty() && !self.start.responses.is_empty() {
                response.copy_from_slice(&self.start.responses[&key]);
            }
        } else {
            let start = Arc::get_mut(&mut self.start).expect("exclusive final evaluation");
            start.totals.insert(key, values.to_vec());
            if !response.is_empty() {
                start.responses.insert(key, response.to_vec());
            }
        }
    }
}

/// Immutable and tied to exactly one validated archive. Indexes are never
/// supplied by a client or shared by two jobs. Cloning the underlying Bytes
/// for download does not allocate another copy of the checkpoint.
pub struct Viewer {
    file: Encoded,
    start: Arc<Start>,
    deck: Deck,
    cfg: Config,
    summary: Value,
}

impl Viewer {
    pub(super) fn new(
        file: Encoded,
        boundaries: Boundaries,
        deck: Deck,
        report: &Value,
        mut cfg: Config,
    ) -> Self {
        let mut summary = Value::Object(
            report
                .as_object()
                .unwrap()
                .iter()
                .filter(|(key, _)| {
                    !matches!(
                        key.as_str(),
                        "nodes" | "flop_quality" | "turn_quality" | "river_quality"
                    )
                })
                .map(|(key, value)| (key.clone(), value.clone()))
                .collect(),
        );
        summary["backend"] = json!("cpu");
        summary["gpu"] = Value::Null;
        summary["root_only"] = json!(false);
        cfg.root_only = false;
        cfg.iterations = report["iterations"].as_u64().unwrap() as usize;
        Self {
            file,
            start: boundaries.start,
            deck,
            cfg,
            summary,
        }
    }

    /// Extra memory retained beyond the existing RRCP. Include a conservative
    /// allowance for the board table, ranges, curve, and public configuration.
    pub fn bytes(&self) -> usize {
        let width = self.deck.hands[0].len() + self.deck.hands[1].len();
        self.file.index.bytes()
            + self.start.bytes
            + self.deck.representatives.len() * width * 8
            + self.deck.boards.len() * 384
            + width * 256
            + 1_048_576
    }

    /// True only for a handle to the original immutable bytes, not a copy.
    pub fn matches(&self, data: &Bytes) -> bool {
        std::ptr::eq(self.file.data.as_ref(), data.as_ref())
    }

    /// Same projection and budgets as leg_with_profile. All river branches
    /// of the chosen turn are evaluated even when selecting just one river.
    pub fn project(&self, runout: &[String]) -> Result<Value, String> {
        self.read(runout, None)
    }

    /// Compare a decision on every feasible next card after `runout`.
    /// Path indices start at the root, counting actions but not chance draws.
    /// Node weights condition on both players following the entire path,
    /// including bets made on the comparison street. A blocked board without
    /// a legal private deal is absent. A legal but unreached node has zero
    /// weight and its hand values are null.
    pub fn sweep(&self, runout: &[String], path: &[usize]) -> Result<Value, String> {
        self.read(runout, Some(path))
    }

    fn read(&self, runout: &[String], path: Option<&[usize]>) -> Result<Value, String> {
        let mut cfg = self.cfg.clone();
        cfg.export_runout = Some(runout.to_vec());
        cfg.validate()?;
        render(
            cfg,
            &self.deck,
            self.summary.clone(),
            runout,
            path,
            |_, _| {
                Ok((self.start.clone(), |child: &mut Node| {
                    self.file.index.restore_branch(&self.file.data, child)
                }))
            },
        )
    }
}

/// Restore the starting street and retain only the branches needed below
/// it. Sweeps defer loading those branches until they can be consumed singly.
fn select(
    deck: &Deck,
    start: &Start,
    node: &mut Node,
    projected: &[usize],
    mut load: Option<&mut impl FnMut(&mut Node) -> Result<(), String>>,
) -> Result<(), String> {
    node.cells = start
        .cells
        .get(&node.id)
        .ok_or("Missing initial decision")?
        .clone();
    for edge in &mut node.actions {
        match &mut edge.next {
            Next::Same(child) => select(deck, start, child, projected, load.as_deref_mut())?,
            Next::Deal(lanes) => {
                for lane in lanes {
                    // An old RRSI v1 turn index lacks best-response totals.
                    // Recompute those from the complete set of river branches.
                    if load.is_none()
                        || !start.responses.is_empty()
                        || deck.boards[0].cards.len() != 4
                    {
                        lane.retain(|(_, child)| projected[child.id] != usize::MAX);
                    }
                    if let Some(read) = &mut load {
                        for (_, child) in lane {
                            child.walk_mut(&mut |n| n.allocate(deck))?;
                            read(child)?;
                        }
                    }
                }
            }
            _ => {}
        }
    }
    Ok(())
}

fn render<F: FnMut(&mut Node) -> Result<(), String>>(
    mut cfg: Config,
    deck: &Deck,
    summary: Value,
    runout: &[String],
    path: Option<&[usize]>,
    open: impl FnOnce(&Node, &[usize]) -> Result<(Arc<Start>, F), String>,
) -> Result<Value, String> {
    if path.is_some() {
        // The sweep checks its actual exported rows, independent of the
        // size of a normal projection of all decisions on the preceding streets.
        cfg.root_only = true;
        cfg.export_runout = None;
    }
    let mut builder = Builder {
        cfg: &cfg,
        deck,
        budget: Default::default(),
        progress: &mut |_, _| true,
    };
    // Viewer and on-disk seek indexes both describe a completed policy.
    // Replay checks the current profile's tree, export and reporting budgets.
    let mut root = builder.topology(cfg.iterations, false)?;
    let mut budget = builder.budget;
    super::locks::apply(&cfg.locks, deck, &mut root)?;
    if summary["node_count"] != budget.nodes || summary["strategy_cells"] != budget.cells {
        return Err("Stored summary differs from tree geometry".into());
    }
    if let Some(path) = path {
        sweep::plan(&cfg, deck, &root, runout, path, &mut budget)?;
    }
    let (start, mut load) = open(&root, &budget.projected)?;
    select(
        deck,
        &start,
        &mut root,
        &budget.projected,
        path.is_none().then_some(&mut load),
    )?;
    let mut report = summary;
    report["exported_nodes"] = json!(budget.exported_nodes);
    report["export_runout"] = json!(runout);
    std::thread::scope(|scope| -> Result<(), String> {
        let pool = Workers::new(scope, deck, budget.depth, 1)?;
        let mut runner = Runner::new(deck, budget.depth, &pool);
        if let Some(path) = path {
            let nodes = sweep::run(deck, &mut root, path, &mut runner, &mut load)?;
            report["exported_nodes"] = json!(nodes.len());
            report["nodes"] = Value::Array(nodes);
            report["path"] = json!(path);
        } else {
            runner.output = vec![Value::Null; budget.exported_nodes];
            runner.projected = budget.projected;
        }
        runner.boundaries = Some(Boundaries {
            start,
            reading: true,
        });
        for (seat, key) in ["oop_ev", "ip_ev"].iter().enumerate() {
            let ev = deck.half + runner.run(&mut root, seat, Pass::Profile);
            if Some(ev) != report[*key].as_f64() {
                return Err("Initial EV changed during checkpoint projection".into());
            }
        }
        if path.is_none() {
            runner.finish_report(&mut report);
        }
        Ok(())
    })?;
    Ok(report)
}
