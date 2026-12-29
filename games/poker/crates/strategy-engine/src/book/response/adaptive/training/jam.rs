//! Conditional enumeration on the opening all-in. Hole cards and boards
//! remain sampled. The reach of the opener and of each earlier responder
//! is applied to the later players' regrets, never to the opener's payoff.
use super::*;

impl Trial<'_> {
    pub(super) fn jam_value(
        &mut self,
        h: &mut Hand,
        line: Line,
        updates: &mut Vec<Response>,
        root: f64,
    ) -> Result<Chips, String> {
        // After a covering shove at most one opponent has chips left
        // above the price. Nobody can act twice in this suffix. If two
        // deeper players can play a side pot, use the full ordinary tree.
        let stack = self
            .game
            .hand
            .decision(self.game.actor)
            .ok_or("未找到全压座位")?;
        let limit = stack.stack + stack.bet;
        let closed = h
            .with_public_preflop(|d| {
                d.seats
                    .iter()
                    .filter(|s| !s.folded && s.bet + s.stack > limit)
                    .take(2)
                    .count()
                    < 2
            })
            .unwrap_or(true);
        let saved = self.response_weight;
        let v = self.responses_after_jam(h, line, updates, root, if closed { 2 } else { 0 });
        self.response_weight = saved;
        v
    }

    fn responses_after_jam(
        &mut self,
        h: &mut Hand,
        line: Line,
        updates: &mut Vec<Response>,
        reach: f64,
        depth: u8,
    ) -> Result<Chips, String> {
        let Some(i) = h.actor() else {
            return h.mean_terminal_stacks(8, &mut self.boards.clone());
        };
        // Keep the work bounded on a nine-seat table. Any sampled
        // continuation represents its actual conditional probability.
        let d = h.decision(i).ok_or("缺少全压后的行动")?;
        let (moves, n, covered) = self.rules.responses(h, line, d);
        // Even the sole deeper seat can have a legal raise while a
        // shorter seat is waiting. Preserve the engine's entire menu.
        if depth == 0 || !d.board.is_empty() || moves[..n] != [Play::Fold, Play::Call] {
            self.response_weight = reach;
            let mask = if reach > 0. {
                (1 << self.game.seats) - 1
            } else {
                0
            };
            return self.walk(h, line, updates, mask, [0; MAX]);
        }
        let k = class(d.hole);
        let key = (line.path, k as u8);
        let (p, prior) = if let Some(c) = self.frozen.cells.get(&key) {
            (c.strategy(), c.prior)
        } else {
            let x = self
                .game
                .prior(self.rules, h, line, k, &moves[..n], covered);
            (x, x)
        };
        let mut result = [0.; MAX];
        let mut pay = [0.; 4];
        for (j, &play) in moves[..n].iter().enumerate() {
            let mut child = h.clone();
            play.apply(&mut child, i)?;
            let next = self.responses_after_jam(
                &mut child,
                line.push(j, play),
                updates,
                reach * p[j],
                depth - 1,
            )?;
            pay[j] = next[i];
            for (dst, value) in result.iter_mut().zip(next) {
                *dst += p[j] * value;
            }
        }
        // Each caller has precisely one decision on these paths, so no
        // previous contribution from its own strategy is to be removed.
        if reach > 0. {
            updates.push(Response {
                key,
                prior,
                parent_bits: 0,
                separate: false,
                p,
                pay,
                n,
                weight: self.weight * reach,
                mean: result[i],
            });
        }
        Ok(result)
    }
}

#[cfg(test)]
mod tests {
    use super::super::super::tests::{menu, three};
    use super::*;
    use arena_core::{Stakes, StudyAction};

    const HOLES: [[u8; 2]; 4] = [[50, 51], [41, 42], [12, 29], [32, 33]];
    const STAKES: Stakes = Stakes {
        sb: 2,
        bb: 5,
        ante: 1,
        rake_bps: 450,
        rake_cap: 8,
    };
    const WEIGHT: f64 = 1.75;
    const ROOT: f64 = 0.375;
    const BOARDS: u64 = 923;

    fn run(game: &Game<'_>, frozen: &Policy, root: f64) -> (Chips, Vec<Response>) {
        let mut h = game
            .hand
            .sample_public(&HOLES[..game.seats], &mut StdRng::seed_from_u64(12))
            .unwrap();
        h.act(game.actor, "all_in", 0).unwrap();
        let line = Rules::INTEGRATED.root(game.options.len() - 1, Play::Jam);
        let mut trial = Trial {
            charts: &mut Charts::new(),
            rules: Rules::INTEGRATED,
            game,
            frozen,
            coins: Coins::new(13),
            post: Rules::INTEGRATED.rollout(14),
            boards: StdRng::seed_from_u64(BOARDS),
            weight: WEIGHT,
            response_weight: 0.875,
        };
        let mut updates = vec![];
        let value = trial.jam_value(&mut h, line, &mut updates, root).unwrap();
        assert_eq!(trial.response_weight, 0.875);
        (value, updates)
    }

    #[test]
    fn covering_shove_weights_each_conditional_reply_once() {
        // BTN opened, SB covers both responders. Different caps, antes
        // and rake make the four leaves include refunds and a side pot.
        let h = Hand::from_study(
            vec![101, 203, 70],
            0,
            STAKES,
            1,
            HOLES[1],
            &[],
            &[StudyAction {
                seat: 0,
                action: "raise_to".into(),
                to: 15,
            }],
        )
        .unwrap();
        let game = Game::new(&h, 1, &menu()).unwrap();
        let mut policy = Policy::new(game.options.len());
        let line = Rules::INTEGRATED.root(game.options.len() - 1, Play::Jam);
        let bb = (line.path, class(HOLES[2]) as u8);
        let btn = [Play::Fold, Play::Call].map(|m| {
            (
                line.push(usize::from(m == Play::Call), m).path,
                class(HOLES[0]) as u8,
            )
        });
        let first = [0.25, 0.75, 0., 0.];
        let last = [[0.625, 0.375, 0., 0.], [0.125, 0.875, 0., 0.]];
        for (key, prior) in [(bb, first), (btn[0], last[0]), (btn[1], last[1])] {
            policy.cells.insert(
                key,
                Cell {
                    n: 2,
                    prior,
                    ..Default::default()
                },
            );
        }
        let replies = ["fold", "call"];
        let leaves = replies.map(|a| {
            replies.map(|b| {
                let mut child = h
                    .sample_public(&HOLES[..3], &mut StdRng::seed_from_u64(12))
                    .unwrap();
                child.act(1, "all_in", 0).unwrap();
                child.act(2, a, 0).unwrap();
                child.act(0, b, 0).unwrap();
                child
                    .mean_terminal_stacks(8, &mut StdRng::seed_from_u64(BOARDS))
                    .unwrap()
            })
        });
        let mix = |p: Mass, v: [Chips; 2]| -> Chips {
            std::array::from_fn(|i| p[0] * v[0][i] + p[1] * v[1][i])
        };
        let after_bb = [0, 1].map(|i| mix(last[i], leaves[i]));
        let expected = mix(first, after_bb);
        let (actual, updates) = run(&game, &policy, ROOT);
        assert_eq!(actual, expected);
        assert_eq!(updates.len(), 3);
        let check = |key, p, reach, pay: [f64; 2], mean| {
            let u = updates.iter().find(|u| u.key == key).unwrap();
            assert_eq!((u.n, u.parent_bits, u.separate), (2, 0, false));
            assert_eq!((u.p, u.prior), (p, p));
            assert_eq!(u.pay, [pay[0], pay[1], 0., 0.]);
            assert_eq!(u.mean, mean);
            assert_eq!(u.weight, WEIGHT * reach);
        };
        check(bb, first, ROOT, after_bb.map(|v| v[2]), expected[2]);
        for i in 0..2 {
            check(
                btn[i],
                last[i],
                ROOT * first[i],
                leaves[i].map(|v| v[0]),
                after_bb[i][0],
            );
        }
        let (off_policy, updates) = run(&game, &policy, 0.);
        assert_eq!(off_policy, expected);
        assert!(updates.is_empty());

        // The BB still needs the value of folding even if it always calls.
        policy.cells.get_mut(&bb).unwrap().prior = [0., 1., 0., 0.];
        let (always_call, updates) = run(&game, &policy, ROOT);
        assert_eq!(always_call, after_bb[1]);
        assert_eq!(updates.len(), 2);
        assert!(updates.iter().all(|u| u.key != btn[0]));
        assert_eq!(
            updates.iter().find(|u| u.key == bb).unwrap().pay[0],
            after_bb[0][2]
        );
    }

    #[test]
    fn deeper_stacks_keep_reraises_but_skip_unreached_updates() {
        // Two deep responders can play a side pot. Even a sole deeper
        // responder can shove while the two short blinds are still live.
        let four =
            Hand::from_study(vec![132, 183, 115, 108], 1, STAKES, 0, HOLES[0], &[], &[]).unwrap();
        for (h, actor) in [(three(HOLES[1]), 1), (four, 0)] {
            let game = Game::new(&h, actor, &menu()).unwrap();
            let frozen = Policy::new(game.options.len());
            let (actual, updates) = run(&game, &frozen, ROOT);
            let first = Rules::INTEGRATED.root(game.options.len() - 1, Play::Jam);
            assert!(updates.iter().any(|u| u.key.0 == first.path && u.n > 2));
            assert!(updates.iter().all(|u| u.weight == WEIGHT * ROOT));
            let (off_policy, updates) = run(&game, &frozen, 0.);
            assert_eq!(off_policy[actor], actual[actor]);
            assert!(updates.is_empty());
        }
    }
}
