//! Replay each distinct public route once, with synthetic cards. The
//! hypothesis tables are shared by all sampled deals and by the paired
//! alternatives, but only within this question. The public chart is kept
//! fixed across training and evaluation, including off-policy deviations.
use super::super::deal::prior_weights;
use super::*;
use arena_bots::{
    book::{Book, PreflopLikelihood},
    HoleProposal, PreflopField,
};
use arena_core::Observation;
use std::sync::Arc;

type Log = [f64; CLASSES];
#[cfg(test)]
mod tests;
#[cfg(test)]
use std::sync::atomic::{AtomicUsize, Ordering::Relaxed};
// Each cached node owns 169 log weights and one alias table (~4 KiB).
// Shared only within a single question and released after the evaluation.
const NODE_LIMIT: usize = 8192;
// Many distinct public paths induce identical likelihoods for a seat.
// Keep cheap prefix references separate from the expensive distributions.
const PATH_LIMIT: usize = 65_536;
const FIELD_LIMIT: usize = 32_768;
struct Evidence {
    id: Option<usize>,
    log: Log,
    proposal: Arc<HoleProposal>,
}
impl Evidence {
    fn new(log: Log, id: Option<usize>) -> Result<Self, String> {
        let proposal = Arc::new(HoleProposal::new(&prior_weights(log))?);
        Ok(Self { log, proposal, id })
    }
}
pub(super) struct PublicPaths {
    initial: Vec<Arc<Evidence>>,
    #[cfg(test)]
    costs: [AtomicUsize; 4],
    distributions: RwLock<HashMap<(usize, PreflopLikelihood), Arc<Evidence>>>,
    steps: RwLock<HashMap<u128, Arc<Evidence>>>,
    fields: RwLock<HashMap<u128, Arc<PreflopField>>>,
}
fn update(mut log: Log, o: &Observation, book: &Book<'_>) -> Log {
    for (w, p) in log.iter_mut().zip(book.preflop_likelihoods(o)) {
        *w += p.ln();
    }
    log
}
impl PublicPaths {
    pub(super) fn new(seats: usize, line: &[Observation], book: &Book<'_>) -> Result<Self, String> {
        let mut logs = vec![[0.; CLASSES]; seats];
        for o in line {
            logs[o.seat] = update(logs[o.seat], o, book);
        }
        let initial = logs
            .into_iter()
            .enumerate()
            .map(|(i, row)| Evidence::new(row, Some(i)).map(Arc::new))
            .collect::<Result<_, _>>()?;
        Ok(Self {
            initial,
            #[cfg(test)]
            costs: Default::default(),
            distributions: RwLock::default(),
            steps: RwLock::default(),
            fields: RwLock::default(),
        })
    }
    fn observe(
        &self,
        h: &Hand,
        play: Play,
        raises_before: usize,
        key: u128,
        previous: &Evidence,
        book: &Book<'_>,
    ) -> Result<Arc<Evidence>, String> {
        if let Some(hit) = self.steps.read().map_err(|_| "翻前历史不可用")?.get(&key) {
            return Ok(hit.clone());
        }
        #[cfg(test)]
        self.costs[0].fetch_add(1, Relaxed);
        let o = h
            .with_public_preflop(|p| {
                let current = p.seats[p.seat];
                let (action, to) = match play {
                    Play::Jam => ("raise_to", current.bet + current.stack),
                    Play::Raise(to) => ("raise_to", to),
                    Play::Call => ("call", current.bet + p.call),
                    Play::Check => ("check", current.bet),
                    Play::Fold => unreachable!(),
                };
                Observation {
                    stakes: p.stakes,
                    button: p.button,
                    seat: p.seat,
                    board_len: 0,
                    seats: p.seats.to_vec(),
                    pot: p.pot,
                    call: p.call,
                    full_raise: p.full_raise,
                    can_jam: p.can_jam,
                    raises_before,
                    action,
                    to,
                }
            })
            .ok_or("需要翻前历史")?;
        let observation = PreflopLikelihood::new(&o);
        let evidence = self.distribution(previous, observation, book)?;
        if evidence.id.is_none() {
            return Ok(evidence);
        }
        let mut map = self.steps.write().map_err(|_| "翻前历史不可用")?;
        // An uncached node is computed in exactly the same way.
        if map.len() < PATH_LIMIT {
            return Ok(map.entry(key).or_insert(evidence).clone());
        }
        Ok(evidence)
    }

    // An evidence id lives for the entire question. Never reuse an id for
    // an uncached parent, even when a later observation is identical.
    fn distribution(
        &self,
        previous: &Evidence,
        observation: PreflopLikelihood,
        book: &Book<'_>,
    ) -> Result<Arc<Evidence>, String> {
        let compute = |obs: &PreflopLikelihood| {
            let mut log = previous.log;
            for (w, p) in log.iter_mut().zip(obs.evaluate(book)) {
                *w += p.ln();
            }
            Evidence::new(log, None)
        };
        let Some(id) = previous.id else {
            return compute(&observation).map(Arc::new);
        };
        let key = (id, observation);
        if let Some(hit) = self
            .distributions
            .read()
            .map_err(|_| "翻前分布不可用")?
            .get(&key)
        {
            return Ok(hit.clone());
        }
        let mut value = compute(&key.1)?;
        let mut table = self.distributions.write().map_err(|_| "翻前分布不可用")?;
        if table.len() < NODE_LIMIT {
            value.id = Some(self.initial.len() + table.len());
            return Ok(table.entry(key).or_insert_with(|| Arc::new(value)).clone());
        }
        Ok(Arc::new(value))
    }
}

// Root uses six bits. A continuation index uses the same prefix code
// as Line::push. Reading the public path avoids storing a betting log on
// every branch visited by every external-sampling trial.
struct Route {
    path: u128,
    remaining: u32,
}
impl Route {
    fn take(&mut self) -> usize {
        assert!(self.remaining > 0);
        self.remaining -= 1;
        ((self.path >> self.remaining) & 1) as usize
    }
    fn choice(&mut self) -> usize {
        if self.take() == 0 {
            1
        } else if self.take() == 0 {
            0
        } else {
            2 + self.take()
        }
    }
}

impl Game<'_> {
    pub(super) fn field(&self, path: u128, rules: Rules) -> Result<Arc<PreflopField>, String> {
        // All informed policies share a single action menu. Do not allow
        // an older, differently coded menu to alias one of these paths.
        if !rules.merge_cover || !rules.aligned {
            return Err("Inconsistent informed preflop menu".into());
        }
        if let Some(hit) = self
            .history
            .fields
            .read()
            .map_err(|_| "翻后范围不可用")?
            .get(&path)
        {
            return Ok(hit.clone());
        }
        #[cfg(test)]
        let start = Instant::now();
        let mut route = Route {
            path,
            remaining: 128 - path.leading_zeros() - 6,
        };
        let root = (path >> route.remaining) as usize - 32;
        let first = self.options[root];
        let mut line = rules.root(root, first);
        let synthetic: [[u8; 2]; MAX] = std::array::from_fn(|i| [2 * i as u8, 2 * i as u8 + 1]);
        let mut h = self
            .hand
            .sample_public(&synthetic[..self.seats], &mut StdRng::seed_from_u64(0))?;
        let mut evidence = self.history.initial.clone();
        evidence[self.actor] = self.history.observe(
            &h,
            first,
            self.prefix_raises,
            line.path,
            &evidence[self.actor],
            self.book,
        )?;
        first.apply(&mut h, self.actor)?;
        while route.remaining > 0 {
            let seat = h.actor().ok_or("翻前行动已结束")?;
            let d = h.decision(seat).ok_or("缺少翻前行动")?;
            if !d.board.is_empty() {
                return Err("翻前路径过长".into());
            }
            let (moves, n, _) = rules.responses(&h, line, d);
            let j = route.choice();
            if j >= n {
                return Err("翻前行动不合法".into());
            }
            let play = moves[j];
            let next = line.push(j, play);
            if play != Play::Fold {
                evidence[seat] = self.history.observe(
                    &h,
                    play,
                    self.raises(line),
                    next.path,
                    &evidence[seat],
                    self.book,
                )?;
            }
            play.apply(&mut h, seat)?;
            line = next;
        }
        let actor = h.actor().ok_or("翻后决策不存在")?;
        if h.decision(actor).unwrap().board.len() != 3 || line.path != path {
            return Err("翻前公开路径不一致".into());
        }
        let field = Arc::new(PreflopField::from_shared(
            evidence.iter().map(|v| v.proposal.clone()).collect(),
        )?);
        #[cfg(test)]
        {
            self.history.costs[1].fetch_add(1, Relaxed);
            self.history.costs[2].fetch_add(start.elapsed().as_nanos() as usize, Relaxed);
        }
        let mut map = self.history.fields.write().map_err(|_| "翻后范围不可用")?;
        if map.len() < FIELD_LIMIT
            && evidence.iter().all(|e| e.id.is_some())
            && self
                .history
                .steps
                .read()
                .map_err(|_| "翻前历史不可用")?
                .len()
                < PATH_LIMIT
        {
            return Ok(map.entry(path).or_insert(field).clone());
        }
        Ok(field)
    }

    pub(super) fn rollout(
        &self,
        post: &mut PostflopRollout,
        h: &mut Hand,
        line: Line,
        rules: Rules,
    ) -> Result<(), String> {
        if rules.informed == 0 {
            return post.finish(h);
        }
        #[cfg(test)]
        self.history.costs[3].fetch_add(1, Relaxed);
        let field = self.field(line.path, rules)?;
        post.finish_with_ranges(h, &field, rules.informed)
    }
}
