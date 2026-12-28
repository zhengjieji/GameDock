//! Hold the v0.24 preflop policy and deal fixed. Compare one change to the
//! equal-share benchmark, including its effect on other seats' inference.
use super::*;

const N: usize = 16_384;
const ARMS: [&str; 4] = ["baseline", "hero", "others", "all"];
const PAIRS: [(usize, usize); 5] = [(1, 0), (3, 2), (2, 0), (3, 1), (3, 0)];

fn model(seed: u64) -> PostflopRollout {
    PostflopRollout::responsive(seed, ALL_SEATS).with_closing(ALL_SEATS)
}

fn experiment(tag: &str, input: &Value, index: u64) -> Value {
    let (hand, menu, action) = continuation::prepare_question(input);
    let actor = hand.actor().unwrap();
    let d = hand.decision(actor).unwrap();
    let game = Game::new(&hand, actor, &menu).unwrap();
    let slot = game.options.binary_search(&action).unwrap();
    let training_seed = 3_038_927 + index * 173_021;
    let deal_seed = 50_913_881 + index * 101_111;
    let fit = game.train_with(training_seed, STEPS, Rules::V24).unwrap();
    let mut rng = StdRng::seed_from_u64(deal_seed);
    let mut budget = N * 512 + 4096;
    let own = 1 << actor;
    let masks = [0, own, ALL_SEATS ^ own, ALL_SEATS];
    let mut ev = vec![Moment::default(); ARMS.len()];
    let mut diff = vec![Moment::default(); PAIRS.len()];
    let mut up = [0; PAIRS.len()];
    let mut down = [0; PAIRS.len()];
    let mut summary = Breakdown::default();
    let mut layers_at_flop = [0; MAX + 1];
    let mut live_hero = 0;
    let mut table_changed = [0; ARMS.len()];
    let single = tag.starts_with("single_");
    for _ in 0..N {
        let holes = game
            .ranges
            .sample(actor, d.hole, &mut rng, &mut budget)
            .unwrap();
        let h = hand.sample_public(&holes[..game.seats], &mut rng).unwrap();
        let coins = rng.gen();
        let post = rng.gen();
        let mut trial = Holdout {
            coins: Coins::new(coins),
            post: model(post),
            probe: Some(continuation::Probe::default()),
        };
        let (net, stop) = game.play(h, slot, &fit, &mut trial, &mut summary).unwrap();
        summary.counts[stop as usize] += 1;
        summary.total[stop as usize] += net;
        // No postflop decision means the payoff stays in all four means.
        let mut pay = [net; ARMS.len()];
        if let Some(flop) = trial.probe.unwrap().flop {
            // At least two players still have chips to bet. Some pots
            // will only split after the first postflop wager is matched.
            let layers = flop.call_layers(flop.actor().unwrap()).unwrap();
            layers_at_flop[layers.net.iter().filter(|&&v| v > 0).count()] += 1;
            let can_play = flop.chips_at(actor).unwrap() > 0;
            live_hero += usize::from(can_play);
            let stacks = masks.map(|mask| {
                let mut branch = flop.clone();
                model(post)
                    .with_layer_fairness(mask)
                    .finish(&mut branch)
                    .unwrap();
                branch.stacks()
            });
            for (j, row) in stacks.iter().enumerate() {
                table_changed[j] += usize::from(row != &stacks[0]);
                pay[j] = row[actor] as f64 - d.stack as f64;
                if single {
                    assert_eq!(row, &stacks[0]);
                }
            }
            // The zero mask must reproduce the baseline used in Game::play.
            assert_eq!(pay[0], net);
            if !can_play {
                assert_eq!(stacks[1], stacks[0]);
                assert_eq!(stacks[3], stacks[2]);
            }
        }
        for (j, gain) in pay.iter().enumerate() {
            ev[j].add(gain / d.bb as f64);
        }
        for (k, (i, j)) in PAIRS.into_iter().enumerate() {
            let delta = pay[i] - pay[j];
            up[k] += usize::from(delta > 0.);
            down[k] += usize::from(delta < 0.);
            diff[k].add(delta / d.bb as f64);
        }
    }
    let flops = summary.counts[Stop::Postflop as usize];
    assert!(flops > 0);
    assert_eq!(layers_at_flop.iter().sum::<usize>(), flops);
    if single {
        assert_eq!(layers_at_flop[1], N);
    }
    if tag == "short_hero" {
        assert_eq!(live_hero, 0);
    } else {
        assert!(live_hero > 0);
    }
    let contrasts: Vec<_> = PAIRS
        .iter()
        .enumerate()
        .map(|(k, &(i, j))| {
            let m = &diff[k];
            assert!((m.mean - (ev[i].mean - ev[j].mean)).abs() < 1e-9);
            json!({"left": ARMS[i], "right": ARMS[j], "delta_bb": m.mean,
                "paired_se_bb": m.se(), "leave_one_out_bb": m.loo(),
                "higher": up[k], "lower": down[k], "equal": N - up[k] - down[k]})
        })
        .collect();
    json!({
        "case": tag, "input": input, "actor": actor, "preflop_rules": "v0.24",
        "training_seed": training_seed, "train_samples": STEPS * LANES, "deal_seed": deal_seed,
        "samples": N, "flops": flops, "flops_with_hero_stack": live_hero,
        "flop_count_by_initial_layers": layers_at_flop, "arms": ARMS,
        "ev_bb": ev.iter().map(|m| m.mean).collect::<Vec<_>>(),
        "se_bb": ev.iter().map(Moment::se).collect::<Vec<_>>(),
        "any_stack_changed_vs_baseline": table_changed,
        "baseline_breakdown_chips": summary.report(N), "contrasts": contrasts
    })
}

#[test]
#[ignore = "paired side-pot benchmark with frozen v0.24 preflop play"]
fn paired_layer_fairness() {
    let held: Vec<Value> = serde_json::from_str(include_str!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../docs/examples/preflop-holdout.json"
    )))
    .unwrap();
    let call = json!({"action":"call","to":0});
    let jam = json!({"action":"all_in","to":0});
    let fold = json!({"action":"fold","to":0});
    let raise = |to: u64| json!({"action":"raise_to","to":to});
    let panel = [
        ("H04", held[3].clone()),
        ("H05", held[4].clone()),
        (
            "small_main",
            json!({"players":3,"sb":1,"bb":2,"stacks":[3,420,380],
            "hero":"JdTd","history":[jam,raise(20)],"answer":call}),
        ),
        (
            "one_short",
            json!({"players":4,"sb":1,"bb":2,"stacks":[24,520,490,510],
            "hero":"TsTh","history":[jam,raise(80),fold],"answer":call}),
        ),
        (
            "two_short",
            json!({"players":5,"sb":1,"bb":2,"stacks":[10,24,500,500,500],
            "hero":"AdQd","history":[jam,jam,raise(64),fold],"answer":call}),
        ),
        (
            "three_deep",
            json!({"players":6,"sb":2,"bb":5,"ante":1,
            "stacks":[31,760,690,800,505,830],"hero":"8h8c",
            "history":[jam,fold,raise(89),call,fold],"answer":call}),
        ),
        (
            "short_hero",
            json!({"players":3,"sb":1,"bb":2,"stacks":[400,400,5],
            "hero":"AcKs","history":[raise(20),call],"answer":call}),
        ),
        (
            "single_hu",
            json!({"players":2,"sb":1,"bb":2,"buy_in":400,
            "hero":"QsJs","history":[raise(6)],"answer":call}),
        ),
        (
            "single_three",
            json!({"players":3,"sb":1,"bb":2,"buy_in":400,
            "hero":"QsJs","history":[raise(6),call],"answer":call}),
        ),
    ];
    for (index, (tag, q)) in panel.iter().enumerate() {
        let result = experiment(tag, q, index as u64);
        println!("LAYER {result}");
    }
}
