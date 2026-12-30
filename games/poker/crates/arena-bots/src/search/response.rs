//! Same-street reactions in paired rollouts. A seat contributes its first
//! response only, while a branch follows every opponent response on the street.
//! Only committed batches contribute to the public counters.
use crate::book::class;
use serde_json::{json, Value};

// Declaration order is the precedence used to classify a branch.
#[derive(Clone, Copy, Default, Eq, Ord, PartialEq, PartialOrd)]
pub(super) enum Reaction {
    #[default]
    None,
    Check,
    Fold,
    Call,
    Raise,
}
use Reaction::{Call, Check, Fold, Raise};
impl Reaction {
    pub(super) fn from_action(action: &'static str) -> Self {
        match action {
            "raise_to" | "all_in" => Raise,
            "call" => Call,
            "fold" => Fold,
            "check" => Check,
            _ => unreachable!("Unexpected rollout action"),
        }
    }
    // Public matrix columns use action order, independent of branch precedence.
    fn column(self) -> usize {
        match self {
            Fold => 0,
            Check => 1,
            Call => 2,
            Raise => 3,
            Reaction::None => 4,
        }
    }
}
pub(super) const BRANCHES: [(Reaction, &str); 5] = [
    (Raise, "raise"),
    (Call, "call"),
    (Fold, "fold"),
    (Check, "check"),
    (Reaction::None, "none"),
];

#[derive(Clone, Copy, Default)]
struct Branch {
    count: usize,
    sum: f64,
    correction: f64,
}

impl Branch {
    fn add(&mut self, net: f64) {
        // Keep small fractional payouts when large wins and losses cancel.
        let next = self.sum + net;
        self.correction += if self.sum.abs() >= net.abs() {
            (self.sum - next) + net
        } else {
            (net - next) + self.sum
        };
        self.sum = next;
        self.count += 1;
    }
}

#[derive(Default)]
struct Pending {
    first: [Reaction; 9],
    strongest: Reaction,
    contributors: u16,
    net: Option<f64>,
}

struct Candidate {
    // Sole source of first-reply counts, indexed by seat, hand class and
    // public response column. A review is capped at 10,000 complete deals.
    by_class: Vec<Vec<[u32; 5]>>,
    branches: [Branch; 5],
    responder_counts: [Branch; 9],
}

// A worker owns only the replies for one deal. The much larger
// class matrices and compensated sums belong to the ordered reducer.
pub(super) struct Trace {
    viewer: usize,
    pending: Vec<Pending>,
    active: Option<usize>,
}
impl Trace {
    pub(super) fn new(viewer: usize, actions: usize) -> Self {
        Self {
            viewer,
            pending: (0..actions).map(|_| Pending::default()).collect(),
            active: None,
        }
    }
    pub(super) fn begin(&mut self, index: usize) {
        // Restarting after an interrupted comparison must never combine
        // observations from two different hypothetical deals.
        if self.active.is_some() || self.pending[index].net.is_some() {
            self.discard();
        }
        self.active = Some(index);
    }

    /// The caller stops recording at the next street and maps stack-capped
    /// calls to "call", leaving only aggressive all-ins here.
    pub(super) fn act(&mut self, seat: usize, action: &'static str) {
        if seat == self.viewer {
            return;
        }
        let reply = Reaction::from_action(action);
        let current = &mut self.pending[self.active.expect("missing candidate")];
        if current.first[seat] == Reaction::None {
            current.first[seat] = reply;
        }
        // Count a check-raise or a later overcall once, including when the
        // same opponent eventually folds to a further raise on this street.
        if matches!(reply, Call | Raise) {
            current.contributors |= 1 << seat;
        }
        current.strongest = current.strongest.max(reply);
    }

    /// Use the engine's final net payout, including refunds and side pots.
    pub(super) fn end(&mut self, value: f64) {
        let index = self.active.take().expect("missing candidate");
        self.pending[index].net = Some(value);
    }

    fn discard(&mut self) {
        self.active = None;
        for entry in &mut self.pending {
            *entry = Pending::default();
        }
    }
}

pub(super) struct Responses {
    viewer: usize,
    seats: usize,
    candidates: Vec<Candidate>,
}

impl Responses {
    pub(super) fn new(viewer: usize, seats: usize, actions: usize) -> Self {
        assert!((2..=9).contains(&seats) && viewer < seats);
        let candidates = (0..actions)
            .map(|_| Candidate {
                by_class: vec![vec![[0; 5]; 169]; seats],
                branches: [Branch::default(); 5],
                responder_counts: [Branch::default(); 9],
            })
            .collect();
        Self {
            viewer,
            seats,
            candidates,
        }
    }

    /// Cards are from the single hypothetical deal shared by this whole
    /// comparison. Retain only aggregate class counts, never the assignment.
    pub(super) fn commit_with_cards(&mut self, trace: &mut Trace, cards: &[[u8; 2]]) {
        assert_eq!(cards.len(), self.seats);
        assert_eq!(trace.viewer, self.viewer);
        assert_eq!(trace.pending.len(), self.candidates.len());
        if trace.active.is_some() || trace.pending.iter().any(|c| c.net.is_none()) {
            trace.discard();
            return;
        }
        let mut classes = [0; 9];
        for (seat, &pair) in cards.iter().enumerate() {
            if seat != self.viewer {
                classes[seat] = class(pair);
            }
        }
        for (c, reply) in self.candidates.iter_mut().zip(&mut trace.pending) {
            let sample = std::mem::take(reply);
            for (seat, counts) in c.by_class.iter_mut().enumerate() {
                if seat != self.viewer {
                    counts[classes[seat]][sample.first[seat].column()] += 1;
                }
            }
            let net = sample.net.unwrap();
            c.branches[sample.strongest as usize].add(net);
            c.responder_counts[sample.contributors.count_ones() as usize].add(net);
        }
    }

    pub(super) fn finish(&self) -> Value {
        Value::Array(
            self.candidates
                .iter()
                .map(|c| {
                    let mut seats = Vec::new();
                    let mut by_class = Vec::new();
                    for (seat, counts) in c.by_class.iter().enumerate() {
                        if seat == self.viewer {
                            continue;
                        }
                        let mut total = [0u32; 5];
                        for row in counts {
                            for (sum, n) in total.iter_mut().zip(row) {
                                *sum += *n;
                            }
                        }
                        let [fold, check, call, raise, unreached] = total;
                        seats.push(json!({
                            "seat":seat,"fold":fold,"check":check,"call":call,
                            "raise":raise,"unreached":unreached,
                        }));
                        if fold + check + call + raise != 0 {
                            by_class.push(json!({"seat":seat,"counts":counts}));
                        }
                    }
                    let branches = BRANCHES.map(|(reply, response)| {
                        let b = c.branches[reply as usize];
                        let mean = (b.count > 0).then(|| (b.sum + b.correction) / b.count as f64);
                        json!({"response": response, "count": b.count, "mean_ev": mean})
                    });
                    let mut result = json!({"seats": seats, "branches": branches});
                    result["by_class"] = Value::Array(by_class);
                    result["responder_counts"] = Value::Array(
                        c.responder_counts[..self.seats]
                            .iter()
                            .map(|b| {
                                let mean =
                                    (b.count > 0).then(|| (b.sum + b.correction) / b.count as f64);
                                json!({"count":b.count,"mean_ev":mean})
                            })
                            .collect(),
                    );
                    result
                })
                .collect(),
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use arena_core::{Hand, Stakes, StudyAction};
    use rand::{rngs::StdRng, SeedableRng};

    const DEAL: [[u8; 2]; 4] = [[48, 49], [44, 50], [0, 1], [51, 47]];

    fn play(r: &mut Trace, index: usize, actions: &[(usize, &'static str)], net: f64) {
        r.begin(index);
        for &(actor, action) in actions {
            r.act(actor, action);
        }
        r.end(net);
    }

    #[test]
    fn responder_counts_ignore_hero_and_count_each_later_caller_once() {
        let mut trace = Trace::new(1, 1);
        let mut tally = Responses::new(1, 4, 1);
        for (line, net) in [
            (vec![(0, "check"), (3, "fold"), (1, "raise_to")], -2.),
            (
                vec![
                    (0, "check"),
                    (2, "raise_to"),
                    (0, "call"),
                    (2, "all_in"),
                    (0, "fold"),
                ],
                4.,
            ),
            (vec![(2, "call"), (3, "all_in"), (2, "call")], 8.),
        ] {
            play(&mut trace, 0, &line, net);
            tally.commit_with_cards(&mut trace, &DEAL);
        }
        assert_eq!(
            tally.finish()[0]["responder_counts"],
            json!([
                {"count":1,"mean_ev":-2.},{"count":0,"mean_ev":null},
                {"count":2,"mean_ev":6.},{"count":0,"mean_ev":null},
            ])
        );
    }

    #[test]
    fn same_deal_reaches_the_same_hand_classes_for_all_candidates() {
        let mut r = Trace::new(1, 3);
        let mut tally = Responses::new(1, 4, 3);
        // AA, viewer, 22, AKs. Seat 3 checks then raises in candidate 0.
        play(
            &mut r,
            0,
            &[(3, "check"), (0, "raise_to"), (2, "fold"), (3, "all_in")],
            1.,
        );
        play(&mut r, 1, &[(2, "call"), (3, "fold")], -1.);
        play(&mut r, 2, &[], 0.);
        tally.commit_with_cards(&mut r, &DEAL);
        // Give seat 3 a different king so that its new class is AKo.
        let mut second = DEAL;
        second[3][1] = 46;
        play(&mut r, 0, &[(0, "call"), (2, "raise_to"), (0, "fold")], -4.);
        play(&mut r, 1, &[(0, "check"), (2, "check"), (3, "all_in")], 2.);
        play(&mut r, 2, &[], 0.);
        tally.commit_with_cards(&mut r, &second);
        let report = tally.finish();
        let a = &report[0]["by_class"];
        let b = &report[1]["by_class"];
        assert_eq!(report[2]["by_class"], json!([]));
        assert_eq!(a.as_array().unwrap().len(), 3);
        assert_eq!(b.as_array().unwrap().len(), 3);
        for (i, seat) in [0, 2, 3].into_iter().enumerate() {
            assert_eq!(a[i]["seat"], seat);
            assert_eq!(b[i]["seat"], seat);
            let totals = |row: &Value| {
                row["counts"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(|v| {
                        v.as_array()
                            .unwrap()
                            .iter()
                            .map(|n| n.as_u64().unwrap())
                            .sum::<u64>()
                    })
                    .collect::<Vec<_>>()
            };
            let draws = totals(&a[i]);
            assert_eq!(draws.len(), 169);
            assert_eq!(draws.iter().sum::<u64>(), 2);
            assert_eq!(draws, totals(&b[i]));
        }
        // AA = 0, 22 = 168, AKs = 1, AKo = 13 in the A-to-2 matrix.
        assert_eq!(a[0]["counts"][0], json!([0, 0, 1, 1, 0]));
        assert_eq!(b[0]["counts"][0], json!([0, 1, 0, 0, 1]));
        assert_eq!(a[1]["counts"][168], json!([1, 0, 0, 1, 0]));
        assert_eq!(b[1]["counts"][168], json!([0, 1, 1, 0, 0]));
        assert_eq!(a[2]["counts"][1], json!([0, 1, 0, 0, 0]));
        assert_eq!(a[2]["counts"][13], json!([0, 0, 0, 0, 1]));
        assert_eq!(b[2]["counts"][1], json!([1, 0, 0, 0, 0]));
        assert_eq!(b[2]["counts"][13], json!([0, 0, 0, 1, 0]));
    }

    #[test]
    fn discard_a_deadline_interrupted_batch_and_keep_candidate_order() {
        let mut r = Trace::new(1, 2);
        let mut tally = Responses::new(1, 3, 2);
        let empty = tally.finish();
        for result in empty.as_array().unwrap() {
            for b in result["branches"].as_array().unwrap() {
                assert_eq!(b["count"], 0);
                assert!(b["mean_ev"].is_null());
            }
        }
        play(&mut r, 0, &[(0, "all_in")], 100.);
        r.begin(1);
        r.act(2, "call");
        assert_eq!(tally.finish(), empty);
        tally.commit_with_cards(&mut r, &DEAL[..3]);
        assert_eq!(tally.finish(), empty);

        // A fresh, complete pair. Commit exactly once even if a caller
        // checks the result repeatedly or asks to commit again.
        play(&mut r, 1, &[(0, "check"), (1, "all_in")], -4.);
        play(&mut r, 0, &[], 2.5);
        assert_eq!(tally.finish(), empty);
        tally.commit_with_cards(&mut r, &DEAL[..3]);
        let saved = tally.finish();
        assert_eq!(
            saved[0]["branches"][4],
            json!({"response":"none","count":1,"mean_ev":2.5})
        );
        assert_eq!(
            saved[1]["branches"][3],
            json!({"response":"check","count":1,"mean_ev":-4.})
        );
        assert_eq!(saved[1]["seats"][0]["check"], 1);
        assert_eq!(saved[1]["seats"][1]["unreached"], 1);
        tally.commit_with_cards(&mut r, &DEAL[..3]);
        assert_eq!(saved, tally.finish());
        play(&mut r, 0, &[(2, "fold")], 300.);
        assert_eq!(saved, tally.finish());
    }

    #[test]
    fn later_opponent_aggression_changes_branch_but_not_first_reply() {
        let mut r = Trace::new(2, 1);
        let mut tally = Responses::new(2, 4, 1);
        play(
            &mut r,
            0,
            &[
                (3, "check"),
                (2, "raise_to"),
                (0, "call"),
                (1, "fold"),
                (3, "all_in"),
            ],
            -31.,
        );
        tally.commit_with_cards(&mut r, &DEAL);
        let out = tally.finish();
        assert_eq!(
            out[0]["seats"],
            json!([
                {"seat":0,"fold":0,"check":0,"call":1,"raise":0,"unreached":0},
                {"seat":1,"fold":1,"check":0,"call":0,"raise":0,"unreached":0},
                {"seat":3,"fold":0,"check":1,"call":0,"raise":0,"unreached":0}
            ])
        );
        assert_eq!(
            out[0]["branches"][0],
            json!({"response":"raise","count":1,"mean_ev":-31.})
        );
    }

    #[test]
    fn branch_means_reconstruct_the_overall_ev_and_seat_totals() {
        let mut r = Trace::new(0, 1);
        let mut tally = Responses::new(0, 4, 1);
        play(
            &mut r,
            0,
            &[(1, "raise_to"), (2, "call"), (1, "call")],
            7.125,
        );
        tally.commit_with_cards(&mut r, &DEAL);
        play(&mut r, 0, &[(1, "all_in"), (2, "fold")], -5.);
        tally.commit_with_cards(&mut r, &DEAL);
        play(&mut r, 0, &[(2, "call"), (3, "fold"), (0, "all_in")], 3.);
        tally.commit_with_cards(&mut r, &DEAL);
        play(&mut r, 0, &[(1, "check"), (3, "fold")], -10.);
        tally.commit_with_cards(&mut r, &DEAL);
        play(&mut r, 0, &[(1, "check"), (2, "check")], 0.5);
        tally.commit_with_cards(&mut r, &DEAL);
        play(&mut r, 0, &[], 0.);
        tally.commit_with_cards(&mut r, &DEAL);

        let out = tally.finish();
        let b = out[0]["branches"].as_array().unwrap();
        assert_eq!(b.len(), 5);
        let mut sum = 0.;
        let mut samples = 0;
        for (branch, name) in b.iter().zip(["raise", "call", "fold", "check", "none"]) {
            assert_eq!(branch["response"], name);
            let n = branch["count"].as_u64().unwrap();
            samples += n;
            sum += n as f64 * branch["mean_ev"].as_f64().unwrap();
        }
        assert_eq!(samples, 6);
        assert_eq!(sum, 7.125 - 5. + 3. - 10. + 0.5);
        assert_eq!(out[0]["seats"][0]["raise"], 2);
        for seat in out[0]["seats"].as_array().unwrap() {
            let n = ["fold", "check", "call", "raise", "unreached"]
                .iter()
                .map(|&k| seat[k].as_u64().unwrap())
                .sum::<u64>();
            assert_eq!(n, samples);
        }
    }

    #[test]
    fn a_fold_response_can_still_lose_the_main_pot() {
        let history = [
            (0, "call", 0),
            (1, "call", 0),
            (2, "check", 0),
            (1, "check", 0),
            (2, "check", 0),
            (0, "check", 0),
            (1, "check", 0),
            (2, "check", 0),
            (0, "check", 0),
            (1, "raise_to", 19),
            (2, "call", 0),
        ]
        .map(|(seat, action, to)| StudyAction {
            seat,
            action: action.into(),
            to,
        });
        let stakes = Stakes {
            sb: 2,
            bb: 5,
            ante: 0,
            rake_bps: 0,
            rake_cap: 0,
        };
        let root = Hand::from_study(
            vec![70, 24, 100],
            0,
            stakes,
            0,
            [0, 5],
            &[8, 17, 25, 34, 43],
            &history,
        )
        .unwrap();
        let mut h = root
            .sample_hypotheses(
                0,
                &[None, Some([48, 49]), Some([44, 45])],
                &mut StdRng::seed_from_u64(417),
            )
            .unwrap();
        let now = h.stacks()[0];
        let mut r = Trace::new(0, 1);
        let mut tally = Responses::new(0, 3, 1);
        r.begin(0);
        h.act(0, "raise_to", 49).unwrap();
        h.act(2, "fold", 0).unwrap();
        r.act(2, "fold");
        assert_eq!(h.actor(), None);
        // Seat 1 had already jammed with AA. The excess 30 comes back
        // to the viewer, but the other 19 goes to the all-in opponent.
        r.end(h.stacks()[0] as f64 - now as f64);
        tally.commit_with_cards(&mut r, &[[0, 5], [48, 49], [44, 45]]);
        let out = tally.finish();
        assert_eq!(out[0]["seats"][0]["unreached"], 1);
        assert_eq!(out[0]["seats"][1]["fold"], 1);
        assert_eq!(
            out[0]["branches"][2],
            json!({"response":"fold","count":1,"mean_ev":-19.})
        );
    }
}
