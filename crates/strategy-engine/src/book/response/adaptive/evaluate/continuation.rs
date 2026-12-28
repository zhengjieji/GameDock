//! Paired unilateral deviations in a frozen preflop game. Replay exactly
//! the held-out public decision and initial branch. Nothing sampled on the
//! intervention branches can affect the trained policy or the next deal.
use super::*;

#[derive(Default)]
pub(super) struct Probe {
    pub(super) path: u128,
    pub(super) flop: Option<Hand>,
    pub(super) lock: bool,
}

const ARMS: [&str; 6] = [
    "baseline",
    "check_fold_after_first_action",
    "check_fold_from_flop",
    "hero_conditions",
    "opponents_condition",
    "everyone_conditions",
];

pub(in crate::book::response::adaptive) fn prepare_question(
    input: &Value,
) -> (Hand, Vec<Value>, Play) {
    use crate::book::{drill, prepare};
    let mut q = input.clone();
    let action = q.as_object_mut().unwrap().remove("answer").unwrap();
    let query = serde_json::from_value(q.clone()).unwrap();
    let public = prepare(&query).unwrap();
    let hand = drill::study_hand(query, &public).unwrap();
    if action["action"] == "raise_to" {
        q["include_to"] = action["to"].clone();
    }
    let blind = drill::run(&q).unwrap();
    assert!(blind.get("answer").is_none());
    (
        hand,
        blind["choices"].as_array().unwrap().to_vec(),
        Play::parse(&action).unwrap(),
    )
}

fn contrast(name: &str, d: &Moment) -> Value {
    json!({"name":name,"mean_bb":d.mean,"paired_se_bb":d.se(),"leave_one_out_bb":d.loo()})
}

fn audit(id: &str, input: &Value, seed: u64, training_seed: u64, samples: usize) -> Value {
    let (hand, menu, action) = prepare_question(input);
    let actor = hand.actor().unwrap();
    let game = Game::new(&hand, actor, &menu).unwrap();
    let slot = game.options.binary_search(&action).unwrap();
    let d = hand.decision(actor).unwrap();
    let bb = d.bb as f64;
    let price = match action {
        Play::Fold | Play::Check => 0,
        Play::Call => d.call,
        Play::Jam => d.stack,
        Play::Raise(to) => to - d.bet,
    };
    let fit = game
        .fit(
            training_seed,
            16_384,
            4,
            256,
            Rules {
                respond: 0,
                chart: false,
                ..Rules::V22
            },
        )
        .unwrap();
    let mut rng = StdRng::seed_from_u64(seed ^ 0x7fc1_35a2_ed96_b078);
    let mut budget = samples * 512 + 4096;
    let mut gains = vec![Moment::default(); ARMS.len()];
    let mut changes = gains.clone();
    let mut when_all = Moment::default();
    let mut when_none = Moment::default();
    let mut extra = Moment::default();
    let mut large = [0; 6];
    let mut flop_seat = 0;
    let mut contribution = 0.;
    let mut visits = 0;
    let mut times = [0u128; 6];
    let mut summary = Breakdown::default();
    for _ in 0..samples {
        let holes = game
            .ranges
            .sample(actor, d.hole, &mut rng, &mut budget)
            .unwrap();
        let h = hand.sample_public(&holes[..game.seats], &mut rng).unwrap();
        let coins = rng.gen();
        let post = rng.gen();
        let mut trial = Holdout {
            coins: Coins::new(coins),
            post: PostflopRollout::conditioned(post),
            probe: Some(Probe::default()),
        };
        let (net, kind) = game
            .play(h.clone(), slot, &fit, &mut trial, &mut summary)
            .unwrap();
        summary.counts[kind as usize] += 1;
        summary.total[kind as usize] += net;
        let baseline = net / bb;
        let mut pay = [baseline; 6];
        let mut lock = Holdout {
            coins: Coins::new(coins),
            post: PostflopRollout::passive_control(post, actor),
            probe: Some(Probe {
                lock: true,
                path: 0,
                flop: None,
            }),
        };
        pay[1] = game
            .play(h, slot, &fit, &mut lock, &mut Breakdown::default())
            .unwrap()
            .0
            / bb;
        assert!(pay[1] >= -(price as f64) / bb);
        if let Some(flop) = trial.probe.unwrap().flop {
            visits += 1;
            contribution += net / bb;
            let start = flop.chips_at(actor).unwrap();
            if start > 0 {
                flop_seat += 1;
            }
            extra.add((d.stack as f64 - price as f64 - start as f64) / bb);
            let own = 1u16 << actor;
            let all = (1u16 << game.seats) - 1;
            for (j, mask) in [(0, 0), (2, 0), (3, own), (4, all ^ own), (5, all)] {
                let mut branch = flop.clone();
                let clock = Instant::now();
                let mut model = match j {
                    0 => PostflopRollout::conditioned(post),
                    2 => PostflopRollout::passive_control(post, actor),
                    _ => PostflopRollout::responsive(post, mask),
                };
                model.finish(&mut branch).unwrap();
                times[j] += clock.elapsed().as_nanos();
                let chips = branch.chips_at(actor).unwrap();
                let change = (chips as f64 - d.stack as f64) / bb;
                if j == 0 {
                    assert_eq!(net, chips as f64 - d.stack as f64);
                }
                if j == 2 {
                    assert!(chips >= start);
                }
                if start as f64 - chips as f64 >= 50. * bb {
                    large[j] += 1;
                }
                pay[j] = change;
            }
            if start == 0 {
                assert_eq!(pay[0], pay[3]);
            }
        }
        for (j, v) in pay.into_iter().enumerate() {
            gains[j].add(v);
            changes[j].add(v - baseline);
        }
        when_all.add(pay[5] - pay[4]);
        when_none.add(pay[3] - pay[0]);
    }
    let results: Vec<_> = ARMS
        .iter()
        .enumerate()
        .map(|(i, name)| {
            json!({"arm":name,"ev_bb":gains[i].mean,"se_bb":gains[i].se(),
        "delta_bb":changes[i].mean,"paired_se_bb":changes[i].se(),
        "postflop_loss_ge_50bb":if i==1{None}else{Some(large[i])},
        "postflop_ns":if i==1{None}else{Some(times[i] as u64)}})
        })
        .collect();
    assert_eq!(visits, summary.counts[Stop::Postflop as usize]);
    json!({"case":id,"seed":seed,"training_seed":training_seed,"samples":samples,"price_bb":price as f64/bb,
        "postflop_group":visits,"postflop_with_stack":flop_seat,
        "postflop_contribution_bb":contribution/samples as f64,
        "mean_extra_preflop_cost_if_postflop_bb":(visits>0).then_some(extra.mean),
        "arms":results,"baseline_breakdown_chips":summary.report(samples),
        "unilateral":[contrast("against_original",&when_none), contrast("against_responsive",&when_all)]})
}

#[test]
#[ignore = "paired postflop deviations with a frozen full-budget preflop profile"]
fn paired_continuations() {
    let depth: Vec<Value> = serde_json::from_str(include_str!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../docs/examples/preflop-depth.json"
    )))
    .unwrap();
    let panel: Vec<Value> = serde_json::from_str(include_str!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../docs/examples/continuation-panel.json"
    )))
    .unwrap();
    assert_eq!(panel.len(), 8);
    let scenarios = std::iter::once(("D10".to_string(), &depth[9])).chain(
        panel
            .iter()
            .enumerate()
            .map(|(i, q)| (format!("C{:02}", i + 1), q)),
    );
    for (tag, q) in scenarios {
        for offset in 0..3 {
            let first = if tag == "D10" { 0 } else { 5 };
            let shift = 104729 * (first + offset);
            let result = audit(
                &tag,
                q,
                58001 + shift,
                159853 + shift,
                if tag == "D10" { 10000 } else { 4000 },
            );
            println!("DEVIATION {result}");
        }
    }
}
