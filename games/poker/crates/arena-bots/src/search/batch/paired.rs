//! Direct reference for a complete postflop comparison. Always play every
//! branch afresh, without the identical-trajectory shortcut or report reducers.
use super::*;
use response::Reaction;

fn reference(
    sampled: &Hand,
    viewer: usize,
    candidate: Action,
    seed: u64,
    terminal_seed: u64,
    profile: usize,
) -> (f64, Reaction) {
    let before = sampled.decision(viewer).unwrap();
    let mut rng = StdRng::seed_from_u64(seed);
    let mut buffer = arena_core::RolloutBuffer::default();
    let h = buffer.reset(sampled).unwrap();
    let mut reply = Reaction::None;
    h.act(viewer, candidate.0, candidate.1).unwrap();
    for step in 0.. {
        let Some(p) = h.actor() else { break };
        let d = h.decision(p).unwrap();
        let mut next = if d.call > 0 { CALL } else { CHECK };
        if step < 72 {
            let noise = rng.gen_range(-0.045..0.045);
            let field = Price::hand(h, p, d, true);
            let equity = field
                .estimate(d.hole, d.board, d.opponents, 12, &mut rng)
                .unwrap();
            let odds = if d.call > 0 {
                h.call_odds(p).unwrap()
            } else {
                0.
            };
            let fair = field.fair(d.opponents);
            let pay = (odds + 0.095 + 0.075 * (d.call as f64 / d.stack as f64) + noise)
                .min(fair.max(odds));
            let fire =
                ((fair + 0.17).max(0.41) + if d.call > 0 { 0.09 } else { 0. }).max(pay + 0.135);
            let threshold = match (profile, p != viewer) {
                (1, true) => odds,
                (2, true) => (pay + 0.075).min(1.),
                _ => pay,
            };
            if d.call > 0 && equity + 1e-10 < threshold {
                next = FOLD;
            } else if d.all_in
                && d.stack > d.call
                && ((equity >= fire && rng.gen_bool(0.68))
                    || (d.call == 0 && d.opponents <= 2 && rng.gen_bool(0.045)))
            {
                next = raise(d, d.bet + d.call + ((d.pot + d.call) * 2 / 3).max(d.bb));
            }
        }
        next = protect_split(next, h, p, d);
        if p != viewer && d.board.len() == before.board.len() {
            reply = reply.max(match next {
                CHECK => Reaction::Check,
                FOLD => Reaction::Fold,
                CALL => Reaction::Call,
                _ => Reaction::Raise,
            });
        }
        h.act(p, next.0, next.1).unwrap();
    }
    let net = h
        .mean_terminal_stack(viewer, 8, &mut StdRng::seed_from_u64(terminal_seed))
        .unwrap()
        - before.stack as f64;
    (net, reply)
}

fn paired_report(plan: &Plan<'_>, batch: &Batch) -> Value {
    batch.response_check.as_ref().unwrap().finish(
        plan.actions,
        &batch.stats,
        batch.samples,
        plan.seed,
    )
}

fn close(observed: &Value, expected: f64) {
    assert!(
        (observed.as_f64().unwrap() - expected).abs() < 1e-10,
        "{observed} != {expected}"
    );
}

fn mean_se(data: &[f64]) -> (f64, f64) {
    let n = data.len() as f64;
    let mean = data.iter().sum::<f64>() / n;
    let squared = data.iter().map(|x| (x - mean) * (x - mean)).sum::<f64>();
    (mean, (squared / (n * (n - 1.))).sqrt())
}

#[test]
fn same_deals_and_true_paired_errors_match_direct_replay() {
    let root = tests::spot();
    let fit = posterior::Ranges::fit(&root, 3, crate::book::embedded().unwrap(), None)
        .unwrap()
        .unwrap();
    let game = Evaluation {
        root: &root,
        viewer: 3,
        fitted: Some(&fit),
        integrated: true,
        coordinated: false,
        river: None,
        purpose: Purpose::Responses,
    };
    let d = root.decision(3).unwrap();
    let actions = [
        FOLD,
        CALL,
        requested_raise(d, 49).unwrap(),
        requested_raise(d, 55).unwrap(),
        JAM,
    ];
    let mut plan = Plan {
        game: &game,
        d,
        actions: &actions,
        seed: 2603001961,
        deadline: Instant::now() + Duration::from_secs(30),
        explain: true,
        seats: 4,
    };
    let seed = StdRng::seed_from_u64(5119);
    let n = 27;
    let serial = plan.serial(&mut seed.clone(), n).unwrap();
    assert_eq!(serial.samples, n);
    let report = paired_report(&plan, &serial);
    let parallel = plan.parallel(&mut seed.clone(), n, 3).unwrap();
    assert_eq!(report, paired_report(&plan, &parallel));
    let mut rng = seed.clone();
    let streams = (0..n).map(|_| seeds(&mut rng)).collect::<Vec<_>>();
    let mut values = [[[0.; 27]; 5]; 3];
    let mut counts = [[[0; 5]; 5]; 3];
    for (t, stream) in streams.iter().enumerate() {
        let sampled = fit
            .sample(
                &root,
                3,
                &mut StdRng::seed_from_u64(stream[0]),
                &mut StdRng::seed_from_u64(stream[2]),
                plan.deadline,
                None,
            )
            .unwrap()
            .unwrap();
        for (i, &a) in actions.iter().enumerate() {
            for p in 0..3 {
                let (net, reply) = reference(
                    &sampled,
                    3,
                    a,
                    stream[1],
                    plan.seed ^ 0xc304_28f3_62b9_99a7 ^ t as u64,
                    p,
                );
                values[p][i][t] = net;
                counts[p][i][reply as usize] += 1;
            }
        }
    }
    for p in 0..3 {
        let mut changed = false;
        for i in 0..actions.len() {
            let row = &report["profiles"][p]["actions"][i];
            let (mean, se) = mean_se(&values[p][i]);
            close(&row["ev"], mean);
            close(&row["se"], se);
            for (reply, key) in response::BRANCHES {
                assert_eq!(row["replies"][key], counts[p][i][reply as usize]);
            }
            let diffs = |other: &[f64]| {
                values[p][i]
                    .iter()
                    .zip(other)
                    .map(|(x, y)| x - y)
                    .collect::<Vec<_>>()
            };
            let (shift, error) = mean_se(&diffs(&values[0][i]));
            close(&row["shift"], shift);
            close(&row["shift_se"], error);
            changed |= error > 0.;
            for j in 0..actions.len() {
                let diff = diffs(&values[p][j]);
                close(&row["difference_se"][j], mean_se(&diff).1);
                let deleted = (0..n).map(|skip| {
                    diff.iter()
                        .enumerate()
                        .filter(|(k, _)| *k != skip)
                        .map(|(_, x)| x)
                        .sum::<f64>()
                        / (n - 1) as f64
                });
                close(
                    &row["difference_loo"][j][0],
                    deleted.clone().fold(f64::INFINITY, f64::min),
                );
                close(
                    &row["difference_loo"][j][1],
                    deleted.fold(f64::NEG_INFINITY, f64::max),
                );
            }
        }
        assert_eq!(changed, p != 0);
    }
    // Later lanes may have finished, but a short second block cuts off the
    // entire comparison. The response counts and EVs must use the same prefix.
    let (tx, rx): (Vec<_>, Vec<_>) = (0..3).map(|_| mpsc::channel()).unzip();
    for lane in [2, 1, 0] {
        let start = lane * CHUNK;
        let end = start + if lane == 1 { 3 } else { CHUNK };
        tx[lane]
            .send(plan.block(start, &streams[start..end]))
            .unwrap();
    }
    drop(tx);
    let mut reduced = Batch::empty(&plan);
    plan.reduce(&mut reduced, n, &rx).unwrap();
    assert_eq!(reduced.samples, 11);
    let prefix = plan.serial(&mut seed.clone(), 11).unwrap();
    assert_eq!(
        paired_report(&plan, &reduced),
        paired_report(&plan, &prefix)
    );
    plan.deadline = Instant::now();
    assert!(plan.block(0, &streams).unwrap().is_empty());
}
