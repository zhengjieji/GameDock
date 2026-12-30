use super::{
    cards::{name, Deck},
    tree::{Lane, Next, Node},
    Algorithm,
};
use serde_json::{json, Value};
mod quality;
use std::collections::BTreeMap;
use std::{
    sync::{
        mpsc::{channel, Receiver, Sender},
        Arc,
    },
    thread::{Builder, Scope},
};

#[derive(Clone, Copy)]
pub enum Pass {
    Train {
        weight: f64,
        positive: f64,
        negative: f64,
    },
    Best,
    Profile,
}
impl Pass {
    pub fn training(iteration: usize, algorithm: Algorithm) -> Self {
        let t = iteration as f64;
        match algorithm {
            Algorithm::CfrPlus => Self::Train {
                weight: t,
                positive: 1.0,
                negative: 0.0,
            },
            Algorithm::Dcfr => {
                // DCFR (alpha=1.5, beta=0, gamma=2). Scaling all past
                // strategy weights by (t/(t+1))^2 gives the same normalized
                // average as assigning each incoming sample weight t^2.
                let a = t * t.sqrt();
                Self::Train {
                    weight: t * t,
                    positive: a / (a + 1.0),
                    negative: 0.5,
                }
            }
        }
    }
}
#[derive(Clone)]
struct Scratch {
    // Reused by every node at this depth on this worker. Each recursion
    // level needs independent rows while the children are being evaluated.
    probability: Vec<f64>,
    q: Vec<f64>,
    reach: Vec<f64>,
    child: Vec<f64>,
    chance: Vec<f64>,
    response_chance: Vec<f64>,
    response: quality::Responses,
}

impl Scratch {
    fn stack(deck: &Deck, depth: usize) -> Vec<Self> {
        let width = deck.hands[0].len().max(deck.hands[1].len());
        vec![
            Self {
                probability: vec![0.0; width * 11],
                q: vec![0.0; width * 11],
                reach: vec![0.0; width],
                child: vec![0.0; width],
                chance: vec![0.0; width],
                response_chance: Vec::new(),
                response: quality::Responses::default(),
            };
            depth
        ]
    }
}

pub struct Runner<'a> {
    quality: BTreeMap<usize, quality::Report>,
    pub(super) boundaries: Option<super::view::Boundaries>,
    deck: &'a Deck,
    root: [Vec<f64>; 2],
    buffers: Vec<Scratch>,
    workers: &'a Workers,
    pub output: Vec<Value>,
    pub projected: Vec<usize>,
}

impl<'a> Runner<'a> {
    pub fn new(deck: &'a Deck, depth: usize, workers: &'a Workers) -> Self {
        let root =
            std::array::from_fn(|s| deck.hands[s].iter().map(|h| h.weight).collect::<Vec<_>>());
        Self {
            deck,
            root,
            quality: BTreeMap::new(),
            boundaries: None,
            buffers: Scratch::stack(deck, depth),
            output: vec![],
            projected: vec![],
            workers,
        }
    }
    pub fn run(&mut self, node: &mut Node, seat: usize, pass: Pass) -> f64 {
        let mut values = vec![0.0; self.root[seat].len()];
        let mut walk = Walk {
            quality: &mut self.quality,
            boundaries: self.boundaries.as_mut(),
            deck: self.deck,
            seat,
            pass,
            output: &mut self.output,
            projected: &self.projected,
            sweep: None,
            workers: Some(self.workers),
        };
        walk.visit(
            node,
            [&self.root[0], &self.root[1]],
            &mut self.buffers,
            &mut values,
            // Raked gap checks need both profile and response values even
            // when no nodes are being exported during training.
            self.deck.rake_bps != 0 && matches!(pass, Pass::Profile),
        );
        self.root_value(seat, &values)
    }
    fn root_value(&self, seat: usize, values: &[f64]) -> f64 {
        debug_assert_eq!(values.len(), self.root[seat].len());
        values
            .iter()
            .zip(&self.root[seat])
            .map(|(v, w)| v * w)
            .sum::<f64>()
            / self.deck.mass
    }

    /// A full archive read already visits every board to evaluate the
    /// policy. The side-by-side response vectors have the same reduction
    /// order as Pass::Best, so a second full traversal would be redundant.
    /// Only use this on a complete tree with its root selected for export.
    pub fn complete_profile(&mut self, node: &mut Node) -> ([f64; 2], f64) {
        let mut best = [0.; 2];
        let ev = std::array::from_fn(|seat| {
            let value = self.run(node, seat, Pass::Profile);
            best[seat] = self.root_value(seat, &self.buffers[0].response.values);
            self.deck.half + value
        });
        let gap = if self.deck.rake_bps == 0 {
            best[0] + best[1]
        } else {
            // The profiles no longer sum to the initial pot. Each player
            // can switch unilaterally while the opponent stays fixed.
            (self.deck.half + best[0] - ev[0]).max(0.) + (self.deck.half + best[1] - ev[1]).max(0.)
        };
        (ev, gap.max(0.))
    }
    pub fn gap(&mut self, node: &mut Node) -> f64 {
        if self.deck.rake_bps != 0 {
            return self.complete_profile(node).1;
        }
        // Zero-sum, centered EVs cancel when summing unilateral gains.
        (self.run(node, 0, Pass::Best) + self.run(node, 1, Pass::Best)).max(0.0)
    }

    /// Export just one target with the same two profile passes as a projection.
    /// Its children still contribute to both players' best continuations.
    pub(super) fn decision(&mut self, node: &mut Node, reach: [&[f64]; 2]) -> (Value, f64) {
        let mut output = [Value::Null];
        let mut quality = BTreeMap::new();
        for seat in 0..2 {
            let mut values = vec![0.; reach[seat].len()];
            let mut walk = Walk {
                quality: &mut quality,
                boundaries: None,
                deck: self.deck,
                seat,
                pass: Pass::Profile,
                output: &mut output,
                projected: &[],
                sweep: Some(node.id),
                workers: None,
            };
            walk.visit(node, reach, &mut self.buffers, &mut values, false);
        }
        let [mut row] = output;
        let report = quality.remove(&0).expect("turn or river sweep target");
        let total = report.mass;
        row["response"] = report.into_json(&row);
        let scales = report_scales(reach);
        // Scales can differ by card. Undo in log-space so a pair of very
        // small reaches can still carry weight after conditioning on the line.
        (row, total.log2() - scales[0].log2() - scales[1].log2())
    }
}

impl Node {
    // Decode a decision's policy only for the duration of a visit. Keep both
    // persistent accumulators in binary64, including when resuming on CUDA.
    pub(crate) fn write_policy(&self, average: bool, target: &mut [f64]) {
        let k = self.actions.len();
        debug_assert_eq!(self.cells.len(), target.len());
        if k == 2 {
            for (row, pair) in self.cells.chunks_exact(2).zip(target.chunks_exact_mut(2)) {
                let (a, b) = if average {
                    (row[0].sum, row[1].sum)
                } else {
                    (row[0].regret.max(0.0), row[1].regret.max(0.0))
                };
                let total = a + b;
                if total > 0.0 {
                    pair[0] = a / total;
                    pair[1] = b / total;
                } else {
                    pair.fill(0.5);
                }
            }
        } else {
            for (row, probs) in self.cells.chunks_exact(k).zip(target.chunks_exact_mut(k)) {
                let mut total = 0.0;
                for (cell, p) in row.iter().zip(probs.iter_mut()) {
                    *p = if average {
                        cell.sum
                    } else {
                        cell.regret.max(0.0)
                    };
                    total += *p;
                }
                if total > 0.0 {
                    for p in probs {
                        *p /= total
                    }
                } else {
                    probs.fill(1.0 / k as f64);
                }
            }
        }
        for (idx, locked) in &self.fixed {
            target[idx * k..(idx + 1) * k].copy_from_slice(locked);
        }
    }
}

// The caller handles one lane. Workers receive exclusive ownership of their
// own independent subtrees and stay alive for the entire solve.
struct Task {
    lane: Lane,
    reach: Arc<[Vec<f64>; 2]>,
    seat: usize,
    pass: Pass,
    inspect: bool,
}
struct Worker {
    tx: Sender<Task>,
    rx: Receiver<(Lane, Vec<f64>)>,
}
pub struct Workers(Vec<Worker>);
impl Workers {
    pub fn new<'scope, 'env>(
        scope: &'scope Scope<'scope, 'env>,
        deck: &'env Deck,
        depth: usize,
        threads: usize,
    ) -> Result<Self, String> {
        let mut workers = vec![];
        for _ in 1..threads {
            let (tx, tasks) = channel::<Task>();
            let (done, rx) = channel();
            Builder::new()
                .spawn_scoped(scope, move || {
                    let mut scratch = Scratch::stack(deck, depth);
                    while let Ok(Task {
                        mut lane,
                        reach,
                        seat,
                        pass,
                        inspect,
                    }) = tasks.recv()
                    {
                        let mut walk = Walk {
                            quality: &mut BTreeMap::new(),
                            boundaries: None,
                            deck,
                            seat,
                            pass,
                            workers: None,
                            output: &mut [],
                            projected: &[],
                            sweep: None,
                        };
                        let hands = reach[seat].len();
                        let stride = if inspect { 2 * hands } else { hands };
                        let mut draws = vec![0.0; stride * lane.len()];
                        for ((_, node), out) in lane.iter_mut().zip(draws.chunks_exact_mut(stride))
                        {
                            let (profile, response) = out.split_at_mut(hands);
                            walk.visit(
                                node,
                                [&reach[0], &reach[1]],
                                &mut scratch,
                                profile,
                                inspect,
                            );
                            if inspect {
                                response.copy_from_slice(&scratch[0].response.values);
                            }
                        }
                        if done.send((lane, draws)).is_err() {
                            break;
                        }
                    }
                })
                .map_err(|e| format!("Cannot start solver worker: {e}"))?;
            workers.push(Worker { tx, rx });
        }
        Ok(Self(workers))
    }
    fn dispatch<'a>(
        &self,
        lanes: impl Iterator<Item = &'a mut Lane>,
        reach: [&[f64]; 2],
        seat: usize,
        pass: Pass,
        inspect: bool,
    ) {
        let reach = Arc::new(reach.map(<[f64]>::to_vec));
        for (w, lane) in self.0.iter().zip(lanes) {
            w.tx.send(Task {
                lane: std::mem::take(lane),
                reach: reach.clone(),
                seat,
                pass,
                inspect,
            })
            .expect("live solver worker");
        }
    }
    fn collect(&self, first: usize, lanes: &mut [Lane], totals: &mut DrawTotals<'_>) {
        // Reduce per-card results in card order, exactly like serial traversal.
        for (w, lane) in self.0[first..].iter().zip(lanes) {
            let (returned, draws) = w.rx.recv().expect("live solver worker");
            *lane = returned;
            totals.reduce(&draws);
        }
    }
}

// At a chance edge, maximize independently on each public board, then
// integrate both vectors using the same legal private-deal denominator.
struct DrawTotals<'a> {
    profile: &'a mut [f64],
    response: &'a mut [f64],
    factor: f64,
}

impl DrawTotals<'_> {
    fn add(&mut self, draw: &[f64], best: &[f64]) {
        for (x, &v) in self.profile.iter_mut().zip(draw) {
            *x += self.factor * v;
        }
        for (x, &v) in self.response.iter_mut().zip(best) {
            *x += self.factor * v;
        }
    }

    fn reduce(&mut self, draws: &[f64]) {
        for draw in draws.chunks_exact(self.profile.len() + self.response.len()) {
            let (profile, best) = draw.split_at(self.profile.len());
            self.add(profile, best);
        }
    }
}

struct Walk<'a> {
    quality: &'a mut BTreeMap<usize, quality::Report>,
    boundaries: Option<&'a mut super::view::Boundaries>,
    deck: &'a Deck,
    seat: usize,
    pass: Pass,
    output: &'a mut [Value],
    projected: &'a [usize],
    sweep: Option<usize>,
    workers: Option<&'a Workers>,
}

// A rare line can have a perfectly well-defined conditional distribution even
// when the two players' independent reaches multiply to zero in f64. Use the
// same binary scales in both profile passes, including both best-response
// numerators. Never scale the game values or the per-hand path probabilities.
fn report_scales(reach: [&[f64]; 2]) -> [f64; 2] {
    if !reach
        .iter()
        .any(|r| r.iter().any(|&w| w > 0.0 && w < 1e-140))
    {
        return [1.; 2];
    }
    reach.map(|r| {
        // Bound each scaled maximum by 2^451, leaving room for summation
        // and the largest legal pot in the response numerator.
        let max = r.iter().copied().fold(0.0_f64, f64::max);
        if max > 0.0 {
            2.0_f64.powi((450 - max.log2().floor() as i32).min(1000))
        } else {
            1.0
        }
    })
}

impl Walk<'_> {
    fn visit(
        &mut self,
        node: &mut Node,
        reach: [&[f64]; 2],
        buffers: &mut [Scratch],
        out: &mut [f64],
        parent_response: bool,
    ) {
        let s = self.seat;
        let actor = node.actor;
        let (buf, below) = buffers
            .split_first_mut()
            .expect("one scratch buffer per tree depth");
        let k = node.actions.len();
        let n = reach[actor].len();
        let board = node.board;
        // Exporting a street requires the responses on *every* future card.
        // Legacy flop indexes contain only the profile reduction. Leave
        // their flop responses absent rather than condition on a chosen turn.
        let exported = matches!(self.pass, Pass::Profile) && self.output_id(node.id).is_some();
        let inspect = parent_response
            || (exported
                && (self.deck.boards[board].cards.len() != 3
                    || self
                        .boundaries
                        .as_ref()
                        .is_none_or(|b| b.has_full_response())));
        if inspect {
            buf.response
                .prepare(out.len(), if exported && actor == s { k } else { 0 });
        }
        let free_best = actor == s && matches!(self.pass, Pass::Best) && node.locked.is_empty();
        if !free_best {
            node.write_policy(
                !matches!(self.pass, Pass::Train { .. }),
                &mut buf.probability[..k * n],
            );
        }
        out.fill(0.0);
        for (idx, act) in node.actions.iter_mut().enumerate() {
            let mut branch = reach;
            // Counterfactual terminal values and best responses depend on
            // opponent reach only. Internal training and reporting nodes
            // still need our reach for average strategies and exports.
            if actor != s
                || (!matches!(self.pass, Pass::Best)
                    && matches!(act.next, Next::Same(_) | Next::Deal(_)))
            {
                let moving = &mut buf.reach[..n];
                for (i, w) in moving.iter_mut().enumerate() {
                    *w = reach[actor][i] * buf.probability[i * k + idx];
                }
                branch[actor] = moving;
            }
            let child = &mut buf.child[..out.len()];
            match &mut act.next {
                Next::Fold(winner, unit) => {
                    self.deck.compatible(board, s, branch[1 - s], child);
                    let multiplier = if s == *winner {
                        *unit - self.deck.fee(*unit)
                    } else {
                        -*unit
                    };
                    for v in child.iter_mut() {
                        *v *= multiplier;
                    }
                }
                Next::Show(unit) => {
                    // A net-pot win pays stake - fee, a split pays -fee/2,
                    // and a loss pays -stake, all relative to half the pot.
                    // One blocker-aware offset covers every legal runout.
                    let half_fee = self.deck.fee(*unit) / 2.;
                    if half_fee == 0. {
                        child.fill(0.);
                    } else {
                        self.deck.compatible(board, s, branch[1 - s], child);
                        for v in child.iter_mut() {
                            *v *= -half_fee;
                        }
                    }
                    self.deck
                        .showdown(board, s, branch[1 - s], *unit - half_fee, child);
                }
                Next::Same(next) => self.visit(next, branch, below, child, inspect),
                Next::Deal(turns) => {
                    let factor = 1.0 / (48 - self.deck.boards[board].cards.len()) as f64;
                    let draw = &mut buf.chance[..out.len()];
                    child.fill(0.0);
                    buf.response_chance
                        .resize(if inspect { out.len() } else { 0 }, 0.0);
                    buf.response_chance.fill(0.0);
                    let mut totals = DrawTotals {
                        profile: child,
                        response: &mut buf.response_chance,
                        factor,
                    };
                    let pool = self.workers.filter(|w| {
                        turns.len() > 1
                            && w.0.len() >= turns.len() - 1
                            && (!matches!(self.pass, Pass::Profile)
                                || !self.projected.is_empty()
                                || self.output.len() <= 1)
                    });
                    // A projected report exports at most one card per deal.
                    // Only the caller writes JSON. All workers still evaluate
                    // all cards for the EV before this deal.
                    let local = if pool.is_some() && matches!(self.pass, Pass::Profile) {
                        turns
                            .iter()
                            .position(|lane| {
                                lane.iter().any(|(_, n)| self.output_id(n.id).is_some())
                            })
                            .unwrap_or(0)
                    } else {
                        0
                    };
                    if let Some(workers) = pool {
                        let (before, rest) = turns.split_at_mut(local);
                        workers.dispatch(
                            before.iter_mut().chain(&mut rest[1..]),
                            branch,
                            s,
                            self.pass,
                            inspect,
                        );
                    }
                    // Delay the selected cards' reduction until the earlier
                    // lanes have returned. Changing sum order changes the EV.
                    let mut pending = Vec::new();
                    for (_, next) in turns.iter_mut().flatten() {
                        self.visit(next, branch, below, draw, inspect);
                        let response = if inspect {
                            below[0].response.values.as_slice()
                        } else {
                            &[]
                        };
                        if local == 0 {
                            totals.add(draw, response);
                        } else {
                            pending.extend_from_slice(draw);
                            pending.extend_from_slice(response);
                        }
                    }
                    if let Some(workers) = pool {
                        if local > 0 {
                            workers.collect(0, &mut turns[..local], &mut totals);
                            totals.reduce(&pending);
                        }
                        workers.collect(local, &mut turns[local + 1..], &mut totals);
                    }
                    if board == 0 && matches!(self.pass, Pass::Profile) {
                        if let Some(boundaries) = self.boundaries.as_mut() {
                            boundaries.chance(node.id, idx, s, child, &mut buf.response_chance);
                        }
                    }
                }
            }
            if inspect {
                let continuation: &[f64] = match act.next {
                    Next::Same(_) => &below[0].response.values,
                    Next::Fold(..) | Next::Show(_) => child,
                    Next::Deal(_) => &buf.response_chance,
                };
                buf.response.include(
                    continuation,
                    actor == s,
                    idx,
                    k,
                    &node.locked,
                    &buf.probability,
                );
            }
            for (i, (v, &q)) in out.iter_mut().zip(child.iter()).enumerate() {
                if actor != s {
                    // Opponent reach in each child already includes its policy.
                    *v += q;
                } else if matches!(self.pass, Pass::Best) && node.locked.get(i) != Some(&true) {
                    *v = if idx == 0 { q } else { (*v).max(q) };
                } else {
                    buf.q[i * k + idx] = q;
                    *v += buf.probability[i * k + idx] * q;
                }
            }
        }
        let scales = if exported {
            report_scales(reach)
        } else {
            [1.; 2]
        };
        if inspect {
            if let Some(id) = self.output_id(node.id) {
                self.quality.entry(id).or_default().record_gain(
                    s,
                    reach[s],
                    &buf.response.values,
                    out,
                    scales,
                );
            }
        }
        if actor != s {
            return;
        }
        match self.pass {
            Pass::Train {
                weight,
                positive,
                negative,
            } => {
                // Only the strategy average uses our own reach. Fixed chance
                // factors cancel when normalizing the regrets of each hand.
                for (i, row) in node.cells.chunks_exact_mut(k).enumerate() {
                    if node.locked.get(i) == Some(&true) {
                        continue;
                    }
                    for (j, c) in row.iter_mut().enumerate() {
                        let q = buf.q[i * k + j];
                        c.sum += weight * reach[s][i] * buf.probability[i * k + j];
                        // Subtracting mathematically equal utilities can leave a
                        // tiny positive regret. Normalizing it would select a pure
                        // policy at an indifferent hand. Use a relative tolerance
                        // so very low reach hands still get a meaningful update.
                        let mut next = c.regret + q - out[i];
                        if next.abs() <= 1e-12 * q.abs().max(out[i].abs()) {
                            next = 0.0;
                        }
                        c.regret = next * if next > 0.0 { positive } else { negative };
                    }
                }
            }
            Pass::Profile if exported => {
                self.deck
                    .compatible(board, s, reach[1 - s], &mut buf.child[..out.len()]);
                self.export(node, reach[s], buf, out, scales);
            }
            _ => {}
        }
    }

    fn output_id(&self, original: usize) -> Option<usize> {
        if let Some(target) = self.sweep {
            return (original == target).then_some(0);
        }
        let id = self.projected.get(original).copied().unwrap_or(original);
        (id < self.output.len()).then_some(id)
    }

    fn profile_rows(
        &self,
        node: &Node,
        own: &[f64],
        buf: &Scratch,
        values: &[f64],
        scales: [f64; 2],
    ) -> (Vec<Value>, f64) {
        let mass = &buf.child;
        let s = node.actor;
        let board = &self.deck.boards[node.board];
        let joint = |i: usize| (own[i] * scales[s]) * (mass[i] * scales[1 - s]);
        let total = (0..own.len()).map(joint).sum::<f64>();
        let k = node.actions.len();
        let mut combos = Vec::with_capacity(board.order[s].len());
        for (i, hand) in self.deck.hands[s].iter().enumerate() {
            if hand.ids.iter().any(|c| board.cards.contains(c)) {
                continue;
            }
            let raw = joint(i);
            let reach = if total > 0.0 { raw / total } else { 0.0 };
            let ev = |v: f64| (raw > 0.0).then(|| self.deck.half + v / mass[i]);
            let row = i * k..(i + 1) * k;
            combos.push(json!({"combo":hand.label,"ev":ev(values[i]),"reach":reach,
                "locked":node.locked.get(i)==Some(&true),
                "strategy":&buf.probability[row.clone()],
                "action_ev":buf.q[row].iter().copied().map(ev).collect::<Vec<_>>()}));
        }
        (combos, total)
    }

    fn export(
        &mut self,
        node: &Node,
        own: &[f64],
        buf: &Scratch,
        values: &[f64],
        scales: [f64; 2],
    ) {
        let s = node.actor;
        let board = &self.deck.boards[node.board];
        let k = node.actions.len();
        let (combos, total) = self.profile_rows(node, own, buf, values, scales);
        let id = self.output_id(node.id).expect("exported node");
        if let Some(audit) = self.quality.get_mut(&id) {
            audit.record_rows(self.deck, node, own, buf, total, &combos);
        }
        let mut actions = Vec::with_capacity(k);
        for edge in &node.actions {
            if self.sweep.is_some() {
                actions.push(json!({"label":edge.label, "to":edge.to}));
                continue;
            }
            let mut child = None;
            let mut runouts = Vec::new();
            if self.output.len() > 1 {
                match &edge.next {
                    Next::Same(next) => child = self.output_id(next.id),
                    Next::Deal(cards) => {
                        for (c, n) in cards.iter().flatten() {
                            if let Some(id) = self.output_id(n.id) {
                                runouts.push(json!({"card":name(*c),"child":id}));
                            }
                        }
                    }
                    _ => {}
                }
            }
            let needs_card = !self.projected.is_empty()
                && runouts.is_empty()
                && matches!(&edge.next, Next::Deal(_));
            let mut action =
                json!({"label":edge.label,"to":edge.to,"child":child,"runouts":runouts});
            if needs_card {
                action["needs_card"] = json!(true);
            }
            actions.push(action);
        }
        self.output[id] = json!({"id":id,"actor":if s==0 {"oop"} else {"ip"},
            "pot":node.pot,"board":board.cards.iter().copied().map(name).collect::<Vec<_>>(),
            "actions":actions,"combos":combos});
        if !self.projected.is_empty() || self.sweep.is_some() {
            self.output[id]["source_id"] = json!(node.id);
        }
    }
}
