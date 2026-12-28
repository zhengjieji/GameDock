//! Replace just one seat's closing response. Keep the entire preflop
//! profile, continuation seed and deal frozen across all four seats masks.
use super::*;

#[path = "layers.rs"]
mod layers;

fn study(game: &Game<'_>, fit: &Fitted, slot: usize, seed: u64, n: usize) -> Value {
    let actor = game.actor;
    let d = game.hand.decision(actor).unwrap();
    let mut rng = StdRng::seed_from_u64(seed);
    let mut budget = 512 * n + 4096;
    let mut summary = Breakdown::default();
    let mut ev = vec![Moment::default(); 4];
    let mut effects = vec![Moment::default(); 2];
    let mut changed = [0; 2];
    let mut flop_count = 0;
    for _ in 0..n {
        let holes = game
            .ranges
            .sample(actor, d.hole, &mut rng, &mut budget)
            .unwrap();
        let hand = game
            .hand
            .sample_public(&holes[..game.seats], &mut rng)
            .unwrap();
        let coins = rng.gen();
        let post = rng.gen();
        let mut trial = Holdout {
            coins: Coins::new(coins),
            post: PostflopRollout::responsive(post, ALL_SEATS),
            probe: Some(continuation::Probe::default()),
        };
        let net = game
            .play(hand, slot, fit, &mut trial, &mut summary)
            .unwrap()
            .0;
        let mut pay = [net / d.bb as f64; 4];
        if let Some(flop) = trial.probe.unwrap().flop {
            flop_count += 1;
            let own = 1 << actor;
            for (j, mask) in [(1, own), (2, ALL_SEATS ^ own), (3, ALL_SEATS)] {
                let mut h = flop.clone();
                PostflopRollout::responsive(post, ALL_SEATS)
                    .with_closing(mask)
                    .finish(&mut h)
                    .unwrap();
                pay[j] = (h.chips_at(actor).unwrap() as f64 - d.stack as f64) / d.bb as f64;
            }
        }
        for (m, p) in ev.iter_mut().zip(pay) {
            m.add(p);
        }
        for (i, diff) in [pay[1] - pay[0], pay[3] - pay[2]].into_iter().enumerate() {
            changed[i] += usize::from(diff != 0.);
            effects[i].add(diff);
        }
    }
    let delta: Vec<_> = effects
        .iter()
        .map(|m| json!({"mean_bb":m.mean,"paired_se_bb":m.se(),"leave_one_out_bb":m.loo()}))
        .collect();
    json!({"samples":n, "deal_seed":seed, "action":format!("{:?}", game.options[slot]),"flops":flop_count,
       "ev_bb":ev.iter().map(|m|m.mean).collect::<Vec<_>>(), "changed_payoffs":changed, "one_seat":delta})
}

#[test]
#[ignore = "paired postflop all-in calls with v0.22 preflop play"]
fn paired_closing() {
    let parse = |s| serde_json::from_str::<Vec<Value>>(s).unwrap();
    let mut panel = parse(include_str!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../docs/examples/continuation-panel.json"
    )));
    let depth = parse(include_str!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../docs/examples/preflop-depth.json"
    )));
    let robust = parse(include_str!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../docs/examples/preflop-robustness.json"
    )));
    panel.push(
        robust
            .into_iter()
            .find(|q| q["hero"] == "AsAh" && q["players"] == 8)
            .unwrap(),
    );
    assert_eq!(depth[9]["hero"], "JsJc");
    panel.push(depth[9].clone());
    for (i, q) in panel.iter().enumerate() {
        let (hand, menu, action) = continuation::prepare_question(q);
        let game = Game::new(&hand, hand.actor().unwrap(), &menu).unwrap();
        let tag = match i {
            8 => "R09".into(),
            9 => "D10".into(),
            _ => format!("C{:02}", i + 1),
        };
        let training = 898_327 + i as u64 * 134_321;
        let fit = game.fit(training, STEPS, LANES, BATCH, Rules::V22).unwrap();
        for choice in [action, Play::Call]
            .into_iter()
            .take(if i < 8 { 1 } else { 2 })
        {
            let mut result = study(
                &game,
                &fit,
                game.options.binary_search(&choice).unwrap(),
                7_947_723 + i as u64 * 10_007,
                16384,
            );
            result["case"] = json!(tag);
            result["training_seed"] = json!(training);
            println!("CLOSING {result}");
        }
    }
}
