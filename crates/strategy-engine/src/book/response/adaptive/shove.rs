//! Exact conditional expectation for a two-seat shove within the whole
//! action menu. No cards from folded seats may be dropped. The independent
//! holdout still plays actual deals through the normal settlement engine.
use super::{Game, Line, Mass, Play, Root, CLASSES};
use std::collections::HashMap;
type Row = [f64; CLASSES];

pub(super) struct Shove {
    pub slot: usize,
    pub end: Row,
    fold: f64,
    // Changes to the shover's ending stack per class, conditional on
    // being dealt that class, and to the caller's counterfactual EV.
    change: Vec<Row>,
    respond: Vec<Row>,
    regrets: [[f64; 2]; CLASSES],
    called: Row,
    mass: f64,
}

impl Shove {
    pub fn build(game: &Game<'_>) -> Result<Option<Box<Self>>, String> {
        if game.seats != 2 || game.options.last() != Some(&Play::Jam) {
            return Ok(None);
        }
        let hero = game.actor;
        let other = 1 - hero;
        let view = game.hand.policy_view(usize::MAX);
        let button = view["button"].as_u64().ok_or("缺少按钮位置")? as usize;
        let pots = super::super::game::Game::new(&view, hero, false)?;
        if pots.responses.len() != 1 {
            return Ok(None);
        }
        let m = crate::hu_jam::matrix()?;
        let first = game.ranges.prior(hero);
        let second = game.ranges.prior(other);
        let before = game.hand.chips_at(hero).ok_or("缺少决策筹码")? as f64;
        let gain = pots.jam[0].heads_up(hero, 1.);
        let mut change = vec![[0.; CLASSES]; CLASSES];
        let mut respond = vec![[0.; CLASSES]; CLASSES];
        for (i, row) in change.iter_mut().enumerate() {
            let total = m.prob[i]
                .iter()
                .zip(second)
                .map(|(p, s)| p * s)
                .sum::<f64>();
            for (j, v) in row.iter_mut().enumerate() {
                let p = m.prob[i][j] * second[j];
                let eq = m.equity[i][j];
                let tie = m.tie[i][j];
                *v = p / total * (pots.jam[1].heads_up_split(hero, eq, tie, button) - gain);
                respond[i][j] =
                    p * first[i] * pots.jam[1].heads_up_split(other, 1. - eq, tie, button);
            }
        }
        Ok(Some(Box::new(Self {
            slot: game.options.len() - 1,
            fold: before + gain,
            end: [0.; CLASSES],
            change,
            respond,
            regrets: [[0.; 2]; CLASSES],
            called: [0.; CLASSES],
            mass: 0.,
        })))
    }
    /// Simultaneous regret matching+ on the caller. Both players see the
    /// frozen pre-batch strategy. A shove's probability comes from the full
    /// root strategy, including all the non-shove actions under study.
    pub fn step(&mut self, root: &[Root], weight: f64) {
        let mut gain = [0.; CLASSES];
        let call: Row = std::array::from_fn(|j| {
            let [no, yes] = self.regrets[j];
            if yes + no == 0. {
                0.5
            } else {
                yes / (yes + no)
            }
        });
        for (i, r) in root.iter().enumerate() {
            let p = r.strategy()[self.slot];
            self.end[i] = self.fold
                + self.change[i]
                    .iter()
                    .zip(call.iter())
                    .map(|(x, q)| x * q)
                    .sum::<f64>();
            for (v, x) in gain.iter_mut().zip(&self.respond[i]) {
                *v += x * p;
            }
        }
        self.mass += weight;
        for (j, [no, yes]) in self.regrets.iter_mut().enumerate() {
            self.called[j] += weight * call[j];
            *no = (*no - call[j] * gain[j]).max(0.);
            *yes = (*yes + (1. - call[j]) * gain[j]).max(0.);
        }
    }
    pub fn finish(&self, cells: &mut HashMap<(u128, u8), Mass>) {
        for (j, p) in self.called.iter().enumerate() {
            let call = p / self.mass;
            cells.insert(
                (Line::root(self.slot).path, j as u8),
                [1. - call, call, 0., 0.],
            );
        }
    }
}
