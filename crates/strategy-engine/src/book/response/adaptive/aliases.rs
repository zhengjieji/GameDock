//! A wager covering every remaining stack leaves each opponent only a
//! fold or an all-in call. Excess chips are returned before settlement.
//! Train this continuation once, retaining the user's exact menu on output.
use super::{Hand, Play, LIMIT};
use serde_json::{json, Value};

pub(super) struct Aliases {
    /// Distinct menu in presentation order. Game sorts it before fitting.
    pub(super) choices: Vec<Value>,
    original: Vec<Play>,
    /// Original index of the representative of each original entry.
    pub(super) representatives: Vec<usize>,
    /// Index in the distinct report for each original entry.
    pub(super) slots: Vec<usize>,
}

impl Aliases {
    pub(super) fn new(hand: &Hand, actor: usize, choices: &[Value]) -> Result<Self, String> {
        if !(2..=LIMIT).contains(&choices.len()) {
            return Err("翻前自我对弈需要 2–32 个不重复的翻前行动".into());
        }
        let cover = hand.cover_to().unwrap_or(0);
        let (seat, call, full_raise, can_jam) = hand
            .with_public_preflop(|p| (p.seat, p.call, p.full_raise, p.can_jam))
            .ok_or("缺少翻前行动者")?;
        if actor != seat {
            return Err("翻前行动者不一致".into());
        }
        // Validate *before* collapsing anything. In particular a raise to
        // the actor's last chip may never silently become a legal jam.
        let mut original = Vec::with_capacity(choices.len());
        for choice in choices {
            let play = Play::parse(choice)?;
            let legal = match play {
                Play::Fold | Play::Call => call > 0,
                Play::Check => call == 0,
                Play::Jam => can_jam,
                Play::Raise(to) => full_raise.is_some_and(|(lo, cap)| (lo..cap).contains(&to)),
            };
            if !legal {
                return Err("翻前范围包含非法或未规范化的候选行动".into());
            }
            if original.contains(&play) {
                return Err("重复候选行动".into());
            }
            original.push(play);
        }

        let mut representatives: Vec<_> = (0..original.len()).collect();
        // By construction every legal Raise is smaller than the actor's
        // jam. If none reaches cover, even a short jam is left untouched.
        let covers = |p: Play| matches!(p, Play::Raise(to) if to >= cover);
        if original.iter().copied().any(covers) {
            let representative = original
                .iter()
                .position(|&p| p == Play::Jam)
                .or_else(|| {
                    original
                        .iter()
                        .enumerate()
                        .filter_map(|(i, &p)| match p {
                            Play::Raise(to) if to >= cover => Some((to, i)),
                            _ => None,
                        })
                        .max()
                        .map(|(_, i)| i)
                })
                .ok_or("找不到覆盖全部对手的加注")?;
            for (i, &play) in original.iter().enumerate() {
                if covers(play) {
                    representatives[i] = representative;
                }
            }
        }
        let mut distinct = Vec::new();
        let mut indices = vec![0; choices.len()];
        for (i, &rep) in representatives.iter().enumerate() {
            if i == rep {
                indices[i] = distinct.len();
                distinct.push(choices[i].clone());
            }
        }
        if distinct.len() < 2 {
            return Err("合并覆盖全部对手的等价加注后，至少需要两种不同的行动".into());
        }
        let slots = representatives.iter().map(|&i| indices[i]).collect();
        Ok(Self {
            choices: distinct,
            original,
            representatives,
            slots,
        })
    }

    // Values are copied for every visible amount. Only the representative
    // owns strategy mass, so means and all normalization identities survive.
    fn axis(&self, values: &mut Value, mass: bool) -> Result<(), String> {
        let src = values
            .as_array()
            .filter(|v| v.len() == self.choices.len())
            .ok_or("候选行动与估值维度不一致")?;
        *values = Value::Array(
            self.slots
                .iter()
                .enumerate()
                .map(|(i, &slot)| {
                    if mass && self.representatives[i] != i {
                        json!(0.)
                    } else {
                        src[slot].clone()
                    }
                })
                .collect(),
        );
        Ok(())
    }

    pub(super) fn expand(&self, mut report: Value) -> Result<Value, String> {
        let matrix = match report["method"].as_str() {
            Some("preflop_mccfr") => false,
            Some("preflop_range") => true,
            _ => return Err("未知的翻前估值结果".into()),
        };
        report["representative_indices"] = json!(self.representatives);
        if self.choices.len() == self.original.len() {
            return Ok(report);
        }
        if matrix {
            self.axis(&mut report["frequencies"], true)?;
            self.axis(&mut report["ev"], false)?;
        } else {
            if let Some(halves) = report.get_mut("halves") {
                for half in halves.as_array_mut().ok_or("缺少精算复核")? {
                    self.axis(&mut half["ev"], false)?;
                    self.axis(&mut half["se"], false)?;
                    self.axis(&mut half["difference_se"], false)?;
                    for row in half["difference_se"].as_array_mut().unwrap() {
                        self.axis(row, false)?;
                    }
                }
                // An equivalent amount shares the representative's payoff
                // (and error). Only its strategy mass is zero.
                self.axis(&mut report["vs_mix_se"], false)?;
            }
            self.axis(&mut report["actions"], false)?;
            for (i, row) in report["actions"]
                .as_array_mut()
                .unwrap()
                .iter_mut()
                .enumerate()
            {
                if self.representatives[i] != i {
                    let Play::Raise(to) = self.original[i] else {
                        return Err("非加注行动不能作为等价金额".into());
                    };
                    row["action"] = json!("raise_to");
                    row["to"] = json!(to);
                    row["frequency"] = json!(0.);
                }
                self.axis(&mut row["difference_se"], false)?;
                self.axis(&mut row["difference_loo"], false)?;
                self.axis(&mut row["switch_to"], false)?;
            }
        }
        for row in report["table"].as_array_mut().ok_or("缺少翻前范围")? {
            // Unvisited classes have no strategy, not even an all-zero row.
            if row["frequencies"].as_array().is_some_and(Vec::is_empty)
                && !matrix
                && row["visits"] == 0
            {
                continue;
            }
            self.axis(&mut row["frequencies"], true)?;
            if !row["before_adjustment"].is_null() {
                self.axis(&mut row["before_adjustment"], true)?;
            }
            if matrix {
                self.axis(&mut row["ev"], false)?;
                self.axis(&mut row["se"], false)?;
                self.axis(&mut row["difference_se"], false)?;
                for axis in row["difference_se"].as_array_mut().unwrap() {
                    self.axis(axis, false)?;
                }
            }
        }
        Ok(report)
    }
}

#[cfg(test)]
mod tests {
    use super::super::adaptive_preflop_with_range;
    use super::*;
    use arena_core::Stakes;
    use rand::{rngs::StdRng, SeedableRng};

    fn table(stacks: [u64; 3], ante: u64) -> Hand {
        Hand::with_stakes_rng(
            stacks.to_vec(),
            0,
            Stakes {
                sb: 5,
                bb: 10,
                ante,
                rake_bps: 500,
                rake_cap: 4,
            },
            &mut StdRng::seed_from_u64(17),
        )
        .unwrap()
    }

    #[test]
    fn later_raise_that_covers_the_last_active_stack_is_a_single_action() {
        use super::super::{Game, Rules};
        for (cap, covered) in [(31, true), (32, true), (33, false)] {
            let mut h = table([cap, 220, 30], 0);
            Play::Call.apply(&mut h, 0).unwrap();
            let d = h.decision(1).unwrap();
            let line = Rules::CURRENT.root(1, Play::Call);
            let (moves, n, merge) = Rules::CURRENT.responses(&h, line, d);
            // SB calls five into a pot of twenty-five, and raises to
            // ten plus three quarters of thirty, rounded down.
            assert_eq!(h.cover_to(), Some(cap.max(30)));
            assert_eq!(merge, covered);
            assert_eq!(n, if covered { 3 } else { 4 });
            let p = Game::project([0.1, 0.2, 0.3, 0.4], &moves[..n], merge);
            assert!((p[1] - 0.2).abs() < 1e-12);
            assert!((p[n - 1] - if covered { 0.7 } else { 0.4 }).abs() < 1e-12);
            let (old, legacy, mapped) = Rules::V24.responses(&h, line, d);
            assert_eq!((old[2], legacy, mapped), (Play::Raise(32), 4, false));
        }
    }

    fn action(name: &str) -> Value {
        json!({"action":name, "to":0})
    }

    fn raise(to: u64) -> Value {
        json!({"action":"raise_to", "to":to})
    }

    #[test]
    fn only_full_coverage_merges_and_folded_stacks_do_not_count() {
        let h = table([1000, 50, 80], 0);
        let menu = [raise(80), raise(79), action("call"), raise(50), raise(205)];
        let a = Aliases::new(&h, 0, &menu).unwrap();
        assert_eq!(a.representatives, [4, 1, 2, 3, 4]);
        assert_eq!(a.choices, menu[1..]);
        let mut reversed = menu;
        reversed.reverse();
        let a = Aliases::new(&h, 0, &reversed).unwrap();
        assert_eq!(a.representatives, [0, 1, 2, 3, 0]);
        assert_eq!(a.choices[0], raise(205));

        let mut next = table([1000, 300, 50], 1);
        next.act(0, "fold", 0).unwrap();
        // BB has 39 chips behind and 10 already in, excluding its ante.
        let menu = [raise(48), raise(49), action("all_in"), action("fold")];
        let a = Aliases::new(&next, 1, &menu).unwrap();
        assert_eq!(a.representatives, [0, 2, 2, 3]);
        assert_eq!(a.slots, [0, 1, 1, 2]);
    }

    #[test]
    fn malformed_originals_cannot_disappear_during_compaction() {
        let h = table([1000, 50, 50], 0);
        let menu = vec![action("call"), raise(50), action("all_in")];
        for invalid in [
            raise(0),
            raise(19),
            raise(50),
            raise(1000),
            raise(1001),
            action("all_in"),
            action("check"),
            json!({"action":"call","to":10}),
        ] {
            let mut m = menu.clone();
            m.push(invalid);
            assert!(Aliases::new(&h, 0, &m).is_err());
        }
        assert!(Aliases::new(&h, 2, &menu).is_err());
        assert!(Aliases::new(&h, 0, &menu[..1]).is_err());
        assert!(Aliases::new(&h, 0, &menu[1..]).is_err());
        let mut many = vec![action("fold"), action("all_in")];
        many.extend((50..80).map(raise));
        assert_eq!(Aliases::new(&h, 0, &many).unwrap().choices.len(), 2);
        many.push(raise(80));
        assert!(Aliases::new(&h, 0, &many).is_err());
    }

    #[test]
    fn unchanged_menu_and_short_all_in_distinguish_a_raise_from_a_call() {
        let ordinary = table([1000, 1000, 1000], 0);
        let menu = [action("fold"), raise(50), action("call"), action("all_in")];
        let a = Aliases::new(&ordinary, 0, &menu).unwrap();
        assert_eq!(a.choices, menu);
        assert_eq!(a.representatives, [0, 1, 2, 3]);
        let short = table([15, 100, 100], 0);
        let menu = [action("fold"), action("call"), action("all_in")];
        let a = Aliases::new(&short, 0, &menu).unwrap();
        assert_eq!(a.choices, menu);
        let shorthanded = table([8, 100, 100], 0);
        assert!(Aliases::new(&shorthanded, 0, &menu).is_err());
        let a = Aliases::new(&shorthanded, 0, &menu[..2]).unwrap();
        assert_eq!(a.choices, menu[..2]);
    }

    #[test]
    fn covered_prices_settle_the_same_with_partial_calls_rake_and_refunds() {
        let h = table([1000, 50, 80], 0);
        for first in ["call", "fold"] {
            for second in ["call", "fold"] {
                let run = |play: Play| {
                    let mut copy = h.clone();
                    play.apply(&mut copy, 0).unwrap();
                    for (seat, action) in [(1, first), (2, second)] {
                        let d = copy.decision(seat).unwrap();
                        assert_eq!(d.call, d.stack);
                        assert!(d.full_raise.is_none());
                        copy.act(seat, action, 0).unwrap();
                    }
                    assert!(copy.actor().is_none());
                    copy.stacks()
                };
                assert_eq!(run(Play::Raise(80)), run(Play::Jam));
                assert_eq!(run(Play::Raise(341)), run(Play::Jam));
            }
        }
    }

    #[test]
    fn one_fit_and_both_holdout_reports_match_the_distinct_game() {
        let h = table([1000, 50, 50], 0);
        let menu = [
            raise(50),
            action("fold"),
            action("all_in"),
            action("call"),
            raise(49),
            raise(200),
        ];
        let a = Aliases::new(&h, 0, &menu).unwrap();
        assert_eq!(a.representatives, [2, 1, 2, 3, 4, 2]);
        let run = |m: &[Value]| adaptive_preflop_with_range(&h, 0, 19, 42, 128, m, 256).unwrap();
        let (hand, matrix) = run(&menu);
        let (base, simple) = run(&a.choices);
        assert_eq!(base["representative_indices"], json!([0, 1, 2, 3]));
        assert_eq!(hand["representative_indices"], json!(a.representatives));
        assert_eq!(
            matrix["representative_indices"],
            hand["representative_indices"]
        );
        assert_eq!(matrix["mix_ev"], simple["mix_ev"]);
        assert_eq!(hand["train_samples"], base["train_samples"]);
        for (i, &s) in a.slots.iter().enumerate() {
            let original = &hand["actions"][i];
            let distinct = &base["actions"][s];
            assert_eq!(original["action"], menu[i]["action"]);
            assert_eq!(original["to"], menu[i]["to"]);
            for key in ["ev", "se", "all_fold_frequency", "breakdown"] {
                assert_eq!(original[key], distinct[key]);
            }
            let frequency = |x: &Value| {
                if a.representatives[i] == i {
                    x.clone()
                } else {
                    json!(0.)
                }
            };
            assert_eq!(original["frequency"], frequency(&distinct["frequency"]));
            assert_eq!(
                matrix["frequencies"][i],
                frequency(&simple["frequencies"][s])
            );
            assert_eq!(matrix["ev"][i], simple["ev"][s]);
            for (j, &t) in a.slots.iter().enumerate() {
                assert_eq!(original["difference_se"][j], distinct["difference_se"][t]);
                assert_eq!(original["difference_loo"][j], distinct["difference_loo"][t]);
                assert_eq!(original["switch_to"][j], distinct["switch_to"][t]);
                if s == t {
                    assert_eq!(original["difference_se"][j], 0.);
                    assert_eq!(original["difference_loo"][j], json!([0., 0.]));
                }
            }
            for k in 0..169 {
                let row = &matrix["table"][k];
                let reference = &simple["table"][k];
                for key in ["frequencies", "before_adjustment"] {
                    assert_eq!(row[key][i], frequency(&reference[key][s]));
                    assert_eq!(row[key], hand["table"][k][key]);
                }
                for key in ["ev", "se"] {
                    assert_eq!(row[key][i], reference[key][s]);
                }
                for key in ["reach", "mix_ev", "mix_se"] {
                    assert_eq!(row[key], reference[key]);
                }
                for (j, &t) in a.slots.iter().enumerate() {
                    assert_eq!(row["difference_se"][i][j], reference["difference_se"][s][t]);
                }
            }
        }
    }
}
