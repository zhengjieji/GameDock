use dock_cards::{Game, Round, Rules};
use rand::{rngs::StdRng, SeedableRng};
use serde_json::json;
use std::collections::HashSet;

#[test]
fn seeded_landlord_deals_conserve_every_card_and_survive_restart() {
    for seed in 0..256 {
        let mut rng = StdRng::seed_from_u64(seed);
        let mut r = Round::deal(Game::Landlord, 3, Rules::default(), &mut rng).unwrap();
        for turn in 0..200 {
            let Some(actor) = (0..3).find(|&i| r.pending(i)) else {
                break;
            };
            let view = r.view(actor);
            assert!(view.get("hands").is_none());
            assert!(r
                .play((actor + 1) % 3, &json!({"pass":true}), &mut rng)
                .is_err());
            if turn % 4 == 0 {
                r = serde_json::from_slice(&serde_json::to_vec(&r).unwrap()).unwrap();
            }
            r.play(actor, &r.automatic(actor), &mut rng).unwrap();
        }
        let scores = r
            .scores()
            .unwrap_or_else(|| panic!("seed {seed} did not finish"));
        assert_eq!(scores.iter().sum::<i32>(), 0);
        let v = r.finished_view().unwrap();
        let cards = v["hands"]
            .as_array()
            .unwrap()
            .iter()
            .chain(
                v["events"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .filter_map(|e| e.get("cards")),
            )
            .flat_map(|x| x.as_array().unwrap())
            .map(|c| c.as_u64().unwrap())
            .collect::<Vec<_>>();
        assert_eq!(cards.len(), 54);
        assert_eq!(cards.into_iter().collect::<HashSet<_>>().len(), 54);
    }
}

#[test]
fn every_thirteen_seat_count_and_rule_combination_is_playable() {
    for n in 2..=4 {
        for seed in 0..24 {
            let rules = Rules {
                special: seed % 2 != 0,
                shooting: seed % 4 > 1,
            };
            let mut rng = StdRng::seed_from_u64(seed);
            let mut r = Round::deal(Game::Thirteen, n, rules, &mut rng).unwrap();
            for i in 0..n {
                let v = r.view(i);
                assert!(v.get("layouts").is_none());
                assert!(v.get("matches").is_none());
                assert!(v["mine"].is_null());
                let choices = v["choices"].as_array().unwrap();
                assert!(!choices.is_empty());
                for rows in choices {
                    r.clone().play(i, &json!({"rows":rows}), &mut rng).unwrap();
                }
                if !rules.special {
                    assert!(r.play(i, &json!({"special":true}), &mut rng).is_err());
                }
                r.play(i, &r.automatic(i), &mut rng).unwrap();
                assert!(!r.pending(i));
            }
            assert_eq!(r.scores().unwrap().iter().sum::<i32>(), 0);
            let v = r.finished_view().unwrap();
            let matches = v["matches"].as_array().unwrap();
            assert_eq!(matches.len(), n * (n - 1) / 2);
            if !rules.shooting {
                assert!(matches.iter().all(|m| m["factor"] == 1));
            }
        }
    }
}
