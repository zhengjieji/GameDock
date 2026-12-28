//! Historical public information at decision time, independent of the deal.
//! No cards, names, text, future board or other players' private information.
use super::{Hand, Kind, Stakes};
use rand::seq::SliceRandom;
use std::sync::Arc;

#[cfg(test)]
mod tests;

// False is omitted for normal live and read-only study saves. Skipping
// this field unconditionally would restore a scratch hand as a live deal.
pub(super) fn reject_simulation<S: serde::Serializer>(_: &bool, _: S) -> Result<S::Ok, S::Error> {
    Err(serde::ser::Error::custom("Cannot persist a simulated hand"))
}

fn fresh_deck(
    cards: impl Iterator<Item = u8>,
    rng: &mut impl rand::Rng,
) -> Result<Vec<u8>, String> {
    let mut used = 0_u64;
    for id in cards {
        if id >= 52 || used & (1 << id) != 0 {
            return Err("Invalid or overlapping hypothetical cards".into());
        }
        used |= 1 << id;
    }
    let mut deck: Vec<u8> = (0..52).filter(|&c| used & (1 << c) == 0).collect();
    deck.shuffle(rng);
    Ok(deck)
}

#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct PublicStack {
    pub bet: u64,
    pub stack: u64,
    pub folded: bool,
}

/// One public betting decision. No holding, future board, log or deck
/// can be accessed through this projection.
#[derive(Clone, Copy)]
pub struct PublicDecision<'a> {
    pub stakes: Stakes,
    pub button: usize,
    pub seat: usize,
    pub seats: &'a [PublicStack],
    pub pot: u64,
    pub call: u64,
    pub full_raise: Option<(u64, u64)>,
    /// All-in as a bet or raise. Short calls count as calls.
    pub can_jam: bool,
}

#[derive(Clone)]
pub struct Observation {
    pub stakes: Stakes,
    pub button: usize,
    pub seat: usize,
    pub board_len: usize,
    pub seats: Vec<PublicStack>,
    pub pot: u64,
    pub call: u64,
    pub full_raise: Option<(u64, u64)>,
    pub can_jam: bool,
    pub raises_before: usize,
    pub action: &'static str,
    pub to: u64,
}

impl Observation {
    /// Public inputs at the instant before the observed action.
    pub fn public_decision(&self) -> PublicDecision<'_> {
        PublicDecision {
            stakes: self.stakes,
            button: self.button,
            seat: self.seat,
            seats: &self.seats,
            pot: self.pot,
            call: self.call,
            full_raise: self.full_raise,
            can_jam: self.can_jam,
        }
    }

    /// Gross pot this actor can contest after calling, before rake or future
    /// action. This is the historical denominator used by Hand::call_odds.
    /// Dead chips and earlier all-ins still count. A player who can act has
    /// covered every previous street, and no player carried a larger paid
    /// amount across its close. Only this street's bets can exceed the cap.
    /// Deriving it here keeps existing public snapshots and saves usable.
    pub fn contestable_after_call(&self) -> u64 {
        let cap = self.seats[self.seat].bet + self.call;
        let excess: u64 = self.seats.iter().map(|s| s.bet.saturating_sub(cap)).sum();
        self.pot + self.call - excess
    }
}

impl Hand {
    /// Highest total street bet an opponent who can still act can match.
    /// A seat already all-in cannot respond to a new bet. Antes and past
    /// streets do not increase the total an opponent can put in this street.
    pub fn cover_to(&self) -> Option<u64> {
        let actor = self.next?;
        self.seats
            .iter()
            .enumerate()
            .filter(|(i, p)| *i != actor && !p.folded && p.stack > 0)
            .map(|(_, p)| p.bet + p.stack)
            .max()
    }

    /// Query the current preflop decision without reading private cards or
    /// reconstructing a timeline. Also works during a simulated trajectory.
    /// The short seat list is borrowed from a stack buffer for this call.
    pub fn with_public_preflop<T>(&self, visit: impl FnOnce(PublicDecision<'_>) -> T) -> Option<T> {
        let seat = self.next?;
        if !self.board.is_empty() {
            return None;
        }
        let mut seats = [PublicStack::default(); 9];
        let mut pot = 0;
        for (out, p) in seats.iter_mut().zip(&self.seats) {
            *out = PublicStack {
                bet: p.bet,
                stack: p.stack,
                folded: p.folded,
            };
            pot += p.paid;
        }
        let legal = self.options(seat);
        Some(visit(PublicDecision {
            stakes: self.stakes,
            button: self.button,
            seat,
            seats: &seats[..self.seats.len()],
            pot,
            call: legal.call,
            full_raise: legal.full_raise,
            can_jam: legal.all_in && legal.call < seats[seat].stack,
        }))
    }

    /// Exact public identity of a replayable preflop decision. The history
    /// is significant even when two lines reach the same current stacks.
    /// Never include any hole cards, private deck, or free-form log text.
    pub fn public_preflop_key(&self) -> Option<Vec<u8>> {
        if !self.board.is_empty() || self.simulation {
            return None;
        }
        let line = self.observations()?;
        let moves: Vec<_> = line.iter().map(|o| (o.seat, o.action, o.to)).collect();
        serde_json::to_vec(&(
            self.stakes,
            self.button,
            self.next?,
            self.price,
            self.last_raise,
            &self.seats,
            moves,
        ))
        .ok()
    }

    /// Remaining uncommitted chips, including any applied refunds and payouts.
    pub fn chips_at(&self, seat: usize) -> Option<u64> {
        self.seats.get(seat).map(|s| s.stack)
    }

    /// Redeal every private card for offline play from the current public
    /// decision. Supply one hypothetical holding for every seat, including
    /// the actor and any folders. No source holding, burn or deck is read.
    /// The resulting simulation cannot be saved as a live hand.
    pub fn sample_public(
        &self,
        holes: &[[u8; 2]],
        rng: &mut impl rand::Rng,
    ) -> Result<Self, String> {
        if self.next.is_none() || holes.len() != self.seats.len() {
            return Err("Expected a decision and one hypothetical holding per seat".into());
        }
        let deck = fresh_deck(
            self.board.iter().chain(holes.iter().flatten()).copied(),
            rng,
        )?;
        Ok(self.scratch(holes.to_vec(), deck))
    }

    /// The complete line of resolved decisions up to the current turn.
    /// Decline incomplete timelines, including older saves without events.
    pub fn observations(&self) -> Option<Arc<[Observation]>> {
        if self.simulation {
            return self.observed.clone();
        }
        self.next?;
        let history = self.history.as_ref()?;
        let mut line = Vec::new();
        let mut raises = 0;
        for frames in history.windows(2) {
            let f = &frames[0];
            let Some(i) = f.next else {
                raises = 0;
                continue;
            };
            if frames[1].event_len <= f.event_len {
                return None;
            }
            let e = self.events.get(f.event_len)?;
            if e.seat != Some(i) {
                return None;
            }
            let action = match e.kind {
                Kind::Fold => "fold",
                Kind::Check => "check",
                Kind::Call => "call",
                Kind::Bet | Kind::Raise => "raise_to",
                _ => return None,
            };
            let l = f.legal?;
            line.push(Observation {
                stakes: self.stakes,
                button: self.button,
                seat: i,
                board_len: f.board_len,
                seats: f
                    .seats
                    .iter()
                    .map(|s| PublicStack {
                        bet: s.bet,
                        stack: s.stack,
                        folded: s.folded,
                    })
                    .collect(),
                pot: f.seats.iter().map(|s| s.paid).sum(),
                call: l.call,
                full_raise: l.full_raise,
                can_jam: l.all_in && l.call < f.seats[i].stack,
                raises_before: raises,
                action,
                to: e.to,
            });
            raises += usize::from(action == "raise_to");
        }
        Some(line.into())
    }

    /// Build a simulation from externally sampled, mutually disjoint hypothetical
    /// holdings. Unspecified seats receive uniform cards. Always redeal from a
    /// fresh deck, even if the source is already a hypothetical hand.
    pub fn sample_hypotheses(
        &self,
        viewer: usize,
        hypotheses: &[Option<[u8; 2]>],
        rng: &mut impl rand::Rng,
    ) -> Result<Self, String> {
        self.sample_hypotheses_observed(viewer, hypotheses, rng, |_| {})
    }

    /// Observe the fresh hypothetical assignment before play. Only the
    /// actor's own cards survive from the source hand. In particular the
    /// callback never sees another player's real cards or the runout.
    pub fn sample_hypotheses_observed(
        &self,
        viewer: usize,
        hypotheses: &[Option<[u8; 2]>],
        rng: &mut impl rand::Rng,
        observe: impl FnOnce(&[[u8; 2]]),
    ) -> Result<Self, String> {
        if self.next != Some(viewer)
            || hypotheses.len() != self.seats.len()
            || hypotheses[viewer].is_some()
        {
            return Err("Expected actor and one slot per seat with an empty actor slot".into());
        }
        let known = self.holes[viewer];
        let mut deck = fresh_deck(
            known
                .iter()
                .chain(&self.board)
                .chain(hypotheses.iter().flatten().flatten())
                .copied(),
            rng,
        )?;
        let holes: Vec<_> = hypotheses
            .iter()
            .enumerate()
            .map(|(i, pair)| {
                if i == viewer {
                    known
                } else {
                    pair.unwrap_or_else(|| [deck.pop().unwrap(), deck.pop().unwrap()])
                }
            })
            .collect();
        observe(&holes);
        Ok(self.scratch(holes, deck))
    }
}
