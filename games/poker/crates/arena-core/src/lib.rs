//! A single no-limit hold'em hand with integer chips, two live blinds,
//! optional individual antes and optional capped rake.
//! Seats are dense indices in clockwise order. The host chooses the button and
//! authenticates the viewer before returning a snapshot to a client.

mod call_layers;
mod evaluator;
mod events;
mod observation;
mod settlement;
mod showdown;
mod study;
#[cfg(test)]
mod tests;

pub use call_layers::CallLayers;
pub use evaluator::hand_rank;
use evaluator::notation;
use events::{Event, Kind};
pub use observation::{Observation, PublicDecision, PublicStack};
use rand::seq::SliceRandom;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
pub use showdown::{ShowdownBoard, ShowdownRank};
pub use study::StudyAction;

#[derive(Clone, Copy, Serialize, Deserialize)]
struct Seat {
    stack: u64,
    bet: u64,
    paid: u64,
    folded: bool,
    // Last price this player acted on this street. Forced blinds don't count.
    acted_at: Option<u64>,
}

impl Seat {
    fn active(&self) -> bool {
        !self.folded && self.stack > 0
    }

    fn commit(&mut self, amount: u64) {
        self.stack -= amount;
        self.bet += amount;
        self.paid += amount;
    }
}

#[derive(Clone, Copy, Serialize, Deserialize)]
struct Options {
    call: u64,
    full_raise: Option<(u64, u64)>,
    all_in: bool,
}

/// Integer chip units. Rake is in basis points with a per-hand chip cap.
#[derive(Clone, Copy, Default, Serialize, Deserialize)]
pub struct Stakes {
    pub sb: u64,
    pub bb: u64,
    pub ante: u64,
    pub rake_bps: u64,
    pub rake_cap: u64,
}

/// A small actor-only snapshot for simulated decisions. No references to the
/// deal, hidden opponents, the future board or any other player's legal menu.
#[derive(Clone, Copy)]
pub struct Decision<'a> {
    pub hole: [u8; 2],
    pub board: &'a [u8],
    pub opponents: usize,
    pub bb: u64,
    pub on_button: bool,
    pub pot: u64,
    pub stack: u64,
    pub bet: u64,
    pub call: u64,
    pub full_raise: Option<(u64, u64)>,
    pub all_in: bool,
}

// Includes the settlement frame, which is rendered from the final state.
const MAX_REPLAY_FRAMES: usize = 1024;

// The board, log and public events are append-only. Each frame needs only
// their lengths, never a copy of the timeline, private cards or deck.
#[derive(Clone, Serialize, Deserialize)]
struct Frame {
    seats: Vec<Seat>,
    board_len: usize,
    log_len: usize,
    #[serde(default)]
    event_len: usize,
    next: Option<usize>,
    legal: Option<Options>,
}

/// The deck and private cards are deliberately absent from public fields,
/// the activity log and generic serialization. The explicit serde adapter
/// is for private server-side persistence only, never for client responses.
#[derive(Clone, Serialize, Deserialize)]
#[serde(remote = "Hand")]
pub struct Hand {
    seats: Vec<Seat>,
    holes: Vec<[u8; 2]>,
    deck: Vec<u8>,
    board: Vec<u8>,
    button: usize,
    next: Option<usize>,
    stakes: Stakes,
    rake: u64,
    price: u64,
    last_raise: u64,
    log: Vec<String>,
    // Older saved hands only have a log. Keep those frames as-is and
    // start emitting structured events at the next real action.
    #[serde(default)]
    events: Vec<Event>,
    #[serde(
        skip_deserializing,
        skip_serializing_if = "std::ops::Not::not",
        serialize_with = "observation::reject_simulation"
    )]
    simulation: bool,
    // A reconstructed observation has no real deal. Keep it read-only, even
    // through the private persistence adapter. Live saves remain unchanged.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    study_only: bool,
    // Counterfactual root only. This public projection is never persisted or
    // included in a seat view and is discarded on entering a rollout branch.
    #[serde(skip)]
    observed: Option<std::sync::Arc<[Observation]>>,
    // Board visible when the last simulated action was committed. Later
    // cards may be integrated out once no further decisions are possible.
    #[serde(skip)]
    locked_board: usize,
    payouts: Vec<u64>,
    history: Option<Vec<Frame>>,
}

/// One branch at a time per worker. Buffers never become real, serializable
/// hands. No state is retained across draws except vector capacity.
#[derive(Default)]
pub struct RolloutBuffer(Option<Hand>);

impl RolloutBuffer {
    pub fn reset(&mut self, sample: &Hand) -> Result<&mut Hand, String> {
        if !sample.simulation || sample.study_only {
            return Err("Expected a sampled hand".into());
        }
        let Some(ref mut branch) = self.0 else {
            return Ok(self.0.insert(sample.clone()));
        };
        // Destructure exhaustively so any new field must be accounted for.
        let Hand {
            seats,
            holes,
            deck,
            board,
            button,
            next,
            stakes,
            rake,
            price,
            last_raise,
            log,
            events,
            simulation,
            study_only,
            observed,
            locked_board,
            payouts,
            history,
        } = branch;
        seats.clone_from(&sample.seats);
        holes.clone_from(&sample.holes);
        deck.clone_from(&sample.deck);
        board.clone_from(&sample.board);
        *button = sample.button;
        *next = sample.next;
        *stakes = sample.stakes;
        *rake = sample.rake;
        *price = sample.price;
        *last_raise = sample.last_raise;
        log.clone_from(&sample.log);
        events.clone_from(&sample.events);
        *simulation = true;
        *study_only = false;
        observed.clone_from(&sample.observed);
        *locked_board = sample.locked_board;
        payouts.clone_from(&sample.payouts);
        history.clone_from(&sample.history);
        Ok(branch)
    }
}

impl Hand {
    /// Deal to 2–9 players. Stacks are before forced bets. A short blind can
    /// post its remaining chips without changing the nominal big blind.
    pub fn new(stacks: Vec<u64>, button: usize, sb: u64, bb: u64) -> Result<Self, String> {
        Self::with_rng(stacks, button, sb, bb, &mut rand::thread_rng())
    }

    /// Inject a deck RNG for repeatable local practice and tests. Replay with
    /// the same RNG implementation, seed and dependency versions. Live table
    /// servers should use Hand::new and keep the deal outside client control.
    pub fn with_rng<R: rand::Rng + ?Sized>(
        stacks: Vec<u64>,
        button: usize,
        sb: u64,
        bb: u64,
        rng: &mut R,
    ) -> Result<Self, String> {
        Self::with_stakes_rng(
            stacks,
            button,
            Stakes {
                sb,
                bb,
                ..Default::default()
            },
            rng,
        )
    }

    pub fn with_stakes(stacks: Vec<u64>, button: usize, stakes: Stakes) -> Result<Self, String> {
        Self::with_stakes_rng(stacks, button, stakes, &mut rand::thread_rng())
    }

    pub fn with_stakes_rng<R: rand::Rng + ?Sized>(
        stacks: Vec<u64>,
        button: usize,
        stakes: Stakes,
        rng: &mut R,
    ) -> Result<Self, String> {
        Self::deal(stacks, button, stakes, |deck| deck.shuffle(rng))
    }

    fn deal(
        stacks: Vec<u64>,
        button: usize,
        stakes: Stakes,
        prepare_deck: impl FnOnce(&mut [u8]),
    ) -> Result<Self, String> {
        let Stakes {
            sb,
            bb,
            ante,
            rake_bps,
            rake_cap,
        } = stakes;
        let n = stacks.len();
        if !(2..=9).contains(&n) || button >= n {
            return Err("Expected 2 to 9 seats and a seated button".into());
        }
        // All visible totals must remain exactly representable by JS clients.
        const MAX: u64 = (1 << 53) - 1;
        let total: u128 = stacks.iter().copied().map(u128::from).sum();
        if stacks.contains(&0) || total > u128::from(MAX) || sb == 0 || sb > bb || bb > MAX {
            return Err("Invalid blind amounts or stacks".into());
        }
        if ante > MAX || rake_cap > MAX || rake_bps > 10_000 || (rake_bps > 0 && rake_cap == 0) {
            return Err("Invalid ante or rake".into());
        }
        let mut deck: Vec<u8> = (0..52).collect();
        prepare_deck(&mut deck);
        let seats: Vec<_> = stacks
            .into_iter()
            .map(|stack| Seat {
                stack,
                bet: 0,
                paid: 0,
                folded: false,
                acted_at: None,
            })
            .collect();
        let small = if n == 2 { button } else { (button + 1) % n };
        let big = (small + 1) % n;
        let mut holes = vec![[0, 0]; n];
        for round in 0..2 {
            for i in 1..=n {
                holes[(button + i) % n][round] = deck.pop().unwrap();
            }
        }
        let mut hand = Self {
            seats,
            holes,
            deck,
            board: Vec::with_capacity(5),
            button,
            next: None,
            stakes,
            rake: 0,
            price: bb,
            last_raise: bb,
            log: Vec::new(),
            events: Vec::new(),
            simulation: false,
            study_only: false,
            observed: None,
            locked_board: 0,
            payouts: vec![0; n],
            history: Some(vec![]),
        };
        if ante != 0 {
            for i in 0..n {
                let s = &mut hand.seats[i];
                // Dead money contributes to the pot, never to a live call.
                let amount = ante.min(s.stack);
                s.stack -= amount;
                s.paid += amount;
                hand.record(Kind::Ante, Some(i), amount, None);
                hand.log.push(format!("Seat {} posts ante {amount}", i + 1));
            }
        }
        for (i, name, blind, kind) in [
            (small, "SB", sb, Kind::SmallBlind),
            (big, "BB", bb, Kind::BigBlind),
        ] {
            let paid = blind.min(hand.seats[i].stack);
            hand.seats[i].commit(paid);
            if paid > 0 {
                hand.record(kind, Some(i), paid, None);
            }
            hand.log.push(format!("Seat {} posts {name} {paid}", i + 1));
        }
        hand.advance(big);
        Ok(hand)
    }

    /// None means all payouts have already been applied.
    pub fn actor(&self) -> Option<usize> {
        self.next
    }

    pub fn stacks(&self) -> Vec<u64> {
        self.seats.iter().map(|s| s.stack).collect()
    }

    /// Read one public stack without allocating a table-wide vector.
    pub fn stack_at(&self, seat: usize) -> Option<u64> {
        self.seats.get(seat).map(|s| s.stack)
    }

    /// Quote a waiting seat's current call and whether it has a check
    /// coming if nobody increases the price. A blind is not a prior action.
    pub fn waiting_price(&self, seat: usize) -> Option<(u64, bool)> {
        let s = self.seats.get(seat)?;
        if self.next? == seat || !s.active() {
            return None;
        }
        let add = self.price.saturating_sub(s.bet).min(s.stack);
        Some((add, add == 0 && s.acted_at.is_none()))
    }

    /// Public dealer position, used for clockwise odd-chip allocation.
    pub fn button(&self) -> usize {
        self.button
    }

    /// Current call price divided by chips this seat can actually contest
    /// after calling, before future bets and rake. Unmatched overbets and
    /// higher side pots are excluded. Folded players' dead chips still count.
    pub fn call_odds(&self, viewer: usize) -> Option<f64> {
        if self.next != Some(viewer) {
            return None;
        }
        let seat = &self.seats[viewer];
        let call = (self.price - seat.bet).min(seat.stack);
        if call == 0 {
            return Some(0.);
        }
        let cap = seat.paid + call;
        let available = call + self.seats.iter().map(|s| s.paid.min(cap)).sum::<u64>();
        Some(call as f64 / available as f64)
    }

    pub fn decision(&self, viewer: usize) -> Option<Decision<'_>> {
        if self.next != Some(viewer) {
            return None;
        }
        let legal = self.options(viewer);
        let seat = &self.seats[viewer];
        Some(Decision {
            hole: self.holes[viewer],
            board: &self.board,
            opponents: self.seats.iter().filter(|s| !s.folded).count() - 1,
            bb: self.stakes.bb,
            on_button: self.button == viewer,
            pot: self.seats.iter().map(|s| s.paid).sum(),
            stack: seat.stack,
            bet: seat.bet,
            call: legal.call,
            full_raise: legal.full_raise,
            all_in: legal.all_in,
        })
    }

    /// Create a counterfactual hand from public betting state and this actor's
    /// cards. Start with a canonical deck: even the identities of prior burns,
    /// folded holdings and the order of undealt cards must not affect a sample.
    /// This scratch hand has neither the original log nor a replay timeline.
    pub fn sample_for(&self, viewer: usize, rng: &mut impl rand::Rng) -> Result<Self, String> {
        let mut sampled = self.sample_with(viewer, rng, |_, _, _, _| true)?;
        sampled.observed = self.observations();
        Ok(sampled)
    }

    /// Sample hypothetical holdings with bounded rejection. The predicate only
    /// sees candidates from a fresh deck, voluntary-action flag, street bet,
    /// and total contribution excluding the forced ante. No hidden state.
    pub fn sample_with(
        &self,
        viewer: usize,
        rng: &mut impl rand::Rng,
        mut accept: impl FnMut([u8; 2], bool, u64, u64) -> bool,
    ) -> Result<Self, String> {
        if self.next != Some(viewer) {
            return Err("Expected current actor".into());
        }
        let known = self.holes[viewer];
        let mut deck: Vec<u8> = (0..52)
            .filter(|c| !known.contains(c) && !self.board.contains(c))
            .collect();
        deck.shuffle(rng);
        let mut holes = vec![known; self.seats.len()];
        for (i, pair) in holes.iter_mut().enumerate() {
            if i != viewer {
                let seat = &self.seats[i];
                if !seat.folded {
                    let count = deck.len();
                    for _ in 0..24 {
                        let candidate = [deck[count - 1], deck[count - 2]];
                        if accept(
                            candidate,
                            seat.acted_at.is_some(),
                            seat.bet,
                            seat.paid.saturating_sub(self.stakes.ante),
                        ) {
                            break;
                        }
                        deck.partial_shuffle(rng, 2);
                    }
                }
                *pair = [deck.pop().unwrap(), deck.pop().unwrap()];
            }
        }
        Ok(self.scratch(holes, deck))
    }

    fn scratch(&self, holes: Vec<[u8; 2]>, deck: Vec<u8>) -> Self {
        Self {
            seats: self.seats.clone(),
            holes,
            deck,
            board: self.board.clone(),
            button: self.button,
            next: self.next,
            stakes: self.stakes,
            rake: 0,
            price: self.price,
            last_raise: self.last_raise,
            log: vec![],
            events: vec![],
            simulation: true,
            study_only: false,
            observed: None,
            locked_board: self.board.len(),
            payouts: vec![0; self.seats.len()],
            history: None,
        }
    }

    fn options(&self, i: usize) -> Options {
        let s = &self.seats[i];
        let call = (self.price - s.bet).min(s.stack);
        let cap = s.bet + s.stack;
        // Several short all-ins can cumulatively reopen betting. Evaluate
        // the increase since *this seat's* previous action, not the last bet.
        let reopened = s.acted_at.is_none_or(|v| self.price - v >= self.last_raise);
        let can_raise = reopened
            && self
                .seats
                .iter()
                .enumerate()
                .any(|(j, p)| i != j && p.active());
        let min = self.price + self.last_raise;
        Options {
            call,
            full_raise: (can_raise && min <= cap).then_some((min, cap)),
            all_in: can_raise || call == s.stack,
        }
    }

    /// Accept fold, check, call, raise_to (also used for an opening bet),
    /// or all_in. Only raise_to uses the amount, as a total for this street.
    /// No mutations occur on an illegal action.
    pub fn act(&mut self, seat: usize, action: &str, to: u64) -> Result<(), String> {
        if self.study_only {
            return Err("Sample unknown cards before playing a study hand".into());
        }
        if self.next != Some(seat) {
            return Err("Not this seat's turn".into());
        }
        let legal = self.options(seat);
        let s = &mut self.seats[seat];
        let add = match action {
            "fold" if legal.call > 0 => 0,
            "check" if legal.call == 0 => 0,
            "call" if legal.call > 0 => legal.call,
            "all_in" if legal.all_in => s.stack,
            "raise_to"
                if legal
                    .full_raise
                    .is_some_and(|(lo, hi)| (lo..=hi).contains(&to)) =>
            {
                to - s.bet
            }
            _ => return Err("Illegal action or amount".into()),
        };
        self.observed = None;
        self.locked_board = self.board.len();
        s.folded = action == "fold";
        s.commit(add);
        let kind = if s.folded {
            Kind::Fold
        } else if add == 0 {
            Kind::Check
        } else if s.bet <= self.price {
            Kind::Call
        } else {
            let kind = if self.price == 0 {
                Kind::Bet
            } else {
                Kind::Raise
            };
            self.last_raise = self.last_raise.max(s.bet - self.price);
            self.price = s.bet;
            kind
        };
        s.acted_at = Some(self.price);
        if !self.simulation {
            let text = match kind {
                Kind::Fold => "folds".into(),
                Kind::Check => "checks".into(),
                Kind::Call => format!("calls {add}"),
                Kind::Bet => format!("bets {}", s.bet),
                Kind::Raise => format!("raises to {}", s.bet),
                _ => unreachable!(),
            };
            let tag = if s.stack == 0 { " (all-in)" } else { "" };
            self.log.push(format!("Seat {} {text}{tag}", seat + 1));
            self.record(kind, Some(seat), add, None);
        }
        self.advance(seat);
        Ok(())
    }

    fn advance(&mut self, mut after: usize) {
        let n = self.seats.len();
        loop {
            if self.seats.iter().filter(|s| !s.folded).count() == 1 {
                self.finish(false);
                return;
            }
            let can_bet = self.seats.iter().filter(|s| s.active()).count() >= 2;
            if !can_bet {
                // No side action remains. A short BB requires matching only
                // the actual opposing chips, even if the nominal blind is larger.
                self.price = self.seats.iter().map(|s| s.bet).max().unwrap();
            }
            self.next = (1..=n).map(|d| (after + d) % n).find(|&i| {
                let s = &self.seats[i];
                s.active() && (s.bet < self.price || (can_bet && s.acted_at.is_none()))
            });
            if self.next.is_some() {
                self.capture();
                return;
            }
            self.refund();
            // Keep street boundaries even when all players are all-in.
            self.capture();
            self.collect();
            if self.board.len() == 5 {
                self.finish(true);
                return;
            }
            self.deal_street();
            after = self.button;
        }
    }

    fn deal_street(&mut self) {
        for s in &mut self.seats {
            s.acted_at = None;
        }
        self.price = 0;
        self.last_raise = self.stakes.bb;
        self.deck.pop(); // burn
        let (name, count, kind) = match self.board.len() {
            0 => ("Flop", 3, Kind::Flop),
            3 => ("Turn", 1, Kind::Turn),
            _ => ("River", 1, Kind::River),
        };
        let start = self.board.len();
        for _ in 0..count {
            self.board.push(self.deck.pop().unwrap());
        }
        if self.simulation {
            return;
        }
        self.record(kind, None, 0, None);
        let dealt = self.board[start..]
            .iter()
            .copied()
            .map(notation)
            .collect::<Vec<_>>();
        self.log.push(format!("{name} {}", dealt.join(" ")));
    }

    fn capture(&mut self) {
        let Some(history) = &self.history else {
            return;
        };
        if history.len() >= MAX_REPLAY_FRAMES - 1 {
            // Never publish a partial timeline. Drop prior snapshots without
            // affecting the live state, payouts, viewer filtering or action log.
            self.history = None;
            return;
        }
        let frame = Frame {
            seats: self.seats.clone(),
            board_len: self.board.len(),
            log_len: self.log.len(),
            event_len: self.events.len(),
            next: self.next,
            legal: self.next.map(|i| self.options(i)),
        };
        self.history.as_mut().unwrap().push(frame);
    }

    /// Return this viewer's sequence of decisions, street boundaries and
    /// settlement. Logs and events are deltas. No recording during live play or
    /// once a hand exceeds the replay limit (see view.replay_limited).
    pub fn replay(&self, viewer: usize) -> Vec<Value> {
        if self.next.is_some() {
            return vec![];
        }
        let Some(history) = &self.history else {
            return vec![];
        };
        let mut log_start = 0;
        let mut event_start = 0;
        let mut timeline = Vec::with_capacity(history.len() + 1);
        for frame in history {
            timeline.push(self.render(viewer, Some(frame), log_start, event_start));
            log_start = frame.log_len;
            event_start = frame.event_len;
        }
        timeline.push(self.render(viewer, None, log_start, event_start));
        timeline
    }

    /// Only the viewer sees their own hole cards. At a contested showdown all
    /// non-folded hands are public. Any out-of-range index yields a spectator view.
    pub fn view(&self, viewer: usize) -> Value {
        self.render(viewer, None, 0, 0)
    }

    /// A redacted input for bots that still read the betting log. Do not
    /// serialize the public animation timeline at every simulated decision.
    pub fn policy_view(&self, viewer: usize) -> Value {
        self.render(viewer, None, 0, self.events.len())
    }

    fn render(
        &self,
        viewer: usize,
        frame: Option<&Frame>,
        log_start: usize,
        event_start: usize,
    ) -> Value {
        let event_end = frame.map_or(self.events.len(), |f| f.event_len);
        let (seats, next, board_len, log_end, legal) = match frame {
            Some(f) => (&f.seats, f.next, f.board_len, f.log_len, f.legal),
            None => (
                &self.seats,
                self.next,
                self.board.len(),
                self.log.len(),
                self.next.map(|i| self.options(i)),
            ),
        };
        // A closed street can have no actor before showdown.
        let finished = frame.is_none() && next.is_none();
        let showdown = finished && seats.iter().filter(|s| !s.folded).count() > 1;
        let street = match (finished, board_len) {
            (true, _) => "finished",
            (_, 0) => "preflop",
            (_, 3) => "flop",
            (_, 4) => "turn",
            _ => "river",
        };
        let public_seats: Vec<_> = seats
            .iter()
            .enumerate()
            .map(|(i, s)| {
                let state = if s.folded {
                    "folded"
                } else if s.stack == 0 {
                    "all_in"
                } else {
                    "active"
                };
                let own = viewer == i && (!self.study_only || self.next == Some(i));
                let cards = if own || (showdown && !s.folded) {
                    self.holes[i].map(notation).to_vec()
                } else {
                    Vec::new()
                };
                let mut seat = json!({"stack": s.stack, "bet": s.bet, "paid": s.paid, "state": state, "cards": cards});
                if showdown && !s.folded {
                    seat["rank"] = json!(self.showdown_rank(i));
                }
                seat
            })
            .collect();
        let legal = legal.filter(|_| next == Some(viewer)).map(|options| {
            json!({
                "check": options.call == 0,
                "call_add": options.call,
                "min_raise_to": options.full_raise.map(|p| p.0),
                "max_raise_to": options.full_raise.map(|p| p.1),
                "all_in": options.all_in,
            })
        });
        let mut snapshot = json!({
            "street": street,
            "button": self.button,
            "actor": next,
            "board": self.board[..board_len].iter().copied().map(notation).collect::<Vec<_>>(),
            "pot": seats.iter().map(|s| s.paid).sum::<u64>(),
            "seats": public_seats,
            "legal": legal,
            "replay_limited": self.history.is_none(),
            "log": &self.log[log_start..log_end],
            "events": &self.events[event_start..event_end],
            "payouts": if finished { self.payouts.clone() } else { vec![0; seats.len()] },
            "rake": if finished { self.rake } else { 0 },
            "sb": self.stakes.sb,
            "bb": self.stakes.bb,
            "ante": self.stakes.ante,
            "rake_bps": self.stakes.rake_bps,
            "rake_cap": self.stakes.rake_cap,
        });
        if showdown {
            if let Some(visible) = self.public_lock() {
                snapshot["locked_board"] = json!(visible);
            }
        }
        snapshot
    }
}
