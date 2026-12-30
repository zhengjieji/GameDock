//! Compare complete, playable plans without counting equivalent suits twice.
use super::{moves, plan_for, Arrangement, Group, Play, Strategy};
use serde::Serialize;

#[derive(Debug, Clone, Serialize)]
pub struct Recovery {
    pub lead: Play,
    pub reply: Play,
    /// Same-type reply strengths we can beat, out of all that could beat
    /// our lead. These are distinct ranks, not odds or player holdings.
    pub covered: usize,
    pub possible: usize,
}

#[derive(Debug, Clone, Serialize)]
pub struct ArrangementOption {
    pub mode: &'static str,
    pub modes: Vec<&'static str>,
    /// The movable part only. All counts include legal pinned groups.
    pub groups: Vec<Play>,
    pub exact: bool,
    pub turns: usize,
    pub singles: usize,
    pub low_singles: usize,
    pub low_pairs: usize,
    pub bombs: usize,
    pub flushes: usize,
    pub kings: usize,
    pub recoveries: Vec<Recovery>,
    /// No opponent can beat these plays, even with a stronger power play.
    /// Standalone arrangements conservatively pool all unaccounted cards.
    pub secure: Vec<Play>,
    /// Pinned piles with no legal declaration, excluded from the counts.
    pub unresolved: usize,
}

impl ArrangementOption {
    fn new(plan: Arrangement, strategy: &Strategy, locked: usize) -> Self {
        let unresolved = locked - strategy.locked.len();
        let plays: Vec<_> = plan.groups.iter().chain(&strategy.locked).collect();
        let mut recoveries = Vec::new();
        strategy.match_replies(
            plan.groups.iter().map(Group::new),
            |lead, reply, covered, possible| {
                recoveries.push(Recovery {
                    lead: plays[lead].clone(),
                    reply: plays[reply].clone(),
                    covered,
                    possible,
                });
            },
        );
        let count = |kind: &str, max_high| {
            plays
                .iter()
                .filter(|p| p.kind == kind && p.high <= max_high)
                .count()
        };
        Self {
            mode: strategy.mode,
            modes: vec![strategy.mode],
            exact: plan.exact && unresolved == 0,
            turns: plays.len(),
            singles: count("single", 17),
            low_singles: count("single", 10),
            low_pairs: count("pair", 10),
            bombs: count("bomb", 17),
            flushes: count("flush", 17),
            kings: count("kings", 17),
            recoveries,
            secure: plays
                .iter()
                .copied()
                .filter(|p| strategy.secure(p))
                .cloned()
                .collect(),
            unresolved,
            groups: plan.groups,
        }
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct ArrangementOptions {
    pub options: Vec<ArrangementOption>,
    /// One physical realization per suit and high card, fewest wilds first.
    pub straight_flushes: Vec<Play>,
}

pub fn straight_flushes(all: &[Play], level: u8) -> Vec<Play> {
    let suit = |p: &Play| {
        p.cards
            .iter()
            .copied()
            .find(|&id| !crate::cards::wild(id, level))
            .map(|id| id % 54 % 4)
            .unwrap_or_default()
    };
    let mut found: Vec<_> = all.iter().filter(|p| p.kind == "flush").cloned().collect();
    found.sort_by_key(|p| (std::cmp::Reverse(p.high), suit(p), p.wild_as.len()));
    found.dedup_by_key(|p| (p.high, suit(p)));
    found
}

/// Keep the selected policy first. Generate legal plays once and share
/// them between policies, including the rank-only minimum-count search.
pub fn arrange_options(
    hand: &[u8],
    level: u8,
    mode: &str,
    played: &[u8],
    locked: &[Vec<u8>],
) -> ArrangementOptions {
    compare_plans(
        hand,
        Strategy::new(hand, level, mode, played, locked),
        locked.len(),
    )
}

/// The optional declarations correspond to the pinned piles in order.
/// Absent declarations keep the strongest legal interpretation.
pub fn arrange_declared(
    hand: &[u8],
    level: u8,
    mode: &str,
    played: &[u8],
    locked: &[Vec<u8>],
    declarations: &[Option<(String, u8)>],
    compare: bool,
) -> Result<serde_json::Value, String> {
    let strategy = Strategy::declared(hand, level, mode, played, locked, declarations)?;
    Ok(response(hand, strategy, locked.len(), compare))
}

impl super::TableBounds {
    pub fn declared(
        &self,
        hand: &[u8],
        mode: &str,
        locked: &[Vec<u8>],
        declarations: &[Option<(String, u8)>],
        compare: bool,
    ) -> Result<serde_json::Value, String> {
        let mut strategy = Strategy::declared(hand, self.level, mode, &[], locked, declarations)?;
        strategy.replies = self.replies;
        Ok(response(hand, strategy, locked.len(), compare))
    }
}

fn response(hand: &[u8], strategy: Strategy, locked: usize, compare: bool) -> serde_json::Value {
    if compare {
        serde_json::json!(compare_plans(hand, strategy, locked))
    } else {
        serde_json::json!(plan_for(hand, &strategy, &moves(hand, strategy.level)))
    }
}

fn compare_plans(hand: &[u8], mut strategy: Strategy, locked: usize) -> ArrangementOptions {
    let level = strategy.level;
    let all = moves(hand, level);
    let primary = strategy.mode;
    let mut options: Vec<ArrangementOption> = Vec::with_capacity(3);
    let mut proven = None;
    for mode in std::iter::once(primary).chain(
        ["balanced", "fewest", "control"]
            .into_iter()
            .filter(|&m| m != primary),
    ) {
        strategy.mode = mode;
        let option = ArrangementOption::new(plan_for(hand, &strategy, &all), &strategy, locked);
        if option.exact {
            proven = Some(option.turns);
        }
        // Card assignment is canonical. Compare the full declarations so
        // stoppers of different strengths remain distinct even at equal counts.
        if let Some(same) = options.iter_mut().find(|p| p.groups == option.groups) {
            same.modes.push(mode);
        } else {
            options.push(option);
        }
    }
    for p in &mut options {
        p.exact = Some(p.turns) == proven;
    }
    ArrangementOptions {
        options,
        straight_flushes: straight_flushes(&all, level),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::arrange::arrange_with_context;
    use crate::cards::{beats, resolve};

    #[test]
    fn save_the_wild_for_an_unbeatable_pair_instead_of_a_shorter_full_house() {
        // KK, 77, 4, a level 2 and the heart 2. The outside pool can
        // answer both our singles, but it cannot put together a single pair.
        let hand = [74, 3, 2, 8, 77, 45, 44];
        let outside = [53, 7, 9, 57, 92, 13, 46, 34, 16];
        let played: Vec<_> = (0..108)
            .filter(|id| !hand.contains(id) && !outside.contains(id))
            .collect();
        let result = arrange_options(&hand, 2, "balanced", &played, &[]);
        let plan = &result.options[0];
        assert_eq!((plan.turns, plan.secure.len()), (4, 3));
        assert!(plan.secure.iter().all(|p| p.kind == "pair"));
        assert!(plan
            .groups
            .iter()
            .any(|p| p.kind == "single" && p.high == 15));
        let short = result
            .options
            .iter()
            .find(|o| o.modes.contains(&"fewest"))
            .unwrap();
        assert_eq!((short.turns, short.secure.len()), (3, 1));
        for p in &plan.secure {
            assert!(moves(&outside, 2).iter().all(|a| !beats(a, p)));
        }
        // With the last single pinned, every other group must be secure.
        let pinned = arrange_options(&[74, 2, 8, 77, 45, 44], 2, "balanced", &played, &[vec![3]]);
        assert_eq!(pinned.options[0].secure, plan.secure);
        let pinned = arrange_options(&[3, 2, 8, 45, 44], 2, "balanced", &played, &[vec![74, 77]]);
        assert_eq!(pinned.options[0].secure.len(), 3);
        assert!(pinned.options[0].secure.iter().any(|p| p.cards == [74, 77]));
    }

    #[test]
    fn shorten_the_exit_by_releasing_an_unneeded_bomb() {
        let hand = [5, 7, 59, 36, 102, 93, 96, 42];
        let outside = [23, 71, 4, 48, 14, 46, 54, 43, 19, 10];
        let played: Vec<_> = (0..108)
            .filter(|id| !hand.contains(id) && !outside.contains(id))
            .collect();
        let result = arrange_options(&hand, 12, "balanced", &played, &[]);
        let plan = &result.options[0];
        assert_eq!((plan.turns, plan.secure.len()), (2, 2));
        assert!(plan.secure.iter().any(|p| p.kind == "full" && p.high == 14));
        assert!(plan
            .secure
            .iter()
            .any(|p| p.kind == "triple" && p.high == 3));
        let control = result
            .options
            .iter()
            .find(|o| o.modes.contains(&"control"))
            .unwrap();
        assert_eq!(control.bombs, 1);
    }

    #[test]
    fn an_expensive_diamond_run_remains_an_explicit_control_choice() {
        // A wildcard can complete a K-high flush. Keeping it leaves nine
        // turns including a low pair. Releasing it fills the A-2-3 double
        // run and leaves a single nine as our last loose card.
        let hand = [
            86, 78, 62, 99, 8, 68, 73, 49, 41, 31, 3, 5, 48, 1, 21, 91, 96, 13, 83, 39, 76, 65, 12,
            97, 44, 26, 20,
        ];
        let comparison = arrange_options(&hand, 8, "balanced", &[], &[]);
        let balanced = &comparison.options[0];
        assert_eq!(
            (balanced.turns, balanced.low_pairs, balanced.singles),
            (6, 0, 1)
        );
        assert!(balanced
            .groups
            .iter()
            .any(|p| p.kind == "tube" && p.high == 3));
        assert_eq!(balanced.modes, ["balanced", "fewest"]);
        let control = comparison
            .options
            .iter()
            .find(|o| o.mode == "control")
            .unwrap();
        assert_eq!(control.flushes, 1);
        assert!(control
            .groups
            .iter()
            .any(|p| p.kind == "flush" && p.high == 13));
    }

    #[test]
    fn six_aces_keep_their_tier_over_a_wheel_and_five_aces() {
        let hand = [
            81, 49, 63, 48, 91, 11, 60, 84, 76, 86, 51, 22, 44, 100, 10, 90, 16, 102, 52, 105, 27,
            104, 101, 93, 2, 23, 25,
        ];
        let comparison = arrange_options(&hand, 9, "balanced", &[], &[]);
        let balanced = &comparison.options[0];
        assert_eq!((balanced.turns, balanced.low_singles), (7, 1));
        assert!(balanced
            .groups
            .iter()
            .any(|p| p.kind == "bomb" && p.high == 14 && p.cards.len() == 6));
        let control = comparison
            .options
            .iter()
            .find(|o| o.modes.contains(&"control"))
            .unwrap();
        assert_eq!((control.bombs, control.flushes), (1, 1));
    }

    #[test]
    fn honor_the_pinned_wildcard_declaration_in_both_paths() {
        // 3..6 of clubs plus the wild can be either a flush or an ordinary
        // straight to 6 or 7. Only the latter can be recovered with our A-high run.
        let hand = [32, 37, 42, 47, 48];
        let locked = [vec![4, 8, 12, 16, 2], vec![24, 30]];
        let default = arrange_declared(&hand, 2, "fewest", &[], &locked, &[], true).unwrap();
        assert_eq!(
            default,
            serde_json::json!(arrange_options(&hand, 2, "fewest", &[], &locked))
        );
        assert_eq!(default["options"][0]["flushes"], 1);
        assert_eq!(default["options"][0]["recoveries"], serde_json::json!([]));
        for high in [6, 7] {
            let declared = [Some(("straight".into(), high)), None];
            let request = |compare| {
                arrange_declared(&hand, 2, "fewest", &[], &locked, &declared, compare).unwrap()
            };
            let plan = request(false);
            let comparison = request(true);
            let first = &comparison["options"][0];
            assert_eq!(first["groups"], plan["groups"]);
            assert_eq!(first["flushes"], 0);
            assert_eq!(first["unresolved"], 1);
            let recovery = &first["recoveries"][0];
            assert_eq!(recovery["lead"]["kind"], "straight");
            assert_eq!(recovery["lead"]["high"], high);
            assert_eq!(recovery["reply"]["high"], 14);
        }
        for compare in [false, true] {
            for invalid in [
                vec![None],
                vec![Some(("straight".into(), 11)), None],
                vec![None, Some(("pair".into(), 8))],
            ] {
                assert!(
                    arrange_declared(&hand, 2, "fewest", &[], &locked, &invalid, compare).is_err()
                );
            }
        }
    }

    #[test]
    fn strongest_reply_is_not_wasted_on_the_weakest_lead() {
        // At level 2, J covers 7/14 answers to 3 but only 1/8 answers to
        // 9. Using the big joker on 3 would leave no viable reply for 9.
        let pinned = [vec![36], vec![53]];
        let comparison = arrange_options(&[4, 28], 2, "balanced", &[], &pinned);
        assert_eq!(comparison.options.len(), 1);
        let p = &comparison.options[0];
        assert_eq!(p.modes, ["balanced", "fewest", "control"]);
        assert_eq!(
            (p.turns, p.singles, p.low_singles, p.unresolved),
            (4, 4, 2, 0)
        );
        assert!(p.exact);
        assert_eq!(p.groups.len(), 2);
        let matches: Vec<_> = p
            .recoveries
            .iter()
            .map(|r| (r.lead.high, r.reply.high, r.covered, r.possible))
            .collect();
        assert_eq!(matches, [(3, 11, 7, 14), (9, 17, 7, 8)]);
        let mut cards: Vec<_> = p
            .recoveries
            .iter()
            .flat_map(|r| r.lead.cards.iter().chain(&r.reply.cards).copied())
            .collect();
        cards.sort_unstable();
        assert_eq!(cards, [4, 28, 36, 53]);
    }

    #[test]
    fn count_only_physical_outside_answers_and_exclude_custom_piles() {
        let hand = [4, 5, 48, 49];
        let locked = [vec![16, 21]];
        let rest = [8, 9, 20, 21 + 54, 24, 52];
        let played: Vec<_> = (0..108)
            .filter(|c| !hand.contains(c) && !locked[0].contains(c) && !rest.contains(c))
            .collect();
        let p = arrange_options(&hand, 2, "fewest", &played, &locked)
            .options
            .remove(0);
        assert_eq!((p.turns, p.low_pairs, p.unresolved), (2, 1, 1));
        assert!(!p.exact);
        assert_eq!(p.recoveries.len(), 1);
        let r = &p.recoveries[0];
        assert_eq!((r.covered, r.possible), (2, 2));
        for answer in moves(&rest, 2).iter().filter(|x| beats(x, &r.lead)) {
            assert!(beats(&r.reply, answer));
        }
        let mut gone = played;
        gone.extend(rest);
        let late = arrange_options(&hand, 2, "fewest", &gone, &locked);
        assert!(late.options[0].recoveries.is_empty());
    }

    #[test]
    fn preserve_the_requested_plan_and_merge_equivalent_tradeoffs() {
        let hand = [12, 13, 14, 15, 66, 67, 68, 69];
        for mode in ["fewest", "balanced", "control"] {
            let comparison = arrange_options(&hand, 2, mode, &[], &[]);
            assert_eq!(comparison.options.len(), 2);
            let first = &comparison.options[0];
            assert_eq!(first.mode, mode);
            assert_eq!(
                first.groups,
                arrange_with_context(&hand, 2, mode, &[], &[]).groups
            );
            let mut modes = Vec::new();
            for p in &comparison.options {
                assert_eq!(p.turns, p.bombs);
                assert_eq!(p.exact, p.turns == 1);
                modes.extend_from_slice(&p.modes);
                for play in &p.groups {
                    assert!(resolve(&play.cards, 2).contains(play));
                }
            }
            modes.sort_unstable();
            assert_eq!(modes, ["balanced", "control", "fewest"]);
        }
    }

    #[test]
    fn switching_modes_never_swaps_equivalent_suits_between_groups() {
        let hand = [
            78, 58, 93, 72, 31, 106, 71, 29, 5, 80, 4, 99, 107, 76, 73, 17, 63, 86, 91, 3, 28, 6,
            100, 42, 67, 87, 7,
        ];
        let modes = ["balanced", "fewest", "control"];
        let plans = modes.map(|mode| arrange_with_context(&hand, 13, mode, &[], &[]));
        assert_eq!(plans[0].groups, plans[2].groups);
        for mode in modes {
            let comparison = arrange_options(&hand, 13, mode, &[], &[]);
            assert_eq!(comparison.options[0].mode, mode);
            for (label, plan) in modes.iter().zip(&plans) {
                let item = comparison
                    .options
                    .iter()
                    .find(|p| p.modes.contains(label))
                    .unwrap();
                assert_eq!(item.groups, plan.groups);
                assert_eq!(item.exact, plans[1].groups.len() == item.turns);
            }
        }
    }
}
