//! Change only one defender's preflop responses. Root actions and all
//! remaining decisions come from an independently seeded reference fit.
//! Never select a defender after looking at whether they won the pot.
use super::*;

const ARMS: [(&str, Rules); 4] = [
    ("v24", Rules::V24),
    (
        "price",
        Rules {
            priced: true,
            ..Rules::V24
        },
    ),
    (
        "split",
        Rules {
            separate: true,
            ..Rules::V24
        },
    ),
    (
        "both",
        Rules {
            priced: true,
            separate: true,
            ..Rules::V24
        },
    ),
];

struct Replay<'a> {
    game: &'a Game<'a>,
    reference: &'a Fitted,
    hand: Hand,
    line: Line,
    coins: Coins,
    post: u64,
}

impl Replay<'_> {
    fn pay(&self, seat: usize, replacement: &Fitted) -> u64 {
        let mut h = self.hand.clone();
        let mut line = self.line;
        while let Some(i) = h.actor() {
            let d = h.decision(i).unwrap();
            if !d.board.is_empty() {
                // Identical postflop model for all arms.
                Rules::V24.rollout(self.post).finish(&mut h).unwrap();
                break;
            }
            let f = if i == seat {
                replacement
            } else {
                self.reference
            };
            let (moves, n) = line.menu(d);
            let k = class(d.hole);
            let p = f
                .cells
                .get(&(line.path, k as u8))
                .copied()
                .unwrap_or_else(|| self.game.prior(f.rules, &h, line, k, &moves[..n], false));
            let j = self.coins.choose(&p[..n], i, line);
            if i == seat && moves[j] == Play::Fold {
                return d.stack;
            }
            moves[j].apply(&mut h, i).unwrap();
            line = line.push(j, moves[j]);
        }
        h.chips_at(seat).unwrap()
    }
}

fn diagnostic(game: &Game<'_>, menu: &[Value], fit: &Fitted, seed: u64) -> Value {
    let actions = game.evaluate(fit, seed, 8192, menu).unwrap();
    let stats: Vec<_> = actions["actions"]
        .as_array()
        .unwrap()
        .iter()
        .map(|a| {
            json!([
                a["action"],
                a["to"],
                a["frequency"],
                a["ev"],
                a["se"],
                a["all_fold_frequency"]
            ])
        })
        .collect();
    let mut responses = vec![];
    for to in [38, 85] {
        let mut rng = StdRng::seed_from_u64(seed);
        let holes = game.ranges.rejection(None, &mut rng, &mut 4096).unwrap();
        let mut hand = game
            .hand
            .sample_public(&holes[..game.seats], &mut rng)
            .unwrap();
        let play = Play::Raise(to);
        let line = fit
            .rules
            .root(game.options.binary_search(&play).unwrap(), play)
            .push(0, Play::Fold);
        play.apply(&mut hand, 1).unwrap();
        Play::Fold.apply(&mut hand, 2).unwrap();
        let (moves, n) = line.menu(hand.decision(0).unwrap());
        let mut rows = Vec::new();
        for label in ["AA", "KQo", "44", "76s", "QJs"] {
            let k = (0..CLASSES)
                .find(|&k| crate::hu_jam::label(k) == label)
                .unwrap();
            let p = game.prior(fit.rules, &hand, line, k, &moves[..n], false);
            rows.push(json!([label, p, fit.cells.get(&(line.path, k as u8))]));
        }
        responses.push(json!([to, rows]));
    }
    json!({"actions_84o":stats,"button_after_bb_fold":responses})
}

fn panel() -> Vec<Value> {
    serde_json::from_str(include_str!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../docs/examples/preflop-defenders.json"
    )))
    .unwrap()
}

#[test]
#[ignore = "counterfactual, paired, unilateral preflop response test"]
fn defender_transfer() {
    const SAMPLES: usize = 32768;
    for (id, q) in panel().iter().enumerate() {
        let (hand, mut menu, _) = continuation::prepare_question(q);
        if id == 0 {
            menu.push(json!({"action":"raise_to","to":38}));
        }
        let g = Game::new(&hand, hand.actor().unwrap(), &menu).unwrap();
        let bb = g.hand.decision(g.actor).unwrap().bb as f64;
        let defenders: Vec<_> = hand
            .with_public_preflop(|p| {
                p.seats
                    .iter()
                    .enumerate()
                    .filter_map(|(i, s)| (i != p.seat && !s.folded && s.stack > 0).then_some(i))
                    .collect()
            })
            .unwrap();
        assert!(!defenders.is_empty());
        let source = 12786339 + id as u64;
        let opponents = 719220921 + id as u64;
        let seed = 36010399 + id as u64;
        let alternatives = ARMS.map(|(_, r)| g.train_with(source, STEPS, r).unwrap());
        if id == 0 {
            for (j, f) in alternatives.iter().enumerate() {
                println!(
                    "DIAGNOSTIC {}",
                    json!({"arm":ARMS[j].0,"train":source,"deal_seed":seed^0x9243,"result":diagnostic(&g,&menu,f,seed^0x9243)})
                );
            }
        }
        let refs = [0, 3].map(|i| g.train_with(opponents, STEPS, ARMS[i].1).unwrap());
        let mut budget = SAMPLES * 512 + 4096;
        let mut rng = StdRng::seed_from_u64(seed);
        let mut totals = vec![vec![Moment::default(); 3]; 3];
        let mut live = [0; 2];
        for _ in 0..SAMPLES {
            let holes = g.ranges.rejection(None, &mut rng, &mut budget).unwrap();
            let h = hand.sample_public(&holes[..g.seats], &mut rng).unwrap();
            let k = class(holes[g.actor]);
            let coin = rng.gen();
            let coins = rng.gen();
            let post = rng.gen();
            let mut deltas = [[0.; 3]; 3];
            for (j, reference) in refs.iter().enumerate() {
                assert_ne!(reference.root[k].visits, 0);
                let index = draw(&reference.root[k].average, coin);
                let play = g.options[index];
                if play == Play::Fold {
                    continue;
                }
                live[j] += 1;
                let mut h = h.clone();
                play.apply(&mut h, g.actor).unwrap();
                let replay = Replay {
                    game: &g,
                    reference,
                    hand: h,
                    line: reference.rules.root(index, play),
                    coins: Coins::new(coins),
                    post,
                };
                for &seat in &defenders {
                    let before = replay.pay(seat, &alternatives[0]) as f64;
                    for a in 0..3 {
                        let diff = (replay.pay(seat, &alternatives[a + 1]) as f64 - before)
                            / (bb * defenders.len() as f64);
                        deltas[a][j] += diff;
                        deltas[a][2] += 0.5 * diff;
                    }
                }
            }
            for (row, vs) in totals.iter_mut().zip(deltas) {
                for (m, x) in row.iter_mut().zip(vs) {
                    m.add(x);
                }
            }
        }
        for (i, row) in totals.into_iter().enumerate() {
            let scores: Vec<_> = row
                .iter()
                .map(|m| json!({"gain_bb":m.mean,"se_bb":m.se(),"loo_bb":m.loo()}))
                .collect();
            println!(
                "DEFENSE {}",
                json!({"question":id+1,"arm":ARMS[i+1].0,"defenders":defenders,"root_nonfold":live,"source":source,"reference":opponents,"deals":seed,"n":SAMPLES,"scores":scores})
            );
        }
    }
}
