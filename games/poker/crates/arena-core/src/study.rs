use super::{Hand, Stakes};

#[cfg(test)]
mod tests;

/// A voluntary action in a completed hand's public history. Forced posts,
/// dealing and collection are derived by the engine, never supplied here.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct StudyAction {
    pub seat: usize,
    /// One of fold, check, call, raise_to or all_in.
    pub action: String,
    /// Total live contribution on this street for raise_to, otherwise zero.
    pub to: u64,
}

impl Hand {
    /// Reconstruct one offline decision, excluding the answer itself. Supply
    /// stacks before forced bets, the acting seat's cards and only the board
    /// visible at this decision. The returned hand cannot be played directly.
    /// Use sample_for (or another sampler) to deal unknowns before a rollout.
    pub fn from_study(
        stacks: Vec<u64>,
        button: usize,
        stakes: Stakes,
        viewer: usize,
        hole: [u8; 2],
        board: &[u8],
        history: &[StudyAction],
    ) -> Result<Self, String> {
        let n = stacks.len();
        if viewer >= n || !matches!(board.len(), 0 | 3..=5) || history.len() > 256 {
            return Err("Invalid study seat, board length or history length".into());
        }
        let mut used = 0_u64;
        for &id in hole.iter().chain(board) {
            if id >= 52 || used & (1 << id) != 0 {
                return Err("Invalid or overlapping study cards".into());
            }
            used |= 1 << id;
        }
        // Keep an internally valid permutation, including burns. The dealer
        // validates seat count and button before invoking this private hook.
        // Unknown slots are placeholders. Samplers always deal from scratch.
        let mut hand = Self::deal(stacks, button, stakes, |deck| {
            let mut place = |draw: usize, card: u8| {
                let from = deck.iter().position(|&c| c == card).unwrap();
                deck.swap(51 - draw, from);
            };
            // Two clockwise rounds starting left of the button.
            let first = (viewer + n - button - 1) % n;
            place(first, hole[0]);
            place(first + n, hole[1]);
            // After the holes, burn before each street.
            for (draw, &card) in [1, 2, 3, 5, 7].into_iter().zip(board) {
                place(2 * n + draw, card);
            }
        })?;
        for (index, row) in history.iter().enumerate() {
            if hand.next != Some(row.seat) || hand.board.len() > board.len() {
                return Err(format!("Unexpected seat or street at study action {index}"));
            }
            if row.action != "raise_to" && row.to != 0 {
                return Err(format!("Unexpected amount at study action {index}"));
            }
            let seat = &hand.seats[row.seat];
            // A public bet/raise may be an all-in below the minimum full
            // raise. Let act enforce reopening and dry-side-pot rules.
            let jam =
                row.action == "raise_to" && row.to > hand.price && row.to == seat.bet + seat.stack;
            let (action, to) = if jam {
                ("all_in", 0)
            } else {
                (row.action.as_str(), row.to)
            };
            hand.act(row.seat, action, to)
                .map_err(|e| format!("Invalid study action {index}: {e}"))?;
        }
        if hand.next != Some(viewer) || hand.board != board || hand.holes[viewer] != hole {
            return Err("Study history does not reach the requested decision".into());
        }
        hand.study_only = true;
        Ok(hand)
    }
}
