use super::{Deserialize, Hand, Serialize};

// Only public chip movements and street boundaries. There is intentionally
// no slot for a hand, deck, card, player identity or arbitrary log message.
#[derive(Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(super) enum Kind {
    Ante,
    SmallBlind,
    BigBlind,
    Fold,
    Check,
    Call,
    Bet,
    Raise,
    Return,
    Collect,
    Flop,
    Turn,
    River,
    Rake,
    Payout,
}

#[derive(Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
enum Street {
    Preflop,
    Flop,
    Turn,
    River,
}

#[derive(Clone, Copy, Serialize, Deserialize)]
pub(super) struct Event {
    pub(super) kind: Kind,
    street: Street,
    pub(super) seat: Option<usize>,
    amount: u64,
    pub(super) to: u64,
    all_in: bool,
    // Main pot is zero. One winner can receive multiple distinct pots.
    #[serde(skip_serializing_if = "Option::is_none")]
    pot_index: Option<usize>,
}

impl Hand {
    /// Reconstruct the board at the end of betting from the public record.
    /// The simulation-only locked_board cache is absent after a restart.
    /// A blind or ante can force a showdown before the first decision.
    pub(super) fn public_lock(&self) -> Option<usize> {
        self.events.iter().rev().find_map(|e| match e.kind {
            Kind::Fold | Kind::Check | Kind::Bet | Kind::Raise | Kind::Call => {
                Some(match e.street {
                    Street::Preflop => 0,
                    Street::Flop => 3,
                    Street::Turn => 4,
                    Street::River => 5,
                })
            }
            Kind::Ante | Kind::SmallBlind | Kind::BigBlind => Some(0),
            _ => None,
        })
    }

    pub(super) fn record(
        &mut self,
        kind: Kind,
        seat: Option<usize>,
        amount: u64,
        pot_index: Option<usize>,
    ) {
        if self.simulation {
            return;
        }
        let street = match self.board.len() {
            0 => Street::Preflop,
            3 => Street::Flop,
            4 => Street::Turn,
            _ => Street::River,
        };
        let player = seat.filter(|_| pot_index.is_none()).map(|i| &self.seats[i]);
        self.events.push(Event {
            kind,
            street,
            seat,
            amount,
            to: player.map_or(0, |s| s.bet),
            all_in: player.is_some_and(|s| s.stack == 0),
            pot_index,
        });
    }

    // Antes went directly to the pot. Only live bets still on the felt
    // after the uncalled portion was returned move to the centre now.
    pub(super) fn collect(&mut self) {
        let mut amount = 0;
        for seat in &mut self.seats {
            amount += std::mem::take(&mut seat.bet);
        }
        if amount > 0 {
            self.record(Kind::Collect, None, amount, None);
        }
    }
}
