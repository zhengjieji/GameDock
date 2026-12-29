use super::*;
use rand::{rngs::StdRng, Rng, SeedableRng};

#[test]
fn reused_branches_match_independent_clones_across_deals_and_seat_counts() {
    let mut buf = RolloutBuffer::default();
    let mut rng = StdRng::seed_from_u64(4142);
    for n in [9, 2, 3, 6, 9, 2] {
        let mut h = Hand::with_rng(
            (0..n).map(|i| 40 + 13 * i as u64).collect(),
            n - 1,
            2,
            5,
            &mut rng,
        )
        .unwrap();
        assert!(buf.reset(&h).is_err());
        assert_eq!(h.stack_at(n), None);
        while let Some(actor) = h.actor() {
            let sample = h.sample_for(actor, &mut rng).unwrap();
            for jam in [true, false] {
                let mut fresh = sample.clone();
                let reused = buf.reset(&sample).unwrap();
                while let Some(i) = fresh.actor() {
                    assert_eq!(reused.actor(), Some(i));
                    assert_eq!(reused.policy_view(i), fresh.policy_view(i));
                    assert_eq!(reused.deck, fresh.deck);
                    assert_eq!(reused.holes, fresh.holes);
                    let opt = fresh.options(i);
                    let action = if jam && opt.all_in {
                        "all_in"
                    } else if opt.call > 0 {
                        "call"
                    } else {
                        "check"
                    };
                    reused.act(i, action, 0).unwrap();
                    fresh.act(i, action, 0).unwrap();
                }
                assert_eq!(reused.actor(), None);
                assert_eq!(reused.stacks(), fresh.stacks());
                assert_eq!(reused.payouts, fresh.payouts);
                assert_eq!(reused.locked_board, fresh.locked_board);
                assert_eq!(reused.rake, fresh.rake);
            }
            let action = if h.options(actor).call > 0 {
                "call"
            } else {
                "check"
            };
            h.act(actor, action, 0).unwrap();
        }
    }
}

#[test]
fn showdown_lock_survives_restore_and_never_leaks_into_earlier_frames() {
    #[derive(Serialize, Deserialize)]
    struct Stored(#[serde(with = "Hand")] Hand);
    for count in [0, 3, 4, 5] {
        let mut h = Hand::new(vec![200; 2], 0, 1, 2).unwrap();
        while h.board.len() < count {
            let a = if h.options(h.actor().unwrap()).call == 0 {
                "check"
            } else {
                "call"
            };
            play(&mut h, a, 0);
        }
        play(&mut h, "all_in", 0);
        assert!(h.view(0).get("locked_board").is_none());
        if count == 0 {
            let mut uncontested = h.clone();
            play(&mut uncontested, "fold", 0);
            assert!(uncontested.view(1).get("locked_board").is_none());
        }
        play(&mut h, "call", 0);
        let saved = serde_json::to_vec(&Stored(h.clone())).unwrap();
        let Stored(restored) = serde_json::from_slice(&saved).unwrap();
        for hand in [h, restored] {
            assert_eq!(hand.view(usize::MAX)["locked_board"], count);
            let mut replay = hand.replay(1);
            assert_eq!(replay.pop().unwrap()["locked_board"], count);
            assert!(replay.iter().all(|f| f.get("locked_board").is_none()));
        }
    }
}

#[test]
fn showdown_lock_distinguishes_forced_posts_checks_and_legacy_without_history() {
    let mut posts = Hand::new(vec![1, 2], 0, 1, 2).unwrap();
    assert_eq!(posts.view(0)["locked_board"], 0);
    posts.events.clear();
    assert!(posts.view(0).get("locked_board").is_none());
    let mut h = Hand::new(vec![100; 2], 0, 1, 2).unwrap();
    play(&mut h, "call", 0);
    while h.actor().is_some() {
        play(&mut h, "check", 0);
    }
    assert_eq!(h.view(0)["locked_board"], 5);
}

#[test]
fn rejected_holdings_never_duplicate_cards_or_reveal_the_real_deal() {
    let mut rng = StdRng::seed_from_u64(9057);
    let mut table = Hand::with_rng(vec![200; 9], 0, 2, 5, &mut rng).unwrap();
    table.act(table.actor().unwrap(), "raise_to", 20).unwrap();
    let actor = table.actor().unwrap();
    let shadow = table.sample_for(actor, &mut rng).unwrap();
    let original = table.holes[actor];
    let mut previous = None;
    for source in [table, shadow] {
        let mut paid_raises = 0;
        let branch = source
            .sample_with(
                actor,
                &mut StdRng::seed_from_u64(83),
                |_, acted, bet, paid| {
                    if acted && bet == 20 && paid == 20 {
                        paid_raises += 1
                    }
                    false
                },
            )
            .unwrap();
        assert_eq!(paid_raises, 24);
        assert_eq!(branch.holes[actor], original);
        let mut cards = branch.deck.clone();
        cards.extend(branch.holes.iter().flatten().copied());
        cards.sort_unstable();
        assert_eq!(cards, (0..52).collect::<Vec<u8>>());
        let outcome = (branch.holes, branch.deck);
        if let Some(ref other) = previous {
            assert_eq!(&outcome, other)
        }
        previous = Some(outcome);
    }
}

fn play(hand: &mut Hand, action: &str, to: u64) {
    hand.act(hand.actor().unwrap(), action, to).unwrap();
}

#[test]
fn limps_leave_one_big_blind_option_at_every_table_size() {
    // A forced blind is not a voluntary action. Once everyone has acted,
    // equal bets close the street even if the same seat will open the flop.
    let mut rng = StdRng::seed_from_u64(407);
    for n in 2..=9 {
        for button in 0..n {
            for sb in [5, 10] {
                let stakes = Stakes {
                    sb,
                    bb: 10,
                    ante: 2,
                    ..Stakes::default()
                };
                let mut h = Hand::with_stakes_rng(vec![102; n], button, stakes, &mut rng).unwrap();
                let small = if n == 2 { button } else { (button + 1) % n };
                let big = (small + 1) % n;
                for offset in 1..n {
                    let seat = (big + offset) % n;
                    let owed = if seat == small { 10 - sb } else { 10 };
                    let legal = h.decision(seat).unwrap();
                    assert_eq!(legal.call, owed);
                    h.act(seat, if owed == 0 { "check" } else { "call" }, 0)
                        .unwrap();
                    assert!(h.decision(seat).is_none());
                    assert!(h.act(seat, "raise_to", 20).is_err());
                }
                let before = h.view(big);
                assert_eq!(before["street"], "preflop");
                assert_eq!(before["legal"]["call_add"], 0);
                assert_eq!(before["legal"]["min_raise_to"], 20);
                assert!(h.act(big, "call", 0).is_err());
                assert!(h.act(big, "raise_to", 19).is_err());
                assert_eq!(h.view(big), before);

                let mut raised = h.clone();
                raised.act(big, "raise_to", 25).unwrap();
                let next = (big + 1) % n;
                let reply = raised.decision(next).unwrap();
                assert_eq!((reply.call, reply.full_raise), (15, Some((40, 100))));
                assert!(raised.act(next, "raise_to", 39).is_err());
                raised.act(next, "raise_to", 40).unwrap();

                h.act(big, "check", 0).unwrap();
                let opener = (button + 1) % n;
                let flop = h.decision(opener).unwrap();
                assert_eq!(flop.board.len(), 3);
                assert_eq!(flop.pot, 12 * n as u64);
                assert_eq!(
                    (flop.bet, flop.call, flop.full_raise),
                    (0, 0, Some((10, 90)))
                );
            }
        }
    }
}

#[test]
fn last_call_can_start_a_new_street_with_the_same_actor_but_never_a_reraise() {
    let mut h = Hand::new(vec![200; 2], 0, 5, 10).unwrap();
    h.act(0, "raise_to", 40).unwrap();
    assert_eq!(h.decision(1).unwrap().full_raise, Some((70, 200)));
    h.act(1, "call", 0).unwrap();
    let flop = h.view(1);
    assert_eq!(flop["street"], "flop");
    assert_eq!(flop["legal"]["call_add"], 0);
    assert_eq!(flop["legal"]["min_raise_to"], 10);
    assert_eq!(flop["pot"], 80);
    assert!(flop["seats"]
        .as_array()
        .unwrap()
        .iter()
        .all(|s| s["bet"] == 0));
    assert!(h.view(0)["legal"].is_null());
    h.act(1, "raise_to", 10).unwrap();
    assert!(matches!(h.events.last().unwrap().kind, Kind::Bet));
    h.act(0, "call", 0).unwrap();
    assert_eq!(h.view(1)["street"], "turn");
    for board_len in [4, 5] {
        assert_eq!(h.board.len(), board_len);
        h.act(1, "check", 0).unwrap();
        h.act(0, "raise_to", 15).unwrap();
        h.act(1, "call", 0).unwrap();
    }
    assert_eq!(h.actor(), None);
    assert!(h.act(1, "raise_to", 15).is_err());
    let replay = h.replay(1);
    let boundary = replay
        .windows(2)
        .find(|w| w[0]["street"] == "preflop" && w[1]["street"] == "flop")
        .unwrap();
    assert!(boundary[0]["actor"].is_null() && boundary[0]["legal"].is_null());
    assert_eq!(boundary[1]["actor"], 1);
    assert_eq!(boundary[1]["legal"], flop["legal"]);
}

#[test]
fn short_flop_bets_reopen_for_a_checker_only_at_one_full_blind() {
    for second in [9, 10] {
        let mut h = Hand::new(vec![100, 100, 16, 100, 10 + second], 0, 5, 10).unwrap();
        for seat in [3, 4, 0, 1] {
            h.act(seat, "call", 0).unwrap();
        }
        h.act(2, "check", 0).unwrap();
        h.act(1, "check", 0).unwrap();
        h.act(2, "all_in", 0).unwrap(); // six on the flop
        let reply = h.decision(3).unwrap();
        assert_eq!((reply.call, reply.full_raise), (6, Some((16, 90))));
        assert!(h.act(3, "raise_to", 10).is_err());
        h.act(3, "call", 0).unwrap();
        h.act(4, "all_in", 0).unwrap();
        h.act(0, "fold", 0).unwrap();
        let opt = h.decision(1).unwrap();
        assert_eq!(opt.call, second);
        assert_eq!(opt.full_raise, (second == 10).then_some((20, 90)));
        if second == 9 {
            assert!(h.act(1, "raise_to", 19).is_err());
            assert!(h.act(1, "all_in", 0).is_err());
        } else {
            let mut raised = h.clone();
            raised.act(1, "raise_to", 20).unwrap();
            assert_eq!(raised.decision(3).unwrap().full_raise, Some((30, 90)));
        }
        h.act(1, "call", 0).unwrap();
        // The intermediate caller is only facing the last three or four.
        let before = h.view(3);
        assert_eq!(before["legal"]["call_add"], second - 6);
        assert!(before["legal"]["min_raise_to"].is_null());
        assert_eq!(before["legal"]["all_in"], false);
        assert!(h.act(3, "raise_to", second + 10).is_err());
        assert!(h.act(3, "all_in", 0).is_err());
        assert_eq!(h.view(3), before);
        h.act(3, "call", 0).unwrap();
        assert_eq!(h.view(1)["street"], "turn");
        assert_eq!(h.actor(), Some(1));
    }
}

#[test]
fn folds_leave_no_side_betting_against_a_short_blind() {
    let mut h = Hand::new(vec![100, 100, 7, 100], 0, 5, 10).unwrap();
    assert_eq!(h.decision(3).unwrap().call, 10);
    h.act(3, "fold", 0).unwrap();
    let btn = h.decision(0).unwrap();
    assert_eq!((btn.call, btn.full_raise), (10, Some((20, 100))));
    h.act(0, "fold", 0).unwrap();
    let last = h.decision(1).unwrap();
    assert_eq!((last.call, last.full_raise, last.all_in), (2, None, false));
    assert!(h.act(1, "raise_to", 20).is_err());
    assert!(h.act(1, "all_in", 0).is_err());
    h.act(1, "call", 0).unwrap();
    assert_eq!(h.actor(), None);
    assert_eq!(h.view(1)["pot"], 14);
    assert_eq!(h.board.len(), 5);

    let mut walk = Hand::new(vec![100; 4], 0, 5, 10).unwrap();
    for seat in [3, 0, 1] {
        walk.act(seat, "fold", 0).unwrap();
    }
    assert_eq!(walk.actor(), None);
    assert!(walk.board.is_empty());
    assert_eq!(walk.stacks(), [100, 95, 105, 100]);
    assert!(walk.act(2, "raise_to", 20).is_err());
}

#[test]
fn repeatable_practice_deal_and_no_reused_cards() {
    let deal = || Hand::with_rng(vec![100; 9], 2, 1, 2, &mut StdRng::seed_from_u64(9)).unwrap();
    let mut first = deal();
    let mut replay = deal();
    while let Some(i) = first.actor() {
        assert_eq!(first.view(i), replay.view(i));
        let action = if first.options(i).call == 0 {
            "check"
        } else {
            "call"
        };
        first.act(i, action, 0).unwrap();
        replay.act(i, action, 0).unwrap();
    }
    assert_eq!(first.view(0), replay.view(0));
    let mut cards = first.board.clone();
    for pair in &first.holes {
        cards.extend(*pair);
    }
    cards.sort_unstable();
    cards.dedup();
    assert_eq!(cards.len(), 23);
}

#[test]
fn invalid_settings_are_rejected() {
    assert!(Hand::new(vec![1], 0, 1, 2).is_err());
    assert!(Hand::new(vec![1; 10], 0, 1, 2).is_err());
    assert!(Hand::new(vec![100, 0], 0, 1, 2).is_err());
    assert!(Hand::new(vec![100, 200], 2, 1, 2).is_err());
    assert!(Hand::new(vec![100, 200], 1, 3, 2).is_err());
    assert!(Hand::new(vec![u64::MAX, 200], 1, 1, 2).is_err());
}

#[test]
fn heads_up_btn_posts_sb_and_acts_first_only_preflop() {
    let mut h = Hand::new(vec![100; 2], 1, 2, 5).unwrap();
    assert_eq!(h.actor(), Some(1));
    assert_eq!(h.stacks(), [95, 98]);
    let snapshot = h.view(1);
    assert_eq!(snapshot["legal"]["call_add"], 3);
    assert_eq!(snapshot["legal"]["min_raise_to"], 10);
    assert_eq!(snapshot["pot"], 7);
    assert_eq!(snapshot["seats"][0]["cards"], json!([]));
    assert_eq!(snapshot["seats"][1]["cards"].as_array().unwrap().len(), 2);
    assert!(h.view(0)["legal"].is_null());
    assert!(h.act(0, "check", 0).is_err());
    assert!(h.act(1, "check", 0).is_err());
    assert!(h.act(1, "raise_to", 9).is_err());
    assert!(h.act(1, "raise_to", 101).is_err());
    assert_eq!(h.view(1), snapshot);
    play(&mut h, "call", 0);
    assert_eq!(h.actor(), Some(0));
    play(&mut h, "check", 0);
    for n in 3..=5 {
        assert_eq!(h.board.len(), n);
        assert_eq!(h.actor(), Some(0));
        assert_eq!(h.view(0)["legal"]["min_raise_to"], 5);
        play(&mut h, "check", 0);
        play(&mut h, "check", 0);
    }
    assert_eq!(h.actor(), None);
    assert_eq!(h.view(0)["street"], "finished");
    assert_eq!(h.view(0)["seats"][1]["cards"].as_array().unwrap().len(), 2);
    assert!(h.act(0, "check", 0).is_err());
}

#[test]
fn fold_hides_both_hands_and_refunds_unmatched_raise() {
    let mut h = Hand::new(vec![100, 100], 0, 1, 2).unwrap();
    play(&mut h, "raise_to", 70);
    play(&mut h, "fold", 0);
    assert_eq!(h.actor(), None);
    assert_eq!(h.stacks(), [102, 98]);
    assert_eq!(h.payouts, [4, 0]);
    let v = h.view(usize::MAX);
    assert_eq!(v["pot"], 4);
    assert_eq!(v["seats"][0]["cards"], json!([]));
    assert_eq!(v["seats"][1]["cards"], json!([]));
}

#[test]
fn short_blind_all_in_needs_only_matching_opponent_chips() {
    let mut h = Hand::new(vec![100, 3], 0, 2, 5).unwrap();
    let v = h.view(0);
    assert_eq!(v["legal"]["call_add"], 1);
    assert_eq!(v["legal"]["all_in"], false);
    assert!(v["legal"]["min_raise_to"].is_null());
    play(&mut h, "call", 0);
    assert_eq!(h.actor(), None);
    assert_eq!(h.view(0)["pot"], 6);
    assert_eq!(h.board.len(), 5);
    let h = Hand::new(vec![1, 2], 0, 5, 10).unwrap();
    assert_eq!(h.actor(), None);
    assert_eq!(h.view(0)["pot"], 2);
    assert_eq!(h.stacks().iter().sum::<u64>(), 3);
}

#[test]
fn short_raise_reopens_only_after_a_full_cumulative_increase() {
    // Four-handed. Seat 3 opens to 40 over 10. Seat 0 makes a short
    // all-in to 55. Seat 1 calls. Seat 2 makes another short all-in.
    for cap in [60, 70] {
        let mut h = Hand::new(vec![55, 100, cap, 100], 0, 5, 10).unwrap();
        assert_eq!(h.actor(), Some(3));
        play(&mut h, "raise_to", 40);
        assert!(h.options(0).full_raise.is_none());
        play(&mut h, "all_in", 0);
        assert_eq!(h.options(1).full_raise, Some((85, 100)));
        play(&mut h, "call", 0);
        play(&mut h, "all_in", 0);
        assert_eq!(h.actor(), Some(3));
        if cap == 60 {
            assert!(!h.options(3).all_in);
            assert!(h.act(3, "raise_to", 90).is_err());
            assert!(h.act(3, "all_in", 0).is_err());
        } else {
            assert!(h.options(3).all_in);
            assert_eq!(h.options(3).full_raise, Some((100, 100)));
        }
        play(&mut h, "call", 0);
        assert_eq!(h.actor(), Some(1));
        assert!(!h.options(1).all_in);
        play(&mut h, "call", 0);
        assert_eq!(h.view(1)["street"], "flop");
    }
}

// Deal the specified cards, with burns, for a reproducible test showdown.
fn rig(h: &mut Hand, holes: &[[u8; 2]], board: [u8; 5]) {
    h.holes.copy_from_slice(holes);
    let mut spare = (0..52).filter(|c| !board.contains(c) && !holes.iter().any(|p| p.contains(c)));
    let [a, b, c, d, e] = board;
    h.deck = vec![
        e,
        spare.next().unwrap(),
        d,
        spare.next().unwrap(),
        c,
        b,
        a,
        spare.next().unwrap(),
    ];
}

#[test]
fn separate_winners_for_main_side_and_refund() {
    let mut h = Hand::new(vec![20, 60, 100], 0, 1, 2).unwrap();
    // AA vs KK vs QQ on 2c 5d 7h 9s Jc.
    rig(&mut h, &[[48, 49], [44, 45], [40, 41]], [0, 13, 22, 31, 36]);
    play(&mut h, "all_in", 0);
    play(&mut h, "all_in", 0);
    // No opponents remain able to bet.
    assert!(h.act(2, "all_in", 0).is_err());
    play(&mut h, "call", 0);
    assert_eq!(h.actor(), None);
    assert_eq!(h.stacks(), [60, 80, 40]);
    assert_eq!(h.payouts, [60, 80, 0]);
    // Reverse order. The largest stack now gets its 40-chip overbet back.
    let mut h = Hand::new(vec![100, 60, 20], 0, 1, 2).unwrap();
    rig(&mut h, &[[40, 41], [44, 45], [48, 49]], [0, 13, 22, 31, 36]);
    for _ in 0..3 {
        play(&mut h, "all_in", 0);
    }
    assert_eq!(h.stacks(), [40, 80, 60]);
    assert_eq!(h.payouts, [0, 80, 60]);
    assert_eq!(h.view(0)["pot"], 140);
}

#[test]
fn dead_chips_tie_and_odd_chip_left_of_button() {
    let mut h = Hand::new(vec![100; 3], 0, 1, 2).unwrap();
    rig(&mut h, &[[0, 1], [4, 5], [8, 9]], [35, 39, 43, 47, 51]); // board royal flush
    play(&mut h, "call", 0);
    play(&mut h, "fold", 0);
    while h.actor().is_some() {
        play(&mut h, "check", 0);
    }
    assert_eq!(h.payouts, [2, 0, 3]);
    assert_eq!(h.view(0)["seats"][1]["cards"], json!([]));
    let final_state = h.view(usize::MAX);
    let events = final_state["events"].as_array().unwrap();
    let split = &events[events.len() - 2..];
    assert_eq!(split[0]["kind"], "payout");
    assert_eq!(split[0]["seat"], 2);
    assert_eq!(split[0]["amount"], 3);
    assert_eq!(split[1]["seat"], 0);
    assert_eq!(split[1]["amount"], 2);
    assert_eq!(split[0]["pot_index"], 0);
    assert_eq!(split[1]["pot_index"], 0);
    for seat in [0, 2] {
        assert_eq!(
            final_state["seats"][seat]["rank"],
            json!([8, 14, 0, 0, 0, 0])
        );
    }
    assert!(final_state["seats"][1].get("rank").is_none());
}

#[test]
fn antes_are_dead_even_when_short_and_unmatched_chips_return() {
    let stakes = Stakes {
        sb: 1,
        bb: 2,
        ante: 5,
        ..Default::default()
    };
    let mut h = Hand::with_stakes(vec![100; 2], 0, stakes).unwrap();
    let v = h.view(0);
    assert_eq!(v["pot"], 13);
    assert_eq!(v["seats"][0]["paid"], 6);
    assert_eq!(v["seats"][0]["bet"], 1);
    assert_eq!(v["legal"]["call_add"], 1);
    assert_eq!(v["legal"]["min_raise_to"], 4);
    assert_eq!(v["legal"]["max_raise_to"], 95);
    play(&mut h, "fold", 0);
    assert_eq!(h.stacks(), [94, 106]);
    assert_eq!(h.payouts, [0, 12]);

    let h = Hand::with_stakes(vec![100, 2], 0, stakes).unwrap();
    assert_eq!(h.actor(), None);
    assert_eq!(h.view(0)["pot"], 4);
    assert_eq!(h.stacks().iter().sum::<u64>(), 102);
    assert_eq!(h.seats[0].paid, 2);
    assert!(h.log.iter().any(|s| s.contains("gets 4 uncalled")));
}

#[test]
fn short_ante_side_pot_and_one_cap_for_whole_hand() {
    let stakes = Stakes {
        sb: 1,
        bb: 2,
        ante: 10,
        rake_bps: 1000,
        rake_cap: 5,
    };
    let mut h = Hand::with_stakes(vec![7, 60, 100], 0, stakes).unwrap();
    rig(&mut h, &[[48, 49], [44, 45], [40, 41]], [0, 13, 22, 31, 36]);
    assert_eq!(h.actor(), Some(1));
    play(&mut h, "all_in", 0);
    play(&mut h, "call", 0);
    // Gross pots 21 and 106. Main contributes 2 and side 3 to a single cap.
    assert_eq!(h.rake, 5);
    assert_eq!(h.payouts, [19, 103, 0]);
    assert_eq!(h.stacks(), [19, 103, 40]);
    assert_eq!(h.view(0)["pot"], 127);
    let events = json!(h.events);
    let awards: Vec<_> = events
        .as_array()
        .unwrap()
        .iter()
        .filter(|e| e.get("pot_index").is_some())
        .map(|e| json!([e["pot_index"], e["kind"], e["seat"], e["amount"]]))
        .collect();
    assert_eq!(
        json!(awards),
        json!([
            [0, "rake", null, 2],
            [0, "payout", 0, 19],
            [1, "rake", null, 3],
            [1, "payout", 1, 103]
        ])
    );
}

#[test]
fn cash_rake_only_after_flop_on_matched_gross() {
    let stakes = Stakes {
        sb: 5,
        bb: 10,
        ante: 0,
        rake_bps: 500,
        rake_cap: 10,
    };
    let mut h = Hand::with_stakes(vec![100; 2], 0, stakes).unwrap();
    play(&mut h, "raise_to", 50);
    play(&mut h, "fold", 0);
    assert_eq!(h.rake, 0);
    assert_eq!(h.stacks(), [110, 90]);
    let mut h = Hand::with_stakes(vec![100; 2], 0, stakes).unwrap();
    play(&mut h, "call", 0);
    play(&mut h, "check", 0);
    play(&mut h, "all_in", 0);
    play(&mut h, "fold", 0);
    assert_eq!(h.rake, 1);
    assert_eq!(h.stacks(), [90, 109]);
    assert_eq!(h.payouts, [0, 19]);
    for (rake_bps, rake_cap) in [(10_001, 1), (500, 0)] {
        assert!(Hand::with_stakes(
            vec![100; 2],
            0,
            Stakes {
                rake_bps,
                rake_cap,
                ..stakes
            }
        )
        .is_err());
    }
}

#[test]
fn replay_redacts_each_street_and_keeps_auto_runout() {
    let mut h = Hand::with_stakes(
        vec![100; 3],
        0,
        Stakes {
            sb: 1,
            bb: 2,
            ante: 2,
            rake_bps: 500,
            rake_cap: 10,
        },
    )
    .unwrap();
    let initial = h.view(0);
    play(&mut h, "fold", 0);
    play(&mut h, "all_in", 0);
    assert!(h.replay(2).is_empty());
    assert!(h.replay(usize::MAX).is_empty());
    play(&mut h, "call", 0);
    let mine = h.replay(0);
    assert_eq!(mine[0], initial);
    let logs: Vec<_> = mine
        .iter()
        .flat_map(|s| s["log"].as_array().unwrap().clone())
        .collect();
    assert_eq!(json!(logs), json!(h.log));
    let events: Vec<_> = mine
        .iter()
        .flat_map(|s| s["events"].as_array().unwrap())
        .collect();
    assert_eq!(json!(events), json!(h.events));
    assert_eq!(mine[3]["events"][0]["kind"], "call");
    assert_eq!(mine[3]["events"][0]["amount"], 96);
    assert_eq!(mine[3]["events"][0]["all_in"], true);
    assert_eq!(mine[4]["events"][0]["kind"], "collect");
    assert_eq!(mine[4]["events"][0]["amount"], 196);
    assert_eq!(mine[4]["events"][1]["kind"], "flop");
    let spectator = h.replay(usize::MAX);
    assert_eq!(
        spectator
            .iter()
            .map(|s| s["board"].as_array().unwrap().len())
            .collect::<Vec<_>>(),
        [0, 0, 0, 0, 3, 4, 5, 5]
    );
    for s in &spectator[..spectator.len() - 1] {
        assert!(s["legal"].is_null());
        assert_eq!(s["rake"], 0);
        assert_eq!(s["payouts"], json!([0, 0, 0]));
        assert!(s["seats"]
            .as_array()
            .unwrap()
            .iter()
            .all(|seat| seat["cards"] == json!([]) && seat.get("rank").is_none()));
    }
    let last = spectator.last().unwrap();
    assert_eq!(last["street"], "finished");
    assert_eq!(last["seats"][0]["cards"], json!([]));
    assert_eq!(last["seats"][1]["cards"].as_array().unwrap().len(), 2);
    assert_eq!(last["rake"], 10);
}

#[test]
fn long_hands_drop_only_the_replay_and_keep_private_settlement() {
    for extra in [0, 4] {
        let mut hand = Hand::new(vec![10000; 2], 0, 1, 2).unwrap();
        // Initial decision, each raise, then settlement after the fold.
        let raises = MAX_REPLAY_FRAMES - 2 + extra;
        for turn in 0..raises {
            play(&mut hand, "raise_to", 4 + turn as u64 * 2);
        }
        let actor = hand.actor().unwrap();
        let current = hand.view(actor);
        assert_eq!(current["replay_limited"], extra > 0);
        assert_eq!(current["legal"]["call_add"], 2);
        assert_eq!(current["log"].as_array().unwrap().len(), raises + 2);
        assert_eq!(current["events"].as_array().unwrap().len(), raises + 2);
        play(&mut hand, "fold", 0);
        let spectator = hand.view(usize::MAX);
        assert_eq!(spectator["replay_limited"], extra > 0);
        assert_eq!(spectator["street"], "finished");
        assert!(spectator["seats"]
            .as_array()
            .unwrap()
            .iter()
            .all(|s| s["cards"] == json!([])));
        assert_eq!(hand.stacks().iter().sum::<u64>(), 20000);
        assert_eq!(hand.stacks()[actor], 10000 - 2 * raises as u64);
        let replay = hand.replay(usize::MAX);
        if extra == 0 {
            assert_eq!(replay.len(), MAX_REPLAY_FRAMES);
            let logs: usize = replay
                .iter()
                .map(|f| f["log"].as_array().unwrap().len())
                .sum();
            assert_eq!(logs, hand.log.len());
            let events: usize = replay
                .iter()
                .map(|f| f["events"].as_array().unwrap().len())
                .sum();
            assert_eq!(events, hand.events.len());
        } else {
            assert!(replay.is_empty());
            assert!(hand.history.is_none());
        }
    }
}

// Follow the same public movements a client sees, including the rare case
// where an uncalled return consumes both a live blind and part of a dead ante.
fn follow_public_chips(h: &Hand, mut stacks: Vec<u64>) {
    let mut bets = vec![0; stacks.len()];
    let mut pot = 0;
    let mut rake = 0;
    let mut awards = vec![0; stacks.len()];
    for event in json!(h.events).as_array().unwrap() {
        let amount = event["amount"].as_u64().unwrap();
        let seat = || event["seat"].as_u64().unwrap() as usize;
        match event["kind"].as_str().unwrap() {
            "ante" => {
                stacks[seat()] -= amount;
                pot += amount;
            }
            "small_blind" | "big_blind" | "bet" | "raise" | "call" | "check" | "fold" => {
                stacks[seat()] -= amount;
                bets[seat()] += amount;
                assert_eq!(event["to"], bets[seat()]);
                assert_eq!(event["all_in"], stacks[seat()] == 0);
            }
            "return" => {
                stacks[seat()] += amount;
                let live = amount.min(bets[seat()]);
                bets[seat()] -= live;
                pot -= amount - live;
                assert_eq!(event["to"], bets[seat()]);
            }
            "collect" => {
                assert_eq!(amount, bets.iter().sum::<u64>());
                pot += amount;
                bets.fill(0);
            }
            "flop" | "turn" | "river" => {
                assert_eq!(event["street"], event["kind"]);
                assert!(bets.iter().all(|&x| x == 0));
            }
            "rake" => {
                pot -= amount;
                rake += amount;
            }
            "payout" => {
                pot -= amount;
                stacks[seat()] += amount;
                awards[seat()] += amount;
                assert!(!h.seats[seat()].folded);
            }
            _ => panic!("unexpected movement {event}"),
        }
    }
    assert_eq!(pot, 0);
    assert!(bets.iter().all(|&x| x == 0));
    assert_eq!(rake, h.rake);
    assert_eq!(awards, h.payouts);
    assert_eq!(stacks, h.stacks());
}

#[test]
fn random_play_conserves_chips_and_always_finishes() {
    let mut rng = StdRng::seed_from_u64(98);
    for count in 2..=9 {
        for _ in 0..300 {
            let stacks: Vec<u64> = (0..count).map(|_| rng.gen_range(1..250)).collect();
            let total = stacks.iter().sum::<u64>();
            let bb = rng.gen_range(1..=40);
            let mut h = Hand::with_stakes_rng(
                stacks.clone(),
                rng.gen_range(0..count),
                Stakes {
                    sb: rng.gen_range(1..=bb),
                    bb,
                    ante: rng.gen_range(0..=50),
                    rake_bps: rng.gen_range(0..=10_000),
                    rake_cap: rng.gen_range(1..=200),
                },
                &mut rng,
            )
            .unwrap();
            let mut actions = 0;
            while let Some(i) = h.actor() {
                let legal = h.options(i);
                let mut moves = vec![if legal.call == 0 {
                    ("check", 0)
                } else {
                    ("call", 0)
                }];
                if legal.call > 0 {
                    moves.push(("fold", 0));
                }
                if let Some((lo, hi)) = legal.full_raise {
                    moves.push(("raise_to", rng.gen_range(lo..=hi)));
                }
                if legal.all_in {
                    moves.push(("all_in", 0));
                }
                let (action, to) = moves[rng.gen_range(0..moves.len())];
                let odds = h.call_odds(i).unwrap();
                play(&mut h, action, to);
                if h.actor().is_some() {
                    // The historical calculation sees only public street
                    // contributions. The live engine has total paid amounts.
                    let line = h.observations().unwrap();
                    let o = line.last().unwrap();
                    assert_eq!(o.call as f64 / o.contestable_after_call() as f64, odds);
                }
                actions += 1;
                assert!(actions < 3000);
            }
            assert_eq!(h.stacks().iter().sum::<u64>() + h.rake, total);
            follow_public_chips(&h, stacks);
        }
    }
}

#[test]
fn typed_betting_line_survives_actor_snapshot_without_private_history() {
    let mut rng = StdRng::seed_from_u64(120);
    let stakes = Stakes {
        sb: 1,
        bb: 2,
        ante: 1,
        ..Default::default()
    };
    let mut h = Hand::with_stakes_rng(vec![200; 3], 0, stakes, &mut rng).unwrap();
    assert!(h.observations().unwrap().is_empty());
    h.act(0, "raise_to", 7).unwrap();
    h.act(1, "fold", 0).unwrap();
    h.act(2, "call", 0).unwrap();
    h.act(2, "check", 0).unwrap();
    let mut snapshot = h.sample_for(0, &mut rng).unwrap();
    assert!(snapshot.log.is_empty() && snapshot.history.is_none() && snapshot.events.is_empty());
    let line = snapshot.observations().unwrap();
    assert_eq!(line.len(), 4);
    assert_eq!(
        (line[0].pot, line[0].call, line[0].to, line[0].seat),
        (6, 2, 7, 0)
    );
    assert_eq!(line[0].seats[0].stack, 199);
    assert_eq!(
        (line[1].action, line[1].call, line[1].raises_before),
        ("fold", 6, 1)
    );
    assert!(line[2].seats[1].folded);
    assert_eq!(
        (line[2].action, line[2].call, line[2].board_len),
        ("call", 5, 0)
    );
    assert_eq!(
        (
            line[3].board_len,
            line[3].action,
            line[3].pot,
            line[3].raises_before
        ),
        (3, "check", 18, 0)
    );
    assert!(snapshot.act(0, "fold", 0).is_err());
    assert_eq!(snapshot.observations().unwrap().len(), 4);
    snapshot.act(0, "check", 0).unwrap();
    assert!(snapshot.observations().is_none());
    h.history.as_mut().unwrap()[1].event_len = 0;
    assert!(h.sample_for(0, &mut rng).unwrap().observations().is_none());
}

#[test]
fn hypothetical_holdings_must_respect_all_known_blockers() {
    let mut rng = StdRng::seed_from_u64(120);
    let mut h = Hand::with_rng(vec![200; 3], 0, 1, 2, &mut rng).unwrap();
    h.act(0, "call", 0).unwrap();
    h.act(1, "call", 0).unwrap();
    h.act(2, "check", 0).unwrap();
    assert_eq!(h.actor(), Some(1));
    let [a, b, c] = [h.deck[0], h.deck[1], h.deck[2]];
    for t in [
        [Some([a, a]), None, None],
        [Some([a, b]), None, Some([a, c])],
        [None, Some([a, b]), None],
        [Some([a, 52]), None, None],
        [Some([a, h.holes[1][1]]), None, None],
        [Some([a, h.board[0]]), None, None],
    ] {
        assert!(h.sample_hypotheses(1, &t, &mut rng).is_err());
    }
    let result = h
        .sample_hypotheses(1, &[Some([a, b]), None, None], &mut rng)
        .unwrap();
    assert_eq!(result.holes[0], [a, b]);
    assert_eq!(result.holes[1], h.holes[1]);
    assert!(result.events.is_empty() && result.observations().is_none());
    let mut cards = result.deck;
    cards.extend(result.board);
    cards.extend(result.holes.into_iter().flatten());
    cards.sort_unstable();
    assert_eq!(cards, (0..52).collect::<Vec<u8>>());
}

#[test]
fn contestable_call_odds_exclude_side_pots_and_include_dead_blinds() {
    let mut h = Hand::new(vec![100, 100, 10], 0, 1, 2).unwrap();
    assert_eq!(h.call_odds(0), Some(2. / 5.));
    assert_eq!(h.call_odds(1), None);
    h.act(0, "all_in", 0).unwrap();
    let mut folded = h.clone();
    folded.act(1, "fold", 0).unwrap();
    assert_eq!(folded.call_odds(2), Some(8. / 21.));
    h.act(1, "call", 0).unwrap();
    assert_eq!(h.call_odds(2), Some(8. / 30.));
    h.act(2, "call", 0).unwrap();
    assert!(h.call_odds(2).is_none());
}

#[test]
fn integrated_boards_retain_frozen_flop_and_do_not_read_live_deal() {
    let mut live = Hand::new(vec![100; 2], 0, 1, 2).unwrap();
    let mut rng = StdRng::seed_from_u64(9986);
    let mut h = live.sample_for(0, &mut rng).unwrap();
    assert!(h.mean_terminal_stack(0, 8, &mut rng).is_err());
    // Hero hits a royal flush on the flop. Every continuation must win.
    rig(&mut h, &[[48, 44], [50, 51]], [32, 36, 40, 1, 2]);
    for r in [&mut h, &mut live] {
        play(r, "call", 0);
        play(r, "check", 0);
        play(r, "all_in", 0);
        play(r, "call", 0);
    }
    assert!(live.mean_terminal_stack(0, 8, &mut rng).is_err());
    assert_eq!(h.locked_board, 3);
    assert_eq!(h.mean_terminal_stack(0, 64, &mut rng).unwrap(), 200.);
    assert_eq!(h.mean_terminal_stack(1, 64, &mut rng).unwrap(), 0.);
    for count in [0, 65] {
        assert!(h.mean_terminal_stack(0, count, &mut rng).is_err());
    }
    assert!(h.mean_terminal_stack(2, 8, &mut rng).is_err());
}

#[test]
fn integrated_runouts_preserve_refunds_rake_and_side_pots() {
    let mut rng = StdRng::seed_from_u64(7681);
    let stakes = Stakes {
        sb: 1,
        bb: 2,
        ante: 0,
        rake_bps: 500,
        rake_cap: 5,
    };
    let live = Hand::with_stakes_rng(vec![100, 60, 20], 0, stakes, &mut rng).unwrap();
    let mut h = live.sample_for(0, &mut rng).unwrap();
    rig(&mut h, &[[40, 41], [44, 45], [48, 49]], [0, 13, 22, 31, 36]);
    for _ in 0..3 {
        play(&mut h, "all_in", 0);
    }
    assert_eq!(h.locked_board, 0);
    let actual = h.stacks();
    let mut total = 0.;
    let mut changed = false;
    for (i, &stack) in actual.iter().enumerate() {
        assert_eq!(h.mean_terminal_stack(i, 1, &mut rng).unwrap(), stack as f64);
        let avg = h
            .mean_terminal_stack(i, 64, &mut StdRng::seed_from_u64(205))
            .unwrap();
        if i == 0 {
            assert!(avg >= 40.)
        }
        changed |= avg != stack as f64;
        total += avg;
    }
    assert!(changed);
    assert_eq!(h.stacks(), actual);
    assert_eq!(total, 175.);
}
