use super::*;
use crate::StudyAction;
use rand::{rngs::StdRng, RngCore, SeedableRng};

const STAKES: Stakes = Stakes {
    sb: 2,
    bb: 5,
    ante: 1,
    rake_bps: 500,
    rake_cap: 8,
};

fn step(seat: usize, action: &str, to: u64) -> StudyAction {
    StudyAction {
        seat,
        action: action.into(),
        to,
    }
}

fn river() -> Hand {
    Hand::from_study(
        vec![60, 30],
        0,
        STAKES,
        0,
        [1, 2],
        &[32, 36, 40, 44, 13],
        &[
            step(0, "call", 0),
            step(1, "check", 0),
            step(1, "check", 0),
            step(0, "check", 0),
            step(1, "check", 0),
            step(0, "check", 0),
            step(1, "check", 0),
        ],
    )
    .unwrap()
}

#[test]
fn public_preflop_query_matches_historical_state_after_each_action() {
    let mut rng = StdRng::seed_from_u64(801);
    let mut hand = Hand::with_stakes_rng(vec![98, 19, 97, 90], 1, STAKES, &mut rng).unwrap();
    let mut sim = hand
        .sample_public(&[[0, 1], [2, 3], [4, 5], [6, 7]], &mut rng)
        .unwrap();
    let snapshot = |d: PublicDecision<'_>| {
        (
            d.seat,
            d.button,
            d.pot,
            d.call,
            d.full_raise,
            d.can_jam,
            d.seats.to_vec(),
            serde_json::to_value(d.stakes).unwrap(),
        )
    };
    for (seat, action, to) in [
        (0, "raise_to", 17),
        (1, "all_in", 0),
        (2, "call", 0),
        (3, "fold", 0),
        (0, "call", 0),
    ] {
        let before = hand.with_public_preflop(snapshot).unwrap();
        assert_eq!(sim.with_public_preflop(snapshot).unwrap(), before);
        hand.act(seat, action, to).unwrap();
        sim.act(seat, action, to).unwrap();
        let history = hand.observations().unwrap();
        assert_eq!(snapshot(history.last().unwrap().public_decision()), before);
    }
    assert!(hand.with_public_preflop(snapshot).is_none());
    assert!(sim.with_public_preflop(snapshot).is_none());
}

#[test]
fn redeal_is_identical_from_live_study_or_another_simulation() {
    let stacks = vec![120, 40, 80];
    let mut live =
        Hand::with_stakes_rng(stacks.clone(), 0, STAKES, &mut StdRng::seed_from_u64(21)).unwrap();
    let line = [
        step(0, "raise_to", 12),
        step(1, "fold", 0),
        step(2, "call", 0),
        step(2, "check", 0),
    ];
    for a in &line {
        live.act(a.seat, &a.action, a.to).unwrap();
    }
    assert_eq!(live.actor(), Some(0));
    assert_eq!(live.board.len(), 3);
    // Deliberately reuse the original actor cards for the folded seat.
    let holes = [live.holes[2], live.holes[0], live.holes[1]];
    let study = Hand::from_study(stacks, 0, STAKES, 0, live.holes[1], &live.board, &line).unwrap();
    let sample = |h: &Hand| {
        h.sample_public(&holes, &mut StdRng::seed_from_u64(111))
            .unwrap()
    };
    let expected = sample(&live);
    let mut stripped = live.clone();
    // Reading even one original holding or deck entry would now fail.
    stripped.holes.clear();
    stripped.deck.clear();
    stripped.log.push("private sentinel".into());
    for source in [&study, &stripped, &expected] {
        let result = sample(source);
        assert_eq!(result.holes, holes);
        assert_eq!(result.deck, expected.deck);
        assert_eq!(result.board, live.board);
        assert_eq!(result.view(0)["legal"], live.view(0)["legal"]);
        assert_eq!(result.view(0)["pot"], live.view(0)["pot"]);
        assert_eq!(result.stacks(), live.stacks());
        assert_eq!(result.decision(0).unwrap().hole, holes[0]);
        assert_eq!(result.decision(0).unwrap().board, live.board);
        assert!(result.history.is_none() && result.observations().is_none());
        assert!(result.log.is_empty() && result.events.is_empty());
        let mut cards = result.deck;
        cards.extend(result.board);
        cards.extend(result.holes.into_iter().flatten());
        cards.sort_unstable();
        assert_eq!(cards, (0..52).collect::<Vec<_>>());
    }
    let mut trial = expected;
    trial.act(0, "all_in", 0).unwrap();
    trial.act(2, "call", 0).unwrap();
    assert_eq!(trial.board.len(), 5);
    assert!(trial.board.starts_with(&live.board));
    assert_eq!(trial.stacks().iter().sum::<u64>() + trial.rake, 240);
    assert!(trial.replay(0).is_empty());
    assert_eq!(live.actor(), Some(0));
    assert_eq!(live.decision(0).unwrap().hole, holes[1]);
}

#[test]
fn conflicting_hands_and_nondecisions_are_rejected_before_randomness() {
    let h = river();
    let mut rng = StdRng::seed_from_u64(9);
    let mut before = rng.clone();
    for invalid in [
        vec![],
        vec![[0, 1]],
        vec![[0, 1], [2, 3], [4, 5]],
        vec![[3, 3], [6, 7]],
        vec![[0, 1], [1, 2]],
        vec![[0, 1], [4, 4]],
        vec![[52, 1], [2, 3]],
        vec![[0, 1], [255, 3]],
        vec![[32, 0], [10, 12]],
        vec![[0, 1], [2, 13]],
    ] {
        assert!(h.sample_public(&invalid, &mut rng).is_err());
    }
    assert_eq!(before.next_u64(), rng.next_u64());
    let holes = [[48, 49], [0, 5]];
    let mut trial = h.sample_public(&holes, &mut rng).unwrap();
    assert_eq!(trial.chips_at(0), Some(54));
    assert_eq!(trial.chips_at(1), Some(24));
    assert_eq!(trial.chips_at(2), None);
    assert_eq!(trial.chips_at(usize::MAX), None);
    trial.act(0, "all_in", 0).unwrap();
    assert_eq!(trial.chips_at(0), Some(0));
    trial.act(1, "call", 0).unwrap();
    // The replacement ace of clubs makes a royal flush. Thirty chips
    // returned and 60 gross less three rake leave the winner with 87.
    assert_eq!(trial.chips_at(0), Some(87));
    assert_eq!(trial.chips_at(1), Some(0));
    assert_eq!(trial.rake, 3);
    assert_eq!(trial.mean_terminal_stack(0, 8, &mut rng).unwrap(), 87.);
    assert!(trial.sample_public(&holes, &mut rng).is_err());
    assert_eq!(h.chips_at(0), Some(54));
}

#[test]
fn only_live_and_read_only_study_hands_can_round_trip_through_room_storage() {
    #[derive(serde::Serialize, serde::Deserialize)]
    struct Saved(#[serde(with = "Hand")] Hand);
    let mut rng = StdRng::seed_from_u64(11);
    let live = Hand::with_stakes_rng(vec![60, 30], 0, STAKES, &mut rng).unwrap();
    for source in [live, river()] {
        let original = source.view(0);
        let study = source.study_only;
        let value = serde_json::to_value(Saved(source)).unwrap();
        assert!(value.get("simulation").is_none());
        assert_eq!(value.get("study_only").is_some(), study);
        let Saved(mut restored) = serde_json::from_value(value).unwrap();
        assert_eq!(restored.view(0), original);
        for trial in [
            restored
                .sample_public(&[[48, 49], [0, 5]], &mut rng)
                .unwrap(),
            restored.sample_for(0, &mut rng).unwrap(),
            restored
                .sample_hypotheses(0, &[None, None], &mut rng)
                .unwrap(),
        ] {
            assert!(serde_json::to_vec(&Saved(trial))
                .unwrap_err()
                .to_string()
                .contains("simulated hand"));
        }
        assert_eq!(restored.act(0, "all_in", 0).is_err(), study);
    }
}
