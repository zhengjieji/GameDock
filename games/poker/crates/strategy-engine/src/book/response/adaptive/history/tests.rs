use super::*;
use arena_core::{Stakes, StudyAction};

// Exercise the history-preserving live hand, independently of the synthetic
// simulation in Game::field. Trace records only the seat and encoded prefix.
fn check_flop(game: &Game<'_>, flop: &Hand, trace: &[(usize, u128)]) -> Vec<[f64; CLASSES]> {
    let path = trace.last().unwrap().1;
    let rules = Rules::CURRENT;
    let field = game.field(path, rules).unwrap();
    let costs = || game.history.costs.each_ref().map(|n| n.load(Relaxed));
    let before = costs();
    let same = game
        .field(
            path,
            Rules {
                informed: 1,
                ..rules
            },
        )
        .unwrap();
    assert!(Arc::ptr_eq(&field, &same));
    assert_eq!(costs(), before, "cache hit must not replay evidence");
    assert!(game.field(path, Rules::V24).is_err(), "incompatible menu");

    let actor = flop.actor().unwrap();
    assert_eq!(flop.decision(actor).unwrap().board.len(), 3);
    let log = flop.observations().unwrap();
    assert!(log.iter().all(|o| o.board_len == 0));
    let prefix = game.hand.observations().unwrap().len();
    assert_eq!(log.len(), prefix + trace.len());
    for (o, &(seat, _)) in log[prefix..].iter().zip(trace) {
        assert_eq!(o.seat, seat);
    }
    let reference = Ranges::new(game.seats, &log).unwrap();
    let steps = game.history.steps.read().unwrap();
    let mut weights = vec![];
    for seat in 0..game.seats {
        let initial = &game.history.initial[seat];
        assert_eq!(prior_weights(initial.log), game.ranges.prior(seat));
        let expected = reference.prior(seat);
        weights.push(expected);
        // Folders are never sampled as opponents. Still include all-ins,
        // whose holdings matter even though they cannot make a decision.
        if log.iter().any(|o| o.seat == seat && o.action == "fold") {
            continue;
        }
        let last = trace.iter().rev().find(|&&(i, _)| i == seat);
        let evidence = last.map_or(initial, |&(_, key)| &steps[&key]);
        assert_eq!(
            prior_weights(evidence.log),
            expected,
            "seat {seat}, public path {path:b}"
        );
        // The actual field must retain this proposal, not merely have
        // computed the right log for a step it later discarded.
        assert!(Arc::strong_count(&evidence.proposal) >= 2);
    }
    weights
}

fn action(seat: usize, action: &str, to: u64) -> StudyAction {
    StudyAction {
        seat,
        action: action.into(),
        to,
    }
}

#[test]
fn identical_stacks_do_not_erase_the_limp_or_open_before_a_three_bet() {
    let stakes = Stakes {
        sb: 10,
        bb: 20,
        ..Default::default()
    };
    let menu = [
        json!({"action": "fold", "to": 0}),
        json!({"action": "call", "to": 0}),
        json!({"action": "all_in", "to": 0}),
    ];
    let reconstruct = |first: StudyAction, cards, board: [u8; 3]| {
        let moves = [first, action(1, "raise_to", 160), action(0, "call", 0)];
        let root = Hand::from_study(vec![373; 2], 0, stakes, 0, cards, &[], &moves[..2]).unwrap();
        let game = Game::new(&root, 0, &menu).unwrap();
        let flop = Hand::from_study(vec![373; 2], 0, stakes, 1, [1, 2], &board, &moves).unwrap();
        let d = flop.decision(1).unwrap();
        assert_eq!((d.pot, d.stack, d.call), (320, 213, 0));
        let line = Rules::CURRENT.root(1, Play::Call);
        let weights = check_flop(&game, &flop, &[(0, line.path)]);
        let independent = PreflopField::new(&weights).unwrap();
        for seed in [124, 582, 71_105, 14_711] {
            let mut actual = flop
                .sample_public(&[cards, [1, 2]], &mut StdRng::seed_from_u64(seed))
                .unwrap();
            let mut expected = actual.clone();
            let rules = Rules::CURRENT;
            game.rollout(&mut rules.rollout(seed), &mut actual, line, rules)
                .unwrap();
            rules
                .rollout(seed)
                .finish_with_ranges(&mut expected, &independent, rules.informed)
                .unwrap();
            assert!(actual.actor().is_none());
            assert_eq!(actual.stacks(), expected.stacks());
            assert_eq!(actual.stacks().iter().sum::<u64>(), 746);
        }
        weights
    };
    let a = reconstruct(action(0, "call", 0), [24, 26], [45, 23, 0]);
    let b = reconstruct(action(0, "raise_to", 40), [24, 26], [45, 23, 0]);
    for seat in 0..2 {
        assert_ne!(a[seat], b[seat]);
    }
    // Separate games and cold caches. Neither the private root holding nor
    // the board that eventually arrives belongs in a preflop likelihood.
    assert_eq!(a, reconstruct(action(0, "call", 0), [50, 51], [10, 17, 39]));
    assert_eq!(
        b,
        reconstruct(action(0, "raise_to", 40), [4, 5], [16, 35, 49])
    );
}

fn continue_with(h: &mut Hand, line: &mut Line, trace: &mut Vec<(usize, u128)>, play: Play) {
    let seat = h.actor().unwrap();
    let d = h.decision(seat).unwrap();
    let (menu, n, _) = Rules::CURRENT.responses(h, *line, d);
    let j = menu[..n].iter().position(|p| *p == play).unwrap();
    play.apply(h, seat).unwrap();
    *line = line.push(j, play);
    trace.push((seat, line.path));
}

#[test]
fn short_jam_then_side_pot_raise_shares_only_the_common_prefix() {
    let mut rng = StdRng::seed_from_u64(721);
    let root = Hand::with_rng(vec![350, 17, 500, 68], 1, 5, 10, &mut rng).unwrap();
    let menu = [
        json!({"action": "call", "to": 0}),
        json!({"action": "all_in", "to": 0}),
    ];
    let game = Game::new(&root, 0, &menu).unwrap();
    let mut branches = vec![];
    for response in [Play::Call, Play::Fold] {
        let mut h = root.clone();
        let mut line = Rules::CURRENT.root(0, Play::Call);
        let mut trace = vec![(0, line.path)];
        Play::Call.apply(&mut h, 0).unwrap();
        assert!(h.decision(1).unwrap().full_raise.is_none());
        continue_with(&mut h, &mut line, &mut trace, Play::Jam);
        continue_with(&mut h, &mut line, &mut trace, Play::Raise(57));
        continue_with(&mut h, &mut line, &mut trace, response);
        continue_with(&mut h, &mut line, &mut trace, Play::Call);
        assert_eq!(h.chips_at(1), Some(0));
        check_flop(&game, &h, &trace);
        branches.push(game.field(line.path, Rules::CURRENT).unwrap());
    }
    assert!(!Arc::ptr_eq(&branches[0], &branches[1]));
    // Three shared steps, then call/call vs fold/call. The folder's own
    // proposal is intentionally skipped, but the path must retain the fold.
    assert_eq!(game.history.costs[0].load(Relaxed), 6);
    assert_eq!(game.history.costs[1].load(Relaxed), 2);
}

#[test]
fn equivalent_observations_share_storage_only_for_the_same_prior() {
    let root = super::super::tests::three([8, 9]);
    let book = arena_bots::book::embedded().unwrap();
    let obs = root.observations().unwrap();
    let db = PublicPaths::new(3, &obs, book).unwrap();
    let mut o = obs[0].clone();
    let original = PreflopLikelihood::new(&o);
    let get = |p: &Evidence, obs: PreflopLikelihood| db.distribution(p, obs, book).unwrap();
    let a = get(&db.initial[0], original.clone());
    let b = get(&db.initial[0], original.clone());
    assert!(Arc::ptr_eq(&a, &b));
    let other = get(&db.initial[1], original.clone());
    assert_ne!(a.log, other.log);
    assert_eq!(other.log, update(db.initial[1].log, &o, book));
    o.to += 1;
    let repriced = get(&db.initial[0], PreflopLikelihood::new(&o));
    assert_ne!(a.log, repriced.log);
    assert_eq!(repriced.log, update(db.initial[0].log, &o, book));
    // Simulate a full table cheaply. An omitted parent has no id.
    let mut table = db.distributions.write().unwrap();
    for i in table.len()..NODE_LIMIT {
        table.insert((NODE_LIMIT + i, original.clone()), a.clone());
    }
    drop(table);
    let uncached = get(&a, original.clone());
    let after = get(&uncached, original.clone());
    assert!(uncached.id.is_none() && after.id.is_none());
    assert_eq!(
        after.log,
        update(update(a.log, &obs[0], book), &obs[0], book)
    );
    assert_eq!(db.distributions.read().unwrap().len(), NODE_LIMIT);
    assert!(Arc::ptr_eq(&a, &get(&db.initial[0], original)));
}

#[test]
fn saturated_caches_still_price_a_new_multiway_route_using_full_history() {
    let root = Hand::with_rng(
        vec![850, 710, 499, 672],
        1,
        5,
        10,
        &mut StdRng::seed_from_u64(773),
    )
    .unwrap();
    let menu = [
        json!({"action": "call", "to": 0}),
        json!({"action": "raise_to", "to": 29}),
    ];
    let rules = Rules::CURRENT;
    let mut flop = root.clone();
    let mut trace = vec![];
    let mut line = rules.root(1, Play::Raise(29));
    Play::Raise(29).apply(&mut flop, 0).unwrap();
    for play in [Play::Call, Play::Fold, Play::Call] {
        continue_with(&mut flop, &mut line, &mut trace, play);
    }
    let ranges = Ranges::new(4, &flop.observations().unwrap()).unwrap();
    let weights: [_; 4] = std::array::from_fn(|i| ranges.prior(i));
    let reference = PreflopField::new(&weights).unwrap();
    for full_steps in [true, false] {
        let game = Game::new(&root, 0, &menu).unwrap();
        let db = &game.history;
        // Occupy unrelated keys with shared data, without playing thousands
        // of hands or allocating a separate table for every filler entry.
        let spare = |i: usize| u128::MAX - i as u128;
        if full_steps {
            let mut steps = db.steps.write().unwrap();
            steps.extend((0..PATH_LIMIT).map(|i| (spare(i), db.initial[0].clone())));
        } else {
            let filler = Arc::new(PreflopField::new(&[[1.; CLASSES]; 4]).unwrap());
            let mut fields = db.fields.write().unwrap();
            fields.extend((0..FIELD_LIMIT).map(|i| (spare(i), filler.clone())));
        }
        for seed in 37..45 {
            let (mut a, mut b) = (flop.clone(), flop.clone());
            game.rollout(&mut rules.rollout(seed), &mut a, line, rules)
                .unwrap();
            rules
                .rollout(seed)
                .finish_with_ranges(&mut b, &reference, rules.informed)
                .unwrap();
            assert!(a.actor().is_none() && b.actor().is_none());
            assert_eq!(a.stacks(), b.stacks());
            assert_eq!(a.stacks().iter().sum::<u64>(), 2731);
        }
        assert_eq!(db.costs[1].load(Relaxed), 8);
        assert!(!db.fields.read().unwrap().contains_key(&line.path));
        assert_eq!(
            db.fields.read().unwrap().len(),
            if full_steps { 0 } else { FIELD_LIMIT }
        );
        assert_eq!(
            db.steps.read().unwrap().len(),
            if full_steps { PATH_LIMIT } else { 3 }
        );
    }
}

#[test]
fn preflop_terminal_or_incomplete_paths_do_not_create_flop_fields() {
    let mut rng = StdRng::seed_from_u64(867);
    let root = Hand::with_rng(vec![310, 550], 0, 5, 10, &mut rng).unwrap();
    let menu = [
        json!({"action": "call", "to": 0}),
        json!({"action": "all_in", "to": 0}),
    ];
    let game = Game::new(&root, 0, &menu).unwrap();
    let rules = Rules::CURRENT;
    let limp = rules.root(0, Play::Call);
    assert!(game.field(limp.path, rules).is_err());
    let checked = limp.push(0, Play::Check);
    assert!(game
        .field(checked.push(0, Play::Check).path, rules)
        .is_err());
    for response in [Play::Call, Play::Fold] {
        let mut hand = root.clone();
        let mut line = rules.root(1, Play::Jam);
        Play::Jam.apply(&mut hand, 0).unwrap();
        continue_with(&mut hand, &mut line, &mut vec![], response);
        assert!(hand.actor().is_none());
        assert!(game.field(line.path, rules).is_err());
    }
    assert!(game.history.fields.read().unwrap().is_empty());
    assert_eq!(game.history.costs[1].load(Relaxed), 0);
    assert!(game.field(checked.path, rules).is_ok());
}

#[test]
fn seeded_two_to_nine_seat_paths_match_the_full_live_record() {
    let mut rng = StdRng::seed_from_u64(26_083_189);
    let rules = Rules::CURRENT;
    for n in 2..=MAX {
        let mut flops = 0;
        for trial in 0..20 {
            let bb = [2, 7, 20][trial % 3];
            let stakes = Stakes {
                sb: bb / 2,
                bb,
                ante: bb / 5,
                ..Default::default()
            };
            let stacks = (0..n).map(|_| rng.gen_range(15 * bb..110 * bb)).collect();
            let mut h =
                Hand::with_stakes_rng(stacks, rng.gen_range(0..n), stakes, &mut rng).unwrap();
            // Vary the cut between observed actions and simulated responses.
            // Always leave the big blind or an earlier seat to act.
            for step in 0..(trial % n) {
                let i = h.actor().unwrap();
                let play = if step == 0 && trial % 2 == 1 {
                    Play::Raise(3 * bb + 1)
                } else if step > 0 && rng.gen_bool(0.35) {
                    Play::Fold
                } else {
                    Play::Call
                };
                play.apply(&mut h, i).unwrap();
            }
            let root = h.clone();
            let actor = root.actor().unwrap();
            let d = root.decision(actor).unwrap();
            let passive = if d.call == 0 { "check" } else { "call" };
            let menu = [
                json!({"action": passive, "to": 0}),
                json!({"action": "raise_to", "to": d.full_raise.unwrap().0 + 1}),
                json!({"action": "all_in", "to": 0}),
            ];
            let game = Game::new(&root, actor, &menu).unwrap();
            let index = if trial % 7 == 2 { 2 } else { trial % 2 };
            let first = game.options[index];
            let mut line = rules.root(index, first);
            let mut trace = vec![(actor, line.path)];
            first.apply(&mut h, actor).unwrap();
            while let Some(seat) = h.actor() {
                let d = h.decision(seat).unwrap();
                if !d.board.is_empty() {
                    break;
                }
                let (moves, count, _) = rules.responses(&h, line, d);
                let passive = usize::from(d.call > 0);
                let j = if trial < 3 || rng.gen_bool(0.65) {
                    passive
                } else {
                    rng.gen_range(0..count)
                };
                continue_with(&mut h, &mut line, &mut trace, moves[j]);
            }
            if h.actor().is_some() {
                check_flop(&game, &h, &trace);
                flops += 1;
            } else {
                assert!(game.field(line.path, rules).is_err());
                assert!(game.history.fields.read().unwrap().is_empty());
            }
        }
        assert!(flops >= 5, "not enough nonterminal paths at {n} seats");
    }
}

#[test]
#[ignore = "diagnostic cost of replaying a public path, always use an optimized build"]
fn history_overhead() {
    let panel: Vec<Value> = serde_json::from_str(include_str!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../docs/examples/preflop-positions.json"
    )))
    .unwrap();
    let deep: Vec<Value> = serde_json::from_str(include_str!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../docs/examples/preflop-depth.json"
    )))
    .unwrap();
    for q in [&deep[9], &panel[7], &panel[4], &panel[0]] {
        let mut input = q.clone();
        for field in ["table", "max_samples", "budget_ms", "seed"] {
            input.as_object_mut().unwrap().remove(field);
        }
        let q = &input;
        let (hand, menu, _) = super::super::evaluate::continuation::prepare_question(q);
        let game = Game::new(&hand, hand.actor().unwrap(), &menu).unwrap();
        let clock = Instant::now();
        let mut model = game.fit(42, STEPS, LANES, BATCH, Rules::CURRENT).unwrap();
        let fit = clock.elapsed();
        if game.options.iter().any(|p| matches!(p, Play::Raise(_))) {
            game.adjust_openings(&mut model, 42, 256).unwrap();
        }
        println!(
            "fit {} ms, adjustment {} ms",
            fit.as_millis(),
            (clock.elapsed() - fit).as_millis()
        );
        let db = &game.history;
        let stats = db.costs.each_ref().map(|n| n.load(Relaxed));
        println!("{} unique, {} seats, {} ms, {} fields, {} steps, {} steps computed for {} reconstructions, {:.1} worker ms to replay out of {} visits. {} nodes",db.distributions.read().unwrap().len(), game.seats,clock.elapsed().as_millis(),db.fields.read().unwrap().len(),db.steps.read().unwrap().len(),stats[0],stats[1],stats[2] as f64/1e6,stats[3],model.cells.len());
    }
}
