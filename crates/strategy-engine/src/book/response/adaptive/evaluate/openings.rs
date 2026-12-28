//! Cross-evaluate complete opening ranges on unseen joint deals.
//! Reference profiles supply ALL post-opening decisions. Only the
//! opening mix is changed, using fits with independent training seeds.
use super::*;

const REPEATS: usize = 3;
const SAMPLES: usize = 32_768;
const TRAIN: [u64; REPEATS] = [201117, 302777, 404507];
const DEALS: [u64; REPEATS] = [973733, 862177, 751469];

fn compare(game: &Game<'_>, fits: &[[Fitted; 2]], run: usize) -> Value {
    let bb = game.hand.decision(game.actor).unwrap().bb as f64;
    let n = game.options.len();
    let mut budget = SAMPLES * 512 + 4096;
    let mut rng = StdRng::seed_from_u64(DEALS[run]);
    let mut counts = [0usize; CLASSES];
    let mut values = [
        [Moment::default(), Moment::default()],
        [Moment::default(), Moment::default()],
    ];
    let mut differences = [Moment::default(), Moment::default(), Moment::default()];
    let mut frequencies = [vec![0.; n], vec![0.; n]];
    for _ in 0..(SAMPLES / 2048) {
        let mut deals = Vec::new();
        let mut keys = Vec::new();
        for _ in 0..2048 {
            let holes = game.ranges.rejection(None, &mut rng, &mut budget).unwrap();
            let k = class(holes[game.actor]);
            counts[k] += 1;
            keys.push(k);
            deals.push(Deal {
                hand: game
                    .hand
                    .sample_public(&holes[..game.seats], &mut rng)
                    .unwrap(),
                coins: rng.gen(),
                post: rng.gen(),
            });
        }
        let played = fits[run]
            .each_ref()
            .map(|fit| game.parallel_replays(fit, &deals, LANES).unwrap().values);
        for (i, k) in keys.into_iter().enumerate() {
            let mut gain = [[0.; 2]; 2];
            for (j, models) in fits.iter().enumerate() {
                if j == run {
                    continue;
                }
                for (version, model) in models.iter().enumerate() {
                    let r = &model.root[k];
                    assert_ne!(r.visits, 0);
                    for (a, &weight) in r.average.iter().enumerate() {
                        let mass = weight / (REPEATS - 1) as f64;
                        frequencies[version][a] += mass / SAMPLES as f64;
                        for reference in 0..2 {
                            gain[reference][version] += mass * played[reference][i * n + a] / bb;
                        }
                    }
                }
            }
            let mut contrast = 0.;
            for (reference, [old, new]) in gain.into_iter().enumerate() {
                values[reference][0].add(old);
                values[reference][1].add(new);
                differences[reference].add(new - old);
                contrast += (new - old) / 2.;
            }
            // One shared random deal is one observation, even though
            // it priced all actions under two reference strategies.
            differences[2].add(contrast);
        }
    }
    assert_eq!(counts.iter().sum::<usize>(), SAMPLES);
    assert!(counts.iter().all(|&c| c > 0));
    for mix in &frequencies {
        assert!((mix.iter().sum::<f64>() - 1.).abs() < 1e-9);
    }
    let summaries: Vec<_> = differences
        .iter()
        .enumerate()
        .map(|(i, d)| {
            let mut row = json!({"reference":(["previous","current","equal_weight"][i]),
            "delta_bb":d.mean,"paired_se_bb":d.se(),"leave_one_out_bb":d.loo()});
            if i < 2 {
                row["previous_bb"] = json!(values[i][0].mean);
                row["current_bb"] = json!(values[i][1].mean);
                assert!((values[i][1].mean - values[i][0].mean - d.mean).abs() < 1e-9);
            }
            row
        })
        .collect();
    let openings: Vec<_> = TRAIN.into_iter().filter(|&s| s != TRAIN[run]).collect();
    json!({"reference_seed":TRAIN[run],"opening_seeds":openings,"deal_seed":DEALS[run],
        "samples":SAMPLES,"class_counts":counts.as_slice(),
        "previous_frequency":frequencies[0],"current_frequency":frequencies[1],
        "scores":summaries})
}

#[test]
#[ignore = "all-class opening cross-evaluation over independent joint ranges"]
fn paired_openings() {
    let panel: Vec<Value> = serde_json::from_str(include_str!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../docs/examples/preflop-all-classes.json"
    )))
    .unwrap();
    assert_eq!(panel.len(), 8);
    for (j, q) in panel.iter().enumerate() {
        let (hand, menu, _) = continuation::prepare_question(q);
        let game = Game::new(&hand, hand.actor().unwrap(), &menu).unwrap();
        assert_eq!(game.seats, j + 2);
        let models: Vec<_> = TRAIN
            .into_iter()
            .map(|seed| {
                [
                    game.fit(seed, STEPS, LANES, BATCH, Rules::V22).unwrap(),
                    game.train_with(seed, STEPS, Rules::V24).unwrap(),
                ]
            })
            .collect();
        let actions: Vec<_> = game.options.iter().map(|a| format!("{a:?}")).collect();
        for i in 0..REPEATS {
            let mut row = compare(&game, &models, i);
            row["players"] = json!(game.seats);
            row["actions"] = json!(actions);
            println!("OPENINGS {row}");
        }
    }
}
