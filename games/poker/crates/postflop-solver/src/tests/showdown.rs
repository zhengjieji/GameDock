use super::*;
use arena_core::hand_rank;

#[test]
fn proportional_finite_weights_survive_sum_overflow() {
    let mut cfg = polar();
    let ordinary = solve(&cfg).unwrap();
    cfg["oop"] = json!([{"combo":"AsAd","weight":1e308},{"combo":"3c4c","weight":1e308}]);
    assert_eq!(solve(&cfg).unwrap(), ordinary);
    cfg["oop"]
        .as_array_mut()
        .unwrap()
        .push(json!({"combo":"5c6c","weight":1e-200}));
    assert!(solve(&cfg).unwrap_err().contains("skewed"));
}

// Directly enumerate legal private pairs and ordered turn/river cards.
// Neither board filtering nor rank windows are shared with the solver.
fn direct(deck: &Deck, seat: usize, reach: &[f64]) -> Vec<f64> {
    let mut out = vec![0.; deck.hands[seat].len()];
    for (i, hero) in deck.hands[seat].iter().enumerate() {
        for (j, opp) in deck.hands[1 - seat].iter().enumerate() {
            if hero.ids.iter().any(|c| opp.ids.contains(c)) {
                continue;
            }
            let mut unseen: Vec<u8> = (0..52).collect();
            unseen.retain(|c| {
                !deck.boards[0].cards.contains(c) && !hero.ids.contains(c) && !opp.ids.contains(c)
            });
            assert_eq!(unseen.len(), 45);
            let mut score = 0;
            for &turn in &unseen {
                for &river in &unseen {
                    if turn == river {
                        continue;
                    }
                    let rank = |ids: [u8; 2]| {
                        let flop = &deck.boards[0].cards;
                        hand_rank(&[flop[0], flop[1], flop[2], turn, river, ids[0], ids[1]])
                            .unwrap()
                    };
                    score += rank(hero.ids).cmp(&rank(opp.ids)) as i32;
                }
            }
            out[i] += f64::from(score) * reach[j];
        }
    }
    out
}

#[test]
fn rank_windows_price_every_legal_flop_runout_in_both_directions() {
    let cfg = Config::deserialize(json!({
        "board":["2c","5d","8s"], "pot":100,"stack":100,"bets":[100],"iterations":1,
        "oop":["AsAd","KdQd","6d6c","QsTh"],
        "ip":["AhAc","KdKh","6d6c","KsQc","AsJc"]
    }))
    .unwrap();
    let deck = Deck::new(&cfg).unwrap();
    assert_eq!(std::mem::size_of::<cards::Row>(), 8);
    // Dyadic weights and a 45 x 44 unit make every addition exact. Zero
    // probability hands remain in the ordering but contribute nothing.
    for (seat, weights) in [
        (0, &[0.5, 0., 0.25, 0.0625, 0.125][..]),
        (1, &[0., 0.125, 0.5, 0.25][..]),
    ] {
        let mut out = vec![0.; deck.hands[seat].len()];
        deck.showdown(0, seat, weights, 45. * 44., &mut out);
        assert_eq!(out, direct(&deck, seat, weights));
    }
}
