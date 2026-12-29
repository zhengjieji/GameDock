//! Freeze v0.25's preflop policy. Vary which seats use the public
//! preflop evidence *after* reaching the exact same flop. The root action
//! is forced, but all hole cards, including the actor's, are redrawn.
use super::*;

const N: usize = 16_384;
const ARMS: [&str; 4] = ["baseline", "hero", "others", "all"];
const PAIRS: [(usize, usize); 5] = [(1, 0), (3, 2), (2, 0), (3, 1), (3, 0)];

fn experiment(tag: &str, input: &Value, index: u64) -> Value {
    let (hand, menu, action) = continuation::prepare_question(input);
    let actor = hand.actor().unwrap();
    let d = hand.decision(actor).unwrap();
    let game = Game::new(&hand, actor, &menu).unwrap();
    let slot = game.options.binary_search(&action).unwrap();
    let chips = hand.stacks().iter().sum::<u64>() + d.pot;
    let training_seed = 3_038_927 + index * 173_021;
    let deal_seed = 50_913_881 + index * 101_111;
    let fit = game.train_with(training_seed, STEPS, Rules::V25).unwrap();
    let mut rng = StdRng::seed_from_u64(deal_seed);
    let mut budget = N * 512 + 4096;
    let own = 1u16 << actor;
    let masks = [0, own, ALL_SEATS ^ own, ALL_SEATS];
    let mut ev = vec![Moment::default(); ARMS.len()];
    let mut diff = vec![Moment::default(); PAIRS.len()];
    let mut up = [0; PAIRS.len()];
    let mut down = [0; PAIRS.len()];
    let mut summary = Breakdown::default();
    let mut counts = [0usize; CLASSES];
    let mut reached = [0usize; CLASSES];
    let mut layers_at_flop = [0usize; MAX + 1];
    let mut live_hero = 0usize;
    let mut table_changed = [0usize; ARMS.len()];
    for _ in 0..N {
        // Rejection on the full joint distribution also accounts for
        // blockers from folded seats. Never fix the fixture's hero cards.
        let holes = game.ranges.rejection(None, &mut rng, &mut budget).unwrap();
        let k = class(holes[actor]);
        counts[k] += 1;
        let h = hand.sample_public(&holes[..game.seats], &mut rng).unwrap();
        assert_eq!(h.decision(actor).unwrap().hole, holes[actor]);
        let coins = rng.gen();
        let post = rng.gen();
        let mut trial = Holdout {
            coins: Coins::new(coins),
            post: Rules::V25.rollout(post),
            probe: Some(continuation::Probe::default()),
        };
        let (net, stop) = game.play(h, slot, &fit, &mut trial, &mut summary).unwrap();
        summary.counts[stop as usize] += 1;
        summary.total[stop as usize] += net;

        // Include preflop folds, uncontested wins and runouts as unchanged
        // pairs in every estimate. Never resample a missed flop.
        let mut pay = [net; ARMS.len()];
        let probe = trial.probe.unwrap();
        assert_eq!(probe.flop.is_some(), matches!(stop, Stop::Postflop));
        if let Some(flop) = probe.flop {
            reached[k] += 1;
            let first = flop.actor().unwrap();
            let layers = flop.call_layers(first).unwrap();
            layers_at_flop[layers.net.iter().filter(|&&v| v > 0).count()] += 1;
            let can_play = flop.chips_at(actor).unwrap() > 0;
            live_hero += usize::from(can_play);
            if matches!(tag, "A" | "B") {
                let opening = flop.decision(first).unwrap();
                assert_eq!((actor, first, opening.pot, opening.stack), (0, 1, 320, 213));
            }
            // Use the public path through every preflop response, not
            // just the fixture prefix, to build the same field for all.
            let field = game.field(probe.path, Rules::CURRENT).unwrap();
            let stacks = masks.map(|mask| {
                let mut branch = flop.clone();
                Rules::V25
                    .rollout(post)
                    .finish_with_ranges(&mut branch, &field, mask)
                    .unwrap();
                assert!(branch.actor().is_none());
                let row = branch.stacks();
                assert_eq!(row.iter().sum::<u64>(), chips);
                row
            });
            for (j, row) in stacks.iter().enumerate() {
                table_changed[j] += usize::from(row != &stacks[0]);
                pay[j] = row[actor] as f64 - d.stack as f64;
            }
            // Replay through the field-aware interface must preserve the
            // ordinary v0.25 result exactly with no seat enabled.
            assert_eq!(pay[0], net);
            if !can_play {
                assert_eq!(stacks[1], stacks[0]);
                assert_eq!(stacks[3], stacks[2]);
            }
        }
        for (m, gain) in ev.iter_mut().zip(pay) {
            m.add(gain / d.bb as f64);
        }
        for (i, (left, right)) in PAIRS.into_iter().enumerate() {
            let delta = pay[left] - pay[right];
            up[i] += usize::from(delta > 0.);
            down[i] += usize::from(delta < 0.);
            diff[i].add(delta / d.bb as f64);
        }
    }
    let flops = summary.counts[Stop::Postflop as usize];
    assert!(flops > 0);
    assert_eq!(summary.counts.iter().sum::<usize>(), N);
    assert_eq!(counts.iter().sum::<usize>(), N);
    assert_eq!(reached.iter().sum::<usize>(), flops);
    assert_eq!(layers_at_flop.iter().sum::<usize>(), flops);
    if matches!(tag, "A" | "B") {
        assert_eq!(layers_at_flop[1], N);
    }
    let contrasts: Vec<_> = PAIRS
        .iter()
        .enumerate()
        .map(|(i, &(left, right))| {
            let m = &diff[i];
            assert_eq!(m.n, N);
            assert!((m.mean - (ev[left].mean - ev[right].mean)).abs() < 1e-9);
            assert!(up[i] + down[i] <= flops);
            json!({"left":ARMS[left], "right":ARMS[right], "delta_bb":m.mean,
                "paired_se_bb":m.se(), "leave_one_out_bb":m.loo(),
                "higher":up[i], "lower":down[i], "equal":N - up[i] - down[i]})
        })
        .collect();
    json!({
        "case":tag, "input":input, "actor":actor, "preflop_rules":"v0.25",
        "training_seed":training_seed, "train_samples":STEPS * LANES, "deal_seed":deal_seed,
        "samples":N, "flops":flops, "flops_with_hero_stack":live_hero,
        "class_counts":counts.as_slice(), "flop_class_counts":reached.as_slice(),
        "flop_count_by_initial_layers":layers_at_flop, "arms":ARMS,
        "ev_bb":ev.iter().map(|m| m.mean).collect::<Vec<_>>(),
        "se_bb":ev.iter().map(Moment::se).collect::<Vec<_>>(),
        "any_stack_changed_vs_baseline":table_changed,
        "baseline_breakdown_chips":summary.report(N), "contrasts":contrasts
    })
}

#[test]
#[ignore = "paired postflop preflop-range use with frozen v0.25 play"]
fn paired_preflop_reach() {
    let questions: Vec<Value> = serde_json::from_str(include_str!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../docs/examples/preflop-all-classes.json"
    )))
    .unwrap();
    let held: Vec<Value> = serde_json::from_str(include_str!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../docs/examples/preflop-holdout.json"
    )))
    .unwrap();
    assert_eq!(questions.len(), 8);
    let mut panel: Vec<_> = questions
        .into_iter()
        .enumerate()
        .map(|(i, q)| {
            assert_eq!(q["players"], i + 2);
            (format!("P{:02}", i + 2), q)
        })
        .collect();
    // A/B have the same stacks and price after the forced SB call. In
    // this panel, unlike the fixed-board calibration, boards are random.
    let call = json!({"action":"call","to":0});
    let raise = |to: u64| json!({"action":"raise_to","to":to});
    for (tag, first) in [("A", call.clone()), ("B", raise(40))] {
        let q = json!({"players":2,"sb":10,"bb":20,"ante":0,"buy_in":373,
            "hero":"8c8h","history":[first,raise(160)],"answer":call});
        panel.push((tag.into(), q));
    }
    panel.push(("H04".into(), held[3].clone()));
    panel.push(("H05".into(), held[4].clone()));
    for (i, (tag, input)) in panel.iter().enumerate() {
        println!("REACH {}", experiment(tag, input, i as u64));
    }
}
