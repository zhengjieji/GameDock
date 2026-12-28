//! A heads-up benchmark for carrying preflop evidence into a flop decision.
//! The reference uses exact counts, never production probes or sampled
//! payouts. Only the public preflop likelihoods are shared with the model.
use super::{conditioned::Wager, field::Beliefs, PostflopRollout, PreflopField};
use crate::book::{class, embedded};
use crate::search::{CALL, FOLD, JAM};
use arena_core::{hand_rank, Hand, Stakes, StudyAction};
use rand::{rngs::StdRng, Rng, SeedableRng};
use serde_json::{json, Value};

type Hole = [u8; 2];
type Range = [f64; 169];
const FLOP: [u8; 3] = [45, 23, 0]; // Kd 7s 2c
const EIGHTS: Hole = [24, 26]; // 8c 8h
const UNIFORM: Range = [1.; 169];
const RUNOUTS: u16 = 990;
const BB: f64 = 20.;
const PRICE: f64 = 213.;
const POT: f64 = 746.;
const ALL: u16 = 0x1ff;
const MASKS: [u16; 3] = [0, 1, 3];
const SEED: u64 = 26_015_719;
const REPEATS: usize = 32;
const EXTRA: usize = 2048;

struct Line {
    root: Hand,
    sb: Range,
    bb: Range,
}

fn history(limp: bool) -> Line {
    let history = [
        if limp {
            (0, "call", 0)
        } else {
            (0, "raise_to", 40)
        },
        (1, "raise_to", 160),
        (0, "call", 0),
    ]
    .map(|(seat, action, to)| StudyAction {
        seat,
        action: action.into(),
        to,
    });
    let root = Hand::from_study(
        vec![373; 2],
        0,
        Stakes {
            sb: 10,
            bb: 20,
            ..Default::default()
        },
        1,
        [1, 2],
        &FLOP,
        &history,
    )
    .unwrap();
    let d = root.decision(1).unwrap();
    assert_eq!((d.pot, d.stack, d.call), (320, 213, 0));
    let actions = root.observations().unwrap();
    assert_eq!(actions.len(), 3);
    let prior = |seat| {
        let mut log = [0.; 169];
        for action in actions.iter().filter(|a| a.seat == seat) {
            assert_eq!(action.board_len, 0);
            let terms = embedded().unwrap().preflop_likelihoods(action);
            for (s, x) in log.iter_mut().zip(terms) {
                *s += x.ln();
            }
        }
        let peak = log.iter().copied().fold(f64::NEG_INFINITY, f64::max);
        log.map(|x| ((x - peak) * 0.93).exp().max(0.002))
    };
    Line {
        root,
        sb: prior(0),
        bb: prior(1),
    }
}

#[derive(Clone, Copy, Default)]
struct Count {
    wins: u16,
    ties: u16,
}

struct Table {
    holes: Vec<Hole>,
    classes: Vec<usize>,
    counts: Vec<Vec<Count>>,
}

fn overlap(a: Hole, b: Hole) -> bool {
    a.contains(&b[0]) || a.contains(&b[1])
}

// Integrate twelve independent probes in half-points. The value threshold
// of .67 is first reached at 17/24. The bluff coin can fire independently.
fn jam_rate(wins: f64, ties: f64) -> f64 {
    let mut p = [0.; 25];
    p[0] = 1.;
    for n in 0..12 {
        let previous = p;
        p.fill(0.);
        for i in 0..=2 * n {
            p[i] += previous[i] * (1. - wins - ties);
            p[i + 1] += previous[i] * ties;
            p[i + 2] += previous[i] * wins;
        }
    }
    0.045 + 0.955 * 0.68 * p[17..].iter().sum::<f64>()
}

#[derive(Clone, Copy)]
struct Exact {
    // Unnormalised masses for a particular SB combination. Blocking must
    // precede normalisation, both within a row and across the full table.
    available: f64,
    jam: f64,
    call_bb: f64,
}

impl Table {
    fn enumerate() -> Self {
        let holes: Vec<Hole> = (0..52)
            .flat_map(|a| (a + 1..52).map(move |b| [a, b]))
            .filter(|h| !h.iter().any(|c| FLOP.contains(c)))
            .collect();
        assert_eq!(holes.len(), 1176);
        let mut counts = vec![vec![Count::default(); holes.len()]; holes.len()];
        // The 1,176 possible holdings are also every possible unordered
        // turn/river pair. No further betting occurs after the call.
        for &[turn, river] in &holes {
            let ranks: Vec<u32> = holes
                .iter()
                .map(|&[a, b]| {
                    hand_rank(&[FLOP[0], FLOP[1], FLOP[2], turn, river, a, b])
                        .map_or(u32::MAX, |rank| {
                            rank.iter().fold(0, |v, &r| 16 * v + u32::from(r))
                        })
                })
                .collect();
            for (row, &x) in counts.iter_mut().zip(&ranks) {
                if x == u32::MAX {
                    continue;
                }
                for (c, &y) in row.iter_mut().zip(&ranks) {
                    c.wins += u16::from(x > y);
                    c.ties += u16::from(x == y);
                }
            }
        }
        for (i, &own) in holes.iter().enumerate() {
            let mut legal = 0;
            for (j, &other) in holes.iter().enumerate() {
                if overlap(own, other) {
                    continue;
                }
                let c = counts[i][j];
                let opposite = counts[j][i];
                assert_eq!(c.wins + opposite.wins + c.ties, RUNOUTS);
                assert_eq!(c.ties, opposite.ties);
                legal += 1;
            }
            assert_eq!(legal, 1081);
        }
        let classes = holes.iter().map(|&h| class(h)).collect();
        Self {
            holes,
            classes,
            counts,
        }
    }

    // From the bettor's perspective: the actual caller's cards are not
    // known. Integrate over all legal hypothetical callers and runouts.
    fn betting(&self, sb: &Range) -> Vec<f64> {
        self.holes
            .iter()
            .enumerate()
            .map(|(i, &own)| {
                let (mut wins, mut ties, mut mass) = (0., 0., 0.);
                for (j, &other) in self.holes.iter().enumerate() {
                    if overlap(own, other) {
                        continue;
                    }
                    let w = sb[self.classes[j]];
                    let c = self.counts[i][j];
                    wins += w * f64::from(c.wins);
                    ties += w * f64::from(c.ties);
                    mass += w;
                }
                let outcomes = mass * f64::from(RUNOUTS);
                jam_rate(wins / outcomes, ties / outcomes)
            })
            .collect()
    }

    // From the caller's perspective: first condition on BB's history and
    // card removal, then on the probability of actually facing the shove.
    fn prices(&self, bb: &Range, action: &[f64]) -> Vec<Exact> {
        self.holes
            .iter()
            .enumerate()
            .map(|(i, &own)| {
                let (mut available, mut jam, mut value) = (0., 0., 0.);
                for (j, &other) in self.holes.iter().enumerate() {
                    if overlap(own, other) {
                        continue;
                    }
                    let prior = bb[self.classes[j]];
                    let w = prior * action[j];
                    let c = self.counts[i][j];
                    let share = (f64::from(c.wins) + 0.5 * f64::from(c.ties)) / f64::from(RUNOUTS);
                    available += prior;
                    jam += w;
                    value += w * ((share * POT - PRICE) / BB);
                }
                assert!(jam > 0. && jam <= available);
                Exact {
                    available,
                    jam,
                    call_bb: value / jam,
                }
            })
            .collect()
    }
}

// The original CSV lives outside the source distribution. Supplying the
// path enables a full cross-check without making it a build dependency.
fn verify_original(t: &Table, old: &[Exact], a: &[Exact], b: &[Exact]) {
    let rows = [old, a, b];
    let eights = t.holes.iter().position(|h| *h == EIGHTS).unwrap();
    let values = rows.map(|r| r[eights].call_bb);
    for (v, want) in values
        .into_iter()
        .zip([5.983791223577, 1.729274959181, -1.319888545618])
    {
        assert!((v - want).abs() < 1e-10);
    }
    let flips = a
        .iter()
        .zip(b)
        .filter(|(x, y)| x.call_bb * y.call_bb < 0.)
        .count();
    assert_eq!(flips, 72);
    let loss = [a, b].map(|r| {
        let regret = r
            .iter()
            .zip(old)
            .map(|(now, prior)| {
                if (now.call_bb > 0.) != (prior.call_bb > 0.) {
                    now.call_bb.abs() * now.jam
                } else {
                    0.
                }
            })
            .sum::<f64>();
        regret / r.iter().map(|v| v.jam).sum::<f64>()
    });
    let mut checked = 0;
    if let Some(path) = std::env::var_os("POKERLAB_HISTORY_ORACLE") {
        let contents = std::fs::read_to_string(path).unwrap();
        let mut records = contents.lines().skip(1);
        for (i, h) in t.holes.iter().enumerate() {
            let fields: Vec<_> = records.next().unwrap().split(',').collect();
            assert_eq!(fields.len(), 5);
            assert_eq!(
                *h,
                [
                    fields[0].parse::<u8>().unwrap(),
                    fields[1].parse::<u8>().unwrap()
                ]
            );
            for (column, r) in rows.iter().enumerate() {
                let want: f64 = fields[column + 2].parse().unwrap();
                assert!(
                    (r[i].call_bb - want).abs() < 1e-10,
                    "row {i}, column {column}"
                );
                checked += 1;
            }
        }
        assert!(records.next().is_none());
    }
    println!(
        "HISTORY_BASE {}",
        json!({"board":"Kd7s2c","holdings":t.holes.len(),
        "hole":"8c8h","call_bb_uniform_limp_raise":values,"sign_changes":flips,
        "uniform_oracle_loss_bb_limp_raise":loss,"checked_csv_values":checked})
    );
}

// Stratify on the caller, including rarely visited holdings. The selected
// 88 example gets more coin flips, never extra weight in the total.
#[derive(Default)]
struct Choices {
    n: usize,
    calls: [usize; 3],
    changed: [usize; 3],
}

impl Choices {
    fn rates(&self) -> [f64; 3] {
        self.calls.map(|n| n as f64 / self.n as f64)
    }

    // The exact EV conditioned on an observed jam makes loss independent
    // of a lucky runout. Only randomness in the caller's decision remains.
    fn scores(&self, value: f64) -> ([f64; 3], [f64; 3]) {
        let p = self.rates();
        let loss = p.map(|v| value.max(0.) - v * value);
        let variance = std::array::from_fn(|i| {
            // For paired 0/1 decisions, the second moment of the
            // difference equals the proportion of nonmatching decisions.
            let second = self.changed[i] as f64 / self.n as f64;
            value.powi(2) * (second - (p[i] - p[0]).powi(2)).max(0.) / (self.n - 1) as f64
        });
        (loss, variance)
    }
}

fn choices(t: &Table, line: &Line) -> Vec<Choices> {
    let mut rng = StdRng::seed_from_u64(SEED);
    let field = PreflopField::new(&[line.sb, line.bb]).unwrap();
    let mut cards = StdRng::seed_from_u64(SEED ^ 0x8d2f_4320);
    let mut out = Vec::with_capacity(t.holes.len());
    for (i, &caller) in t.holes.iter().enumerate() {
        // Force the observed action. Its actual probability is integrated
        // in Table::prices. Neither this placeholder nor its deck is a
        // proposal for the oracle or information for the pricing policy.
        let after_jam = |bettor: Hole, cards: &mut StdRng| {
            let mut h = line.root.sample_public(&[caller, bettor], cards).unwrap();
            let w = Wager::new(&h, 1, h.decision(1).unwrap(), JAM, 0).with_layer_fairness(ALL);
            h.act(1, JAM.0, JAM.1).unwrap();
            assert_eq!(h.decision(0).unwrap().call, 213);
            (h, w)
        };
        let bettor = *t.holes.iter().find(|&&h| !overlap(h, caller)).unwrap();
        let (h, w) = after_jam(bettor, &mut cards);
        let decide = |h: &Hand, w: &Wager, seed| {
            let d = h.decision(0).unwrap();
            MASKS.map(|mask| {
                let vote = w.price_with_ranges(h, d, 0, seed, &field, mask).unwrap();
                // The 4.5% bluff coin gives every legal BB hand support.
                assert!(matches!(vote, Some(CALL | FOLD)));
                vote == Some(CALL)
            })
        };
        let n = if caller == EIGHTS { EXTRA } else { REPEATS };
        let mut r = Choices {
            n,
            ..Default::default()
        };
        for j in 0..n {
            let seed = rng.gen();
            let picked = decide(&h, &w, seed);
            if j == 0 {
                assert_eq!(
                    picked[0],
                    w.price(&h, h.decision(0).unwrap(), 0, seed).unwrap() == Some(CALL)
                );
                if i % 37 == 0 || caller == EIGHTS {
                    let alt = *t
                        .holes
                        .iter()
                        .rev()
                        .find(|&&b| !overlap(b, caller))
                        .unwrap();
                    let (other, bet) = after_jam(alt, &mut cards);
                    assert_eq!(picked, decide(&other, &bet, seed));
                }
            }
            for (k, &call) in picked.iter().enumerate() {
                r.calls[k] += usize::from(call);
                r.changed[k] += usize::from(call != picked[0]);
            }
        }
        out.push(r);
    }
    out
}

// Hold the betting model fixed in each comparison. Thus using a better
// policy as BB cannot masquerade as improved call/fold decisions as SB.
fn aggregate(t: &Table, prices: &[Exact], sampled: &[Choices], sb: &Range) -> Value {
    let mut available = 0.;
    let mut jam = 0.;
    let mut value = 0.;
    let mut optimum = 0.;
    let mut rates = [0.; 3];
    let mut losses = [0.; 3];
    let mut variance = [0.; 3];
    for (i, (price, actual)) in prices.iter().zip(sampled).enumerate() {
        let prior = sb[t.classes[i]];
        let weight = prior * price.jam;
        available += prior * price.available;
        jam += weight;
        value += weight * price.call_bb;
        optimum += weight * price.call_bb.max(0.);
        let p = actual.rates();
        let (loss, var) = actual.scores(price.call_bb);
        for j in 0..3 {
            rates[j] += weight * p[j];
            losses[j] += weight * loss[j];
            variance[j] += weight * weight * var[j];
        }
    }
    json!({
        "jam_rate": jam/available, "always_call_bb": value/jam, "optimal_bb": optimum/jam,
        "call_rate": rates.map(|v| v/jam), "loss_bb": losses.map(|v| v/jam),
        "gain_vs_old_bb": losses.map(|v| (losses[0]-v)/jam),
        "paired_se_bb": variance.map(|v| v.sqrt()/jam)
    })
}

// Check the implemented BB policy on a stream entirely separate from
// the call experiment. Never use its realised actions to accept/reject
// caller samples. Weight BB holdings by their available opponent mass.
fn check_betting(t: &Table, line: &Line, models: [&[f64]; 2], rows: bool) -> Value {
    let mut rng = StdRng::seed_from_u64(SEED ^ 0xbbe7_2600);
    let field = PreflopField::new(&[line.sb, line.bb]).unwrap();
    let both = Beliefs {
        field: &field,
        mask: 3,
    };
    let mut expected = [0.; 2];
    let mut measured = [0.; 2];
    let mut variance = [0.; 2];
    let mut total = 0.;
    let mut jams = vec![[0usize; 2]; t.holes.len()];
    for (i, &bb) in t.holes.iter().enumerate() {
        let w = line.bb[t.classes[i]]
            * t.holes
                .iter()
                .enumerate()
                .filter(|(_, sb)| !overlap(**sb, bb))
                .map(|(j, _)| line.sb[t.classes[j]])
                .sum::<f64>();
        total += w;
        for j in 0..2 {
            let p = models[j][i];
            expected[j] += w * p;
            variance[j] += w * w * p * (1. - p) / REPEATS as f64;
        }
        let sb = *t.holes.iter().find(|&&h| !overlap(h, bb)).unwrap();
        let h = line.root.sample_public(&[sb, bb], &mut rng).unwrap();
        let d = h.decision(1).unwrap();
        for _ in 0..REPEATS {
            let seed = rng.gen();
            for (j, beliefs) in [None, Some(both)].into_iter().enumerate() {
                let mut policy = PostflopRollout::responsive(seed, ALL)
                    .with_closing(ALL)
                    .with_layer_fairness(ALL);
                let action = policy.decide(&h, d, 1, 0, None, beliefs).unwrap();
                assert!(matches!(action, super::CHECK | JAM));
                jams[i][j] += usize::from(action == JAM);
                measured[j] += w * f64::from(u8::from(action == JAM)) / REPEATS as f64;
            }
        }
    }
    for i in 0..2 {
        assert!((expected[i] - measured[i]).abs() <= 6. * variance[i].sqrt() + 1e-10);
    }
    let mut check = json!({"masks":[0,3],"samples_per_bettor":REPEATS,"expected":expected.map(|v|v/total),
        "observed":measured.map(|v|v/total),"se":variance.map(|v|v.sqrt()/total)});
    if rows {
        // Same holding order as HISTORY_HAND, columns follow masks.
        check["jams"] = json!(jams);
    }
    check
}

fn report(
    tag: &str,
    t: &Table,
    line: &Line,
    old: &[Exact],
    uniform_bet: &[f64],
    uniform: &[Exact],
) {
    let ranged_bet = t.betting(&line.sb);
    let ranged = t.prices(&line.bb, &ranged_bet);
    let sampled = choices(t, line);
    let rows = std::env::var("POKERLAB_HISTORY_ROWS").as_deref() == Ok("1");
    for (i, (&hole, actual)) in t.holes.iter().zip(&sampled).enumerate() {
        if !rows && hole != EIGHTS {
            continue;
        }
        let describe = |price: Exact| {
            let (loss, var) = actual.scores(price.call_bb);
            json!({"call_bb":price.call_bb,"available":price.available,"jam_mass":price.jam,"jam_rate":price.jam/price.available,
                "loss_bb":loss,"paired_se_bb":var.map(f64::sqrt)})
        };
        let k = t.classes[i];
        println!(
            "HISTORY_HAND {}",
            json!({
                "line": tag, "hole":hole, "sb_prior":line.sb[k], "bb_prior":line.bb[k],
                "uniform_call_bb":uniform[i].call_bb,
                "jam_if_bettor":[uniform_bet[i],ranged_bet[i]],
                "samples":actual.n, "calls":actual.calls, "changed_vs_old":actual.changed,
                "old_bettor":describe(old[i]),"ranged_bettor":describe(ranged[i])
            })
        );
    }
    let compare = |prices: &[Exact]| {
        json!({
            "uniform_sb":aggregate(t,prices,&sampled,&UNIFORM),
            "history_sb":aggregate(t,prices,&sampled,&line.sb)
        })
    };
    println!(
        "HISTORY_POLICY {}",
        json!({
            "line":tag,"seed":SEED,"holdings":t.holes.len(),"repeats":REPEATS,"eights_repeats":EXTRA,
        "betting_check":check_betting(t,line,[uniform_bet,&ranged_bet],rows),
        "caller_masks":MASKS,"old_bettor":compare(old),"ranged_bettor":compare(&ranged)
        })
    );
}

#[test]
#[ignore = "exact flop all-in prices for two historical preflop lines"]
fn history_calibration() {
    let t = Table::enumerate();
    let a = history(true);
    let b = history(false);
    let bet = t.betting(&UNIFORM);
    let u = t.prices(&UNIFORM, &bet);
    let limp = t.prices(&a.bb, &bet);
    let raise = t.prices(&b.bb, &bet);
    verify_original(&t, &u, &limp, &raise);
    report("A", &t, &a, &limp, &bet, &u);
    report("B", &t, &b, &raise, &bet, &u);
}
