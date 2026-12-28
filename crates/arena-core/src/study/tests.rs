use super::*;
use rand::{rngs::StdRng, SeedableRng};
use serde_json::json;

const STAKES: Stakes = Stakes {
    sb: 2,
    bb: 5,
    ante: 0,
    rake_bps: 500,
    rake_cap: 6,
};

fn step(seat: usize, action: &str, to: u64) -> StudyAction {
    StudyAction {
        seat,
        action: action.to_owned(),
        to,
    }
}

fn compare(live: &Hand, stacks: &[u64], history: &[StudyAction]) {
    let actor = live.actor().unwrap();
    let info = live.decision(actor).unwrap();
    let restored = Hand::from_study(
        stacks.to_vec(),
        live.button,
        live.stakes,
        actor,
        info.hole,
        info.board,
        history,
    )
    .unwrap();
    assert_eq!(restored.view(actor), live.view(actor));
    assert_eq!(restored.policy_view(actor), live.policy_view(actor));
    assert_eq!(restored.call_odds(actor), live.call_odds(actor));
    let sample = |h: &Hand| h.sample_for(actor, &mut StdRng::seed_from_u64(91)).unwrap();
    let (a, b) = (sample(live), sample(&restored));
    // Identical rollout, including the undealt deck, despite different hidden cards.
    assert_eq!(a.deck, b.deck);
    assert_eq!(a.holes, b.holes);
    let (x, y) = (a.observations().unwrap(), b.observations().unwrap());
    assert_eq!(x.len(), history.len());
    assert_eq!(x.len(), y.len());
    for (live, restored) in x.iter().zip(y.iter()) {
        assert_eq!(live.seats, restored.seats);
        assert_eq!(live.full_raise, restored.full_raise);
        assert_eq!(live.can_jam, restored.can_jam);
        assert_eq!(live.raises_before, restored.raises_before);
        assert_eq!(live.board_len, restored.board_len);
        assert_eq!(live.call, restored.call);
        assert_eq!(live.pot, restored.pot);
        assert_eq!(live.seat, restored.seat);
        assert_eq!(live.action, restored.action);
        assert_eq!(live.to, restored.to);
    }
}

#[test]
fn historical_prices_match_live_calls_after_short_antes_and_prior_all_ins() {
    #[derive(serde::Serialize, serde::Deserialize)]
    struct Saved(#[serde(with = "Hand")] Hand);

    let mut rng = StdRng::seed_from_u64(459);
    let stacks = vec![1002, 32, 102, 12, 1];
    let stakes = Stakes { ante: 2, ..STAKES };
    for response in ["call", "fold"] {
        let mut live = Hand::with_stakes_rng(stacks.clone(), 0, stakes, &mut rng).unwrap();
        let history = [
            step(3, "all_in", 0),
            step(0, "call", 0),
            step(1, "call", 0),
            step(2, "call", 0),
            step(1, "check", 0),
            step(2, "check", 0),
            step(0, "raise_to", 400),
            step(1, response, 0),
        ];
        let mut odds = Vec::new();
        for m in &history {
            odds.push(live.call_odds(m.seat).unwrap());
            live.act(m.seat, &m.action, m.to).unwrap();
        }
        // Flop starts at 49 (4 x 12 plus a one-chip short ante). Only
        // 20 of the 400-chip bet is matched by seat 1's remaining stack.
        assert_eq!(odds.last(), Some(&(20. / 89.)));
        let info = live.decision(2).unwrap();
        let study = Hand::from_study(
            stacks.clone(),
            0,
            stakes,
            2,
            info.hole,
            info.board,
            &history,
        )
        .unwrap();
        let Saved(loaded) = serde_json::from_value(json!(Saved(live.clone()))).unwrap();
        for source in [&live, &loaded, &study] {
            let once = source.sample_for(2, &mut rng).unwrap();
            let twice = once.sample_for(2, &mut rng).unwrap();
            for snapshot in [source, &once, &twice] {
                let line = snapshot.observations().unwrap();
                assert_eq!(line.len(), odds.len());
                for (o, expected) in line.iter().zip(&odds) {
                    assert_eq!(o.call as f64 / o.contestable_after_call() as f64, *expected);
                }
                let short = line.last().unwrap();
                assert_eq!(short.pot, 449);
                assert_eq!(short.contestable_after_call(), 89);
            }
        }
    }
}

#[test]
fn every_decision_and_sample_matches_live_multistreet_play() {
    let stacks = vec![111, 150, 81, 123];
    let mut live = Hand::with_stakes_rng(
        stacks.clone(),
        2,
        Stakes { ante: 1, ..STAKES },
        &mut StdRng::seed_from_u64(14),
    )
    .unwrap();
    let line = [
        step(1, "raise_to", 15),
        step(2, "fold", 0),
        step(3, "call", 0),
        step(0, "call", 0),
        step(3, "check", 0),
        step(0, "raise_to", 11),
        step(1, "call", 0),
        step(3, "raise_to", 34),
        step(0, "fold", 0),
        step(1, "call", 0),
        step(3, "check", 0),
        step(1, "check", 0),
        step(3, "raise_to", 17),
        step(1, "call", 0),
    ];
    for (index, action) in line.iter().enumerate() {
        compare(&live, &stacks, &line[..index]);
        live.act(action.seat, &action.action, action.to).unwrap();
    }
    assert!(live.actor().is_none());
    let frames = live.replay(1);
    assert!(frames.len() > line.len());
    for frame in frames {
        assert_eq!(frame["rake_bps"], 500);
        assert_eq!(frame["rake_cap"], 6);
        assert_eq!(
            frame["rake"],
            if frame["street"] == "finished" { 6 } else { 0 }
        );
    }
}

#[test]
fn short_blinds_antes_and_dry_side_pot_keep_the_true_call_price() {
    let hand = Hand::from_study(
        vec![100, 4],
        0,
        Stakes { ante: 1, ..STAKES },
        0,
        [0, 51],
        &[],
        &[],
    )
    .unwrap();
    let choice = hand.decision(0).unwrap();
    assert_eq!(
        (choice.pot, choice.stack, choice.bet, choice.call),
        (7, 97, 2, 1)
    );
    assert!(!choice.all_in && choice.full_raise.is_none());
    assert_eq!(hand.call_odds(0), Some(1.0 / 8.0));

    // One player cannot cover the ante and another posts a short BB.
    // Two active players still owe the full nominal blind, excluding ante.
    let hand = Hand::from_study(
        vec![120, 2, 5, 60],
        0,
        Stakes { ante: 3, ..STAKES },
        3,
        [51, 50],
        &[6, 9, 10],
        &[step(3, "call", 0), step(0, "call", 0)],
    )
    .unwrap();
    assert_eq!(hand.stacks(), [112, 0, 0, 52]);
    assert_eq!(hand.observations().unwrap()[0].call, 5);
    let view = hand.view(3);
    assert_eq!(view["pot"], 23);
    assert_eq!(view["events"][1]["amount"], 2);
    assert_eq!(view["events"][4]["kind"], "big_blind");
    assert_eq!(view["events"][4]["amount"], 2);
    assert_eq!(view["events"][7]["kind"], "collect");
    assert_eq!(view["events"][7]["amount"], 12);
}

#[test]
fn sample_preserves_side_pot_eligibility_and_one_rake_cap() {
    let hand = Hand::from_study(
        vec![20, 60, 100],
        0,
        STAKES,
        2,
        [40, 41],
        &[0, 13, 22, 31, 36],
        &[
            step(0, "all_in", 0),
            step(1, "call", 0),
            step(2, "call", 0),
            step(1, "check", 0),
            step(2, "check", 0),
            step(1, "check", 0),
            step(2, "check", 0),
            step(1, "raise_to", 40),
        ],
    )
    .unwrap();
    assert_eq!(hand.stacks(), [0, 0, 80]);
    assert_eq!(hand.call_odds(2), Some(40.0 / 140.0));
    assert_eq!(hand.observations().unwrap()[0].action, "raise_to");
    let mut branch = hand
        .sample_hypotheses(
            2,
            &[Some([48, 49]), Some([44, 45]), None],
            &mut StdRng::seed_from_u64(7),
        )
        .unwrap();
    assert!(branch.act(2, "all_in", 0).is_err());
    branch.act(2, "call", 0).unwrap();
    // AA wins the 60-chip main pot. KK wins the 80-chip side pot.
    // 5% of 140 would be 7 but one 6-chip cap covers both pots.
    assert_eq!(branch.rake, 6);
    assert_eq!(branch.payouts, [57, 77, 0]);
    assert_eq!(branch.stacks(), [57, 77, 40]);
}

#[test]
fn short_raise_to_is_a_real_jam_only_at_the_exact_cap() {
    let replay = |first, second| {
        Hand::from_study(
            vec![55, 100, second, 100],
            0,
            STAKES,
            3,
            [1, 2],
            &[],
            &[
                step(3, "raise_to", 40),
                step(0, "raise_to", first),
                step(1, "call", 0),
                step(2, "raise_to", second),
            ],
        )
    };
    for value in [54, 56, u64::MAX] {
        assert!(replay(value, 60).is_err());
    }
    // Increase from 5 to 40. Two short all-ins must add at least 35 to reopen.
    let blocked = replay(55, 74).unwrap();
    assert!(!blocked.decision(3).unwrap().all_in);
    assert_eq!(blocked.view(3)["events"][3]["all_in"], true);
    let reopened = replay(55, 75).unwrap();
    assert!(reopened.decision(3).unwrap().all_in);
    let flop = |to| {
        Hand::from_study(
            vec![40, 7, 60],
            0,
            STAKES,
            2,
            [1, 2],
            &[6, 9, 10],
            &[
                step(0, "call", 0),
                step(1, "call", 0),
                step(2, "check", 0),
                step(1, "raise_to", to),
            ],
        )
    };
    assert!(flop(1).is_err());
    assert_eq!(flop(2).unwrap().decision(2).unwrap().call, 2);
    // An all-in call at the current price cannot be presented as a raise.
    for action in [step(0, "raise_to", 5), step(0, "all_in", 0)] {
        let legal = action.action == "all_in";
        let result = Hand::from_study(vec![5, 30, 40], 0, STAKES, 1, [1, 2], &[], &[action]);
        assert_eq!(result.is_ok(), legal);
    }
}

#[test]
fn only_the_actor_can_see_cards_and_only_a_sample_can_continue() {
    #[derive(serde::Serialize, serde::Deserialize)]
    struct Saved(#[serde(with = "Hand")] Hand);

    let live = Saved(Hand::new(vec![100; 9], 8, 2, 5).unwrap());
    assert!(json!(live).get("study_only").is_none());
    let ordinary: Saved = serde_json::from_value(json!(live)).unwrap();
    assert!(!ordinary.0.study_only);
    let study = Hand::from_study(vec![100; 9], 8, STAKES, 2, [51, 50], &[], &[]).unwrap();
    let restored: Saved = serde_json::from_value(json!(Saved(study.clone()))).unwrap();
    for mut root in [study, restored.0] {
        let snapshot = root.view(2);
        assert_eq!(root.decision(2).unwrap().hole, [51, 50]);
        for viewer in (0..9).filter(|&v| v != 2) {
            assert_eq!(root.view(viewer), root.view(usize::MAX));
            assert_eq!(
                root.policy_view(viewer)["seats"][viewer]["cards"],
                json!([])
            );
            assert!(root.decision(viewer).is_none());
            assert!(root
                .sample_for(viewer, &mut StdRng::seed_from_u64(3))
                .is_err());
        }
        assert!(root.act(2, "call", 0).is_err());
        assert_eq!(snapshot, root.view(2));
        let mut sample = root.sample_for(2, &mut StdRng::seed_from_u64(3)).unwrap();
        sample.act(2, "call", 0).unwrap();
        assert_eq!(sample.actor(), Some(3));
    }
}

#[test]
fn rejects_invalid_cards_private_future_data_and_tampered_histories() {
    let replay = |viewer, hole, board: &[u8], history: &[StudyAction]| {
        Hand::from_study(vec![100; 2], 0, STAKES, viewer, hole, board, history)
    };
    let history = [step(0, "call", 0), step(1, "check", 0)];
    let hole = [10, 11];
    let board = [2, 5, 7];
    assert!(replay(1, hole, &board, &history).is_ok());
    for cards in [[1, 1], [52, 1], [1, 255], [1, 5]] {
        assert!(replay(1, cards, &board, &history).is_err());
    }
    for cards in [
        &[][..],
        &[1],
        &[1, 2],
        &[1, 1, 3],
        &[1, 2, 52],
        &[1, 2, 10],
        &[2, 5, 7, 8],
        &[2, 5, 7, 8, 9],
        &[2, 5, 7, 8, 9, 12],
    ] {
        assert!(replay(1, hole, cards, &history).is_err());
    }
    for actor in [0, 2, usize::MAX] {
        assert!(replay(actor, hole, &board, &history).is_err());
    }
    for bad in [
        step(1, "call", 0),
        step(usize::MAX, "call", 0),
        step(0, "call", 3),
        step(0, "all_in", 100),
        step(0, "check", 0),
        step(0, "raise_to", 9),
        step(0, "raise_to", 101),
        step(0, "bet", 0),
        step(0, "small_blind", 0),
    ] {
        assert!(replay(1, hole, &[], &[bad]).is_err());
    }
    assert!(replay(1, hole, &[], &[step(0, "fold", 0)]).is_err());
    assert!(replay(0, hole, &[], &[step(0, "fold", 0), step(1, "call", 0)]).is_err());
    assert!(replay(
        0,
        hole,
        &[2, 5, 7, 8, 9],
        &[step(0, "all_in", 0), step(1, "call", 0)]
    )
    .is_err());
    let start =
        |stacks, button, stakes| Hand::from_study(stacks, button, stakes, 0, hole, &[], &[]);
    assert!(start(vec![1, 2], 0, STAKES).is_err());
    assert!(start(vec![100; 10], 0, STAKES).is_err());
    assert!(start(vec![100; 2], usize::MAX, STAKES).is_err());
    assert!(start(
        vec![100; 2],
        0,
        Stakes {
            rake_cap: 0,
            ..STAKES
        }
    )
    .is_err());
    assert!(start(vec![u64::MAX, 100], 0, STAKES).is_err());
}

#[test]
fn at_most_256_legal_actions() {
    let line: Vec<_> = (0..257)
        .map(|i| step(i % 2, "raise_to", 10 + i as u64 * 5))
        .collect();
    let replay = |n| Hand::from_study(vec![10_000; 2], 0, STAKES, n % 2, [9, 5], &[], &line[..n]);
    assert_eq!(replay(256).unwrap().observations().unwrap().len(), 256);
    assert!(replay(257).is_err());
}
