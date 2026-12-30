//! Human-facing continuations. The compact AI search ranks actions quickly.
//! Once an action is selected, keep a concrete cover for the replay.
use guandanlab::{
    ai::{assess_with_pins, from_groups, Advice, Outlook, View},
    arrange::{arrange_with_pins, straight_flushes, Arrangement},
    cards::{moves, rank, resolve, wild, Play},
};
use serde::Serialize;

#[derive(Clone, Serialize, serde::Deserialize)]
pub(super) struct Line {
    #[serde(flatten)]
    pub advice: Advice,
    #[serde(flatten)]
    rest: Arrangement,
    #[serde(skip_serializing_if = "Option::is_none")]
    available_flush: Option<Play>,
}

fn residue(hand: &[u8], action: Option<&Play>) -> Vec<u8> {
    hand.iter()
        .copied()
        .filter(|c| action.is_none_or(|p| !p.cards.contains(c)))
        .collect()
}

pub(super) fn cover(
    view: &View<'_>,
    action: Option<&Play>,
    plan: &mut Outlook,
    locked: &[Play],
) -> Arrangement {
    let mut hand = residue(view.hand, action);
    // Locks belong to physical cards. A play that broke one lock must not
    // release an unrelated pile or pin the other copy of the same face.
    let fixed: Vec<_> = locked
        .iter()
        .filter(|g| g.cards.iter().all(|id| hand.contains(id)))
        .cloned()
        .collect();
    hand.retain(|c| !fixed.iter().any(|g| g.cards.contains(c)));
    let mut played = view.played.to_vec();
    if let Some(p) = action {
        played.extend_from_slice(&p.cards);
    }
    let arrange = |mode| {
        let mut rest = arrange_with_pins(&hand, view.level, mode, &played, &fixed);
        if !fixed.is_empty() {
            rest.groups.splice(..0, fixed.iter().cloned());
            // An optimum of the free cards is not a global minimum.
            rest.exact = rest.groups.len() == 1;
        }
        rest
    };
    let short = arrange("fewest");
    from_groups(plan, &short.groups, view);
    // A longer route can still need fewer re-entries. In particular, never
    // replace three unbeatable pairs with a short line that loses the lead.
    if plan.secure + 1 < plan.turns {
        let balanced = arrange("balanced");
        let mut other = plan.clone();
        from_groups(&mut other, &balanced.groups, view);
        if other.secure + 1 >= other.turns
            || (other.turns - other.controls <= plan.turns - plan.controls
                && other.bombs >= plan.bombs
                && other.weak <= plan.weak
                && (other.bombs > plan.bombs
                    || other.weak < plan.weak
                    || other.secure > plan.secure))
        {
            *plan = other;
            return balanced;
        }
    }
    short
}

/// All flushes the old remainder could play must still fit in the new one.
/// Two decks allow each natural face to occur in at most two disjoint
/// flushes. A second copy is essential only if two runs can use it at once.
fn preserves_flushes(before: &[u8], after: &[u8], level: u8) -> bool {
    let face = |id: u8| 1_u64 << (id % 54);
    let inventory = |hand: &[u8]| {
        let (mut seen, mut pairs) = (0, 0);
        for &id in hand {
            pairs |= seen & face(id);
            seen |= face(id);
        }
        (seen, pairs)
    };
    let (old, pairs) = inventory(before);
    let (new, remaining_pairs) = inventory(after);
    let missing = old & !new;
    let reduced = pairs & !remaining_pairs;
    if missing | reduced == 0 || before.len() < 5 {
        return true;
    }
    let wilds = before.iter().filter(|&&c| wild(c, level)).count();
    let mut runs = Vec::new();
    for p in moves(before, level)
        .into_iter()
        .filter(|p| p.kind == "flush")
    {
        let natural = p
            .cards
            .iter()
            .filter(|&&c| !wild(c, level))
            .fold(0, |bits, &c| bits | face(c));
        if natural & missing != 0 {
            return false;
        }
        if natural & reduced == 0 || before.len() < 10 {
            continue;
        }
        // Include the run itself. Two complete copies of one run also count.
        let used = p.wild_as.len();
        runs.push((natural, used));
        for &(other, cost) in &runs {
            let common = other & natural;
            if common & reduced != 0 && common & !pairs == 0 && cost + used <= wilds {
                return false;
            }
        }
    }
    true
}

fn whole_pile(view: &View<'_>, p: &Play, layout: &[Vec<u8>], pins: &[Play]) -> Option<Play> {
    let intact = |g: &[u8]| g.len() == p.cards.len() && g.iter().all(|c| p.cards.contains(c));
    if layout.iter().any(|g| intact(g)) || pins.iter().any(|g| intact(&g.cards)) {
        return None;
    }
    let ranks = |cards: &[u8]| {
        let mut values = cards.iter().copied().map(rank).collect::<Vec<_>>();
        values.sort_unstable();
        values
    };
    let target = ranks(&p.cards);
    let matches = |q: &Play| q.kind == p.kind && q.high == p.high && q.wild_as == p.wild_as;
    let mut candidates = layout
        .iter()
        .filter(|g| g.len() == p.cards.len() && ranks(g) == target)
        .filter_map(|g| resolve(g, view.level).into_iter().find(matches))
        .chain(
            pins.iter()
                .filter(|g| matches(g) && ranks(&g.cards) == target)
                .cloned(),
        );
    let left = residue(view.hand, Some(p));
    candidates.find(|q| preserves_flushes(&left, &residue(view.hand, Some(q)), view.level))
}

impl Line {
    pub(super) fn new(view: &View<'_>, mut advice: Advice, locked: &[Play]) -> Self {
        let rest = cover(view, advice.play.as_ref(), &mut advice.plan, locked);
        // A kicker can preserve a stronger straight flush than the one used
        // in the displayed cover. Make its exact five cards inspectable.
        let available_flush = advice
            .play
            .as_ref()
            .filter(|p| p.kind == "full")
            .and_then(|p| {
                let mut left = residue(view.hand, Some(p));
                left.retain(|c| {
                    !locked
                        .iter()
                        .any(|g| rest.groups.contains(g) && g.cards.contains(c))
                });
                let plays = moves(&left, view.level);
                straight_flushes(&plays, view.level)
                    .into_iter()
                    .next()
                    .filter(|f| !rest.groups.contains(f))
            });
        Self {
            advice,
            rest,
            available_flush,
        }
    }
    /// Match the selected move to one intact pile first. Changing the kicker
    /// of a full house also needs a new plan and is excluded in searched endings.
    pub(super) fn on_rack(
        view: &View<'_>,
        mut advice: Advice,
        layout: &[Vec<u8>],
        locked: &[Play],
    ) -> Self {
        if let Some(p) = advice.play.as_ref() {
            if let Some(q) = whole_pile(view, p, layout, locked) {
                // The recommendation, highlighted cards and replay all use
                // the same physical play. Reassess if its relation to a pin changed.
                if locked.iter().any(|g| {
                    g.cards
                        .iter()
                        .any(|id| p.cards.contains(id) || q.cards.contains(id))
                }) {
                    if let Some(alt) = assess_with_pins(view, Some(&q), locked) {
                        advice = alt;
                    }
                } else {
                    advice.play = Some(q);
                }
            }
        }
        let original = Self::new(view, advice, locked);
        let Some(p) = original.advice.play.as_ref() else {
            return original;
        };
        if p.kind != "full"
            || original.advice.plan.endgame
            || layout.is_empty()
            || locked.iter().any(|g| g.cards == p.cards)
            || layout
                .iter()
                .any(|g| g.len() == 5 && g.iter().all(|c| p.cards.contains(c)))
        {
            return original;
        }
        let wilds = |q: &Play| q.cards.iter().filter(|&&c| wild(c, view.level)).count();
        let strength = |q: &Play| {
            let rest = residue(view.hand, Some(q));
            moves(&rest, view.level)
                .into_iter()
                .filter(|g| g.kind == "flush")
                .map(|g| g.high)
                .max()
                .unwrap_or(0)
        };
        for pile in layout.iter().filter(|g| g.len() == 5) {
            let Some(other) = resolve(pile, view.level)
                .into_iter()
                .find(|q| q.kind == p.kind && q.high == p.high)
            else {
                continue;
            };
            if wilds(&other) > wilds(p) || strength(&other) < strength(p) {
                continue;
            }
            let Some(alt) = assess_with_pins(view, Some(&other), locked) else {
                continue;
            };
            let trial = Self::new(view, alt, locked);
            let a = &original.advice.plan;
            let b = &trial.advice.plan;
            if b.turns <= a.turns
                && b.controls >= a.controls
                && b.secure >= a.secure
                && b.bombs >= a.bombs
                && b.weak <= a.weak
                && keeps_flushes(&original.rest, &trial.rest)
            {
                return trial;
            }
        }
        original
    }
}

fn keeps_flushes(original: &Arrangement, other: &Arrangement) -> bool {
    let highs = |plan: &Arrangement| {
        let mut ranks: Vec<u8> = plan
            .groups
            .iter()
            .filter(|g| g.kind == "flush")
            .map(|g| g.high)
            .collect();
        ranks.sort_unstable_by(|a, b| b.cmp(a));
        ranks
    };
    let old = highs(original);
    let new = highs(other);
    new.len() >= old.len() && new.iter().zip(old).all(|(a, b)| *a >= b)
}

#[cfg(test)]
mod tests {
    use super::*;
    use guandanlab::ai::{assess, suggest};
    fn seat<'a>(hand: &'a [u8], played: &'a [u8]) -> View<'a> {
        View {
            hand,
            level: 2,
            levels: [2; 2],
            ace_tries: [0; 2],
            seat: 0,
            counts: [hand.len(), 27, 27, 27],
            top: None,
            leader: 0,
            played,
            history: &[],
        }
    }
    #[test]
    fn use_a_loose_single_unless_it_costs_a_flush_or_level_heart() {
        let layout = [vec![48, 1, 4, 8, 13], vec![6]];
        let p = resolve(&[4], 2).remove(0);
        let hand = [48, 1, 4, 8, 13, 6];
        let selected = whole_pile(&seat(&hand, &[]), &p, &layout, &[]).unwrap();
        assert_eq!(selected.cards, vec![6]);
        let suited = [48, 1, 4, 8, 13, 6, 10, 14, 18, 22];
        assert!(whole_pile(&seat(&suited, &[]), &p, &layout, &[]).is_none());
        // One suit can have two copies. Keep a loose copy of the same face.
        let both = [4, 58, 8, 12, 16, 20];
        let same = whole_pile(&seat(&both, &[]), &p, &[vec![58]], &[]).unwrap();
        assert_eq!(same.cards, vec![58]);
        let two = resolve(&[0], 2).remove(0);
        assert!(whole_pile(&seat(&[0, 2], &[]), &two, &[vec![2]], &[]).is_none());
    }

    #[test]
    fn sharing_a_seven_is_not_the_same_as_needing_two_sevens() {
        // Club 3-7 and club 7-J can both be played. One remaining seven
        // still permits either run separately, but would lose the other.
        let hand = [4, 8, 12, 16, 20, 74, 24, 28, 32, 36];
        let mut changed = hand;
        changed[5] = 21;
        assert!(!preserves_flushes(&hand, &changed, 2));
        // Both runs need the only wild card. They cannot coexist, so one
        // seven really is spare. With two wilds both sevens are needed.
        let hand = [4, 8, 12, 2, 20, 74, 28, 32, 36, 53];
        let mut changed = hand;
        changed[5] = 21;
        assert!(preserves_flushes(&hand, &changed, 2));
        let mut two = hand;
        two[9] = 56;
        changed[9] = 56;
        assert!(!preserves_flushes(&two, &changed, 2));
    }

    #[test]
    fn opening_a_low_straight_cannot_borrow_the_only_jack_from_the_pinned_flush() {
        // Level A. There are two diamond eights, but just one jack.
        let hand = [
            24, 25, 28, 83, 33, 88, 35, 37, 95, 98, 102, 9, 12, 16, 76, 79, 1, 2, 3, 4, 61, 13, 15,
            107, 49, 96, 19,
        ];
        let view = View {
            level: 14,
            levels: [14; 2],
            ace_tries: [1; 2],
            ..seat(&hand, &[])
        };
        let pins = guandanlab::ai::declared_locks(
            &hand,
            14,
            &[vec![25, 83, 33, 37, 95]],
            &[Some(("flush".into(), 12))],
        );
        let lead = resolve(&[9, 12, 16, 76, 24], 14).remove(0);
        let advice = assess_with_pins(&view, Some(&lead), &pins).unwrap();
        let line = Line::new(&view, advice, &pins);
        assert_eq!(line.rest.groups[0], pins[0]);
        assert!(!line.rest.exact);
        assert!(!line
            .rest
            .groups
            .iter()
            .any(|p| p.kind == "straight" && p.high >= 11));
        let mut left = line
            .rest
            .groups
            .iter()
            .flat_map(|g| &g.cards)
            .copied()
            .collect::<Vec<_>>();
        let mut expected = residue(&hand, Some(&lead));
        left.sort_unstable();
        expected.sort_unstable();
        assert_eq!(left, expected);
        // Playing a locked card releases only the affected group.
        let two = resolve(&[1, 2], 14).remove(0);
        let all = vec![pins[0].clone(), two.clone()];
        let jack = resolve(&[37], 14).remove(0);
        let advice = assess_with_pins(&view, Some(&jack), &all).unwrap();
        let line = Line::new(&view, advice, &all);
        assert_eq!(line.rest.groups[0], two);
        assert!(!line.rest.groups.iter().any(|p| p.cards.contains(&37)));
    }

    #[test]
    fn three_unanswerable_pairs_are_better_than_a_shorter_but_exposed_exit() {
        let hand = [107, 74, 3, 2, 8, 77, 45, 44];
        let outside = [53, 7, 9, 57, 92, 13, 46, 34, 16];
        let played: Vec<_> = (0..108)
            .filter(|id| !hand.contains(id) && !outside.contains(id))
            .collect();
        let joker = resolve(&[52], 2).remove(0);
        let view = View {
            top: Some(&joker),
            leader: 3,
            counts: [8, 4, 3, 2],
            ..seat(&hand, &played)
        };
        let play = resolve(&[107], 2).remove(0);
        let line = Line::new(&view, assess(&view, Some(&play)).unwrap(), &[]);
        assert_eq!(line.rest.groups.len(), 4);
        assert_eq!(line.advice.plan.turns, 4);
        assert!(line.advice.plan.secure >= 3);
    }
    #[test]
    fn an_alternative_ace_high_flush_is_locatable_after_playing_sixes() {
        let hand = [
            24, 27, 82, 85, 32, 86, 0, 1, 3, 20, 76, 34, 38, 40, 47, 49, 45, 46, 2, 8, 63, 42, 16,
            17, 19, 5, 59,
        ];
        let view = seat(&hand, &[]);
        let move_out = resolve(&[16, 17, 19, 5, 59], 2).remove(0);
        let line = Line::new(&view, assess(&view, Some(&move_out)).unwrap(), &[]);
        let flush = line
            .available_flush
            .as_ref()
            .or_else(|| line.rest.groups.iter().find(|p| p.kind == "flush"))
            .unwrap();
        assert_eq!(flush.high, 14);
        assert!(flush
            .cards
            .iter()
            .all(|c| line.rest.groups.iter().any(|g| g.cards.contains(c))));
    }
    #[test]
    fn keep_the_second_flush_even_when_the_highest_one_survives() {
        let hand = [28, 29, 30, 4, 5, 8, 12, 16, 20, 24, 25, 34, 38, 42, 46, 50];
        let top = resolve(&[26, 27, 78, 48, 49], 2).remove(0);
        let view = View {
            leader: 3,
            top: Some(&top),
            ..seat(&hand, &top.cards)
        };
        let original = resolve(&[28, 29, 30, 4, 5], 2).remove(0);
        let line = Line::on_rack(
            &view,
            assess(&view, Some(&original)).unwrap(),
            &[vec![28, 29, 30, 24, 25]],
            &[],
        );
        assert_eq!(line.advice.play.unwrap(), original);
    }
    #[test]
    fn keep_equally_good_kickers_in_their_existing_piles() {
        let hand = [12, 13, 14, 4, 5, 44, 45, 46, 40, 41];
        let view = seat(&hand, &[]);
        let cross = resolve(&[12, 13, 14, 40, 41], 2).remove(0);
        let line = Line::on_rack(
            &view,
            assess(&view, Some(&cross)).unwrap(),
            &[vec![12, 13, 14, 4, 5], vec![44, 45, 46, 40, 41]],
            &[],
        );
        assert_eq!(line.advice.play.unwrap().cards, vec![12, 13, 14, 4, 5]);
        assert_eq!(line.rest.groups.len(), 1);
    }
    #[test]
    fn advice_and_actual_cover_exactly_the_unplayed_cards() {
        let hand = [
            58, 59, 7, 61, 44, 98, 99, 64, 2, 25, 27, 81, 33, 35, 75, 23, 77, 40, 97, 70, 17, 71,
            50, 51, 52, 106, 1,
        ];
        let view = seat(&hand, &[]);
        let mut advice = suggest(&view);
        let actual = resolve(&[70, 17, 71, 33, 35], 2).remove(0);
        advice.push(assess(&view, Some(&actual)).unwrap());
        for pick in advice {
            let line = Line::new(&view, pick, &[]);
            let groups = line.rest.groups;
            assert_eq!(groups.len(), line.advice.plan.turns as usize);
            let mut remaining = residue(&hand, line.advice.play.as_ref());
            let mut seen: Vec<_> = groups.into_iter().flat_map(|g| g.cards).collect();
            remaining.sort_unstable();
            seen.sort_unstable();
            assert_eq!(seen, remaining);
        }
    }
}
