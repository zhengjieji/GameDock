use super::{Hand, Seat, Value};

/// Public chips the acting seat can contest by checking or calling now.
/// Pending players count wherever they could still match the contribution.
/// Their possible future calls never increase the displayed amounts.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct CallLayers {
    /// Gross pot after the call, capped at this player's contribution.
    pub gross: u64,
    /// Amount facing k other live seats at index k, after cumulative capped
    /// rake assuming a showdown. Index zero includes any guaranteed return.
    pub net: [u64; 9],
    split: bool,
}

impl CallLayers {
    /// At least one live opponent cannot match the viewer's contribution.
    pub fn has_short_opponents(&self) -> bool {
        self.split
    }

    /// Reconstruct the acting seat's layers from a redacted policy view.
    /// No private cards, board, log, or deal history are required. Old
    /// views without the public payment/fee information return None.
    pub fn from_view(view: &Value, viewer: usize) -> Option<Self> {
        let rows = view["seats"].as_array()?;
        if !(2..=9).contains(&rows.len())
            || viewer >= rows.len()
            || view["actor"].as_u64()? != viewer as u64
        {
            return None;
        }
        let call = view["legal"]["call_add"].as_u64()?;
        let bps = view["rake_bps"].as_u64()?;
        let limit = view["rake_cap"].as_u64()?;
        if bps > 10_000 || (bps > 0 && limit == 0) {
            return None;
        }
        let mut seats: [Seat; 9] = std::array::from_fn(|_| Seat {
            paid: 0,
            stack: 0,
            bet: 0,
            folded: false,
            acted_at: None,
        });
        let mut total = 0_u64;
        for (row, out) in rows.iter().zip(&mut seats) {
            out.paid = row["paid"].as_u64()?;
            out.stack = row["stack"].as_u64()?;
            total = total.checked_add(out.paid)?.checked_add(out.stack)?;
            out.folded = match row["state"].as_str()? {
                "folded" => true,
                "active" if out.stack > 0 => false,
                "all_in" if out.stack == 0 => false,
                _ => return None,
            };
        }
        if !seats[viewer].active()
            || call > seats[viewer].stack
            || !seats[..rows.len()]
                .iter()
                .enumerate()
                .any(|(i, p)| i != viewer && !p.folded)
        {
            return None;
        }
        Some(Self::from_seats(
            &seats[..rows.len()],
            viewer,
            call,
            bps,
            limit,
        ))
    }

    /// Share of the available net pot if all eligible seats were equally
    /// likely to win each layer. A return belongs entirely to the caller.
    /// Keep the exact single-field fraction regardless of rake or rounding.
    pub fn fair_share(&self, opponents: usize) -> f64 {
        let equal = 1. / (opponents + 1) as f64;
        if !self.split {
            return equal;
        }
        let mut net = 0;
        let mut chips = 0.;
        for (k, &amount) in self.net.iter().enumerate() {
            if amount != 0 {
                net += amount;
                chips += amount as f64 / (k + 1) as f64;
            }
        }
        if net == 0 {
            equal
        } else {
            chips / net as f64
        }
    }

    /// Adjust a policy's equity for rake and short opponents. Supply the number of
    /// live opponents from the decision and a showdown share against k of
    /// them. The callback is never invoked for k = 0.
    ///
    /// The policy compares net expected chips to gross call odds. Charging
    /// the fee only when a short player is present would overvalue calls
    /// at the same table as soon as the short player folds.
    pub fn equity(&self, opponents: usize, mut share: impl FnMut(usize) -> f64) -> f64 {
        if self.gross == 0 || opponents == 0 {
            return 1.;
        }
        if !self.split && self.net.get(opponents) == Some(&self.gross) {
            return share(opponents);
        }
        let mut chips = self.net[0] as f64;
        // Largest field first so the same set of equity probes can cover
        // every smaller field by dropping a suffix of hypothetical hands.
        for (k, &amount) in self.net.iter().enumerate().skip(1).rev() {
            if amount != 0 {
                chips += amount as f64 * share(k);
            }
        }
        chips / self.gross as f64
    }
}

impl Hand {
    /// Seats in deepest-first contribution order, without revealing cards.
    /// A layer against k other live players in call_layers is contested by
    /// the first k entries. Unused positions contain u8::MAX.
    pub fn opposing_seats(&self, viewer: usize) -> [u8; 8] {
        let mut order = [u8::MAX; 8];
        if viewer >= self.seats.len() {
            return order;
        }
        let mut n = 0;
        for (i, p) in self.seats.iter().enumerate() {
            if i == viewer || p.folded {
                continue;
            }
            let mut slot = n;
            while slot > 0 {
                let earlier = &self.seats[order[slot - 1] as usize];
                if earlier.paid + earlier.stack >= p.paid + p.stack {
                    break;
                }
                order[slot] = order[slot - 1];
                slot -= 1;
            }
            order[slot] = i as u8;
            n += 1;
        }
        order
    }

    /// Estimate the field for each pot layer from the public action alone.
    /// Includes dead money, excludes higher side pots and counts an uncalled
    /// excess guaranteed to return separately from the raked showdown pot.
    /// The actual settlement can change with subsequent calls and folds.
    pub fn call_layers(&self, viewer: usize) -> Option<CallLayers> {
        if self.next != Some(viewer) {
            return None;
        }
        let actor = &self.seats[viewer];
        let call = (self.price - actor.bet).min(actor.stack);
        Some(CallLayers::from_seats(
            &self.seats,
            viewer,
            call,
            self.stakes.rake_bps,
            self.stakes.rake_cap,
        ))
    }
}

impl CallLayers {
    fn from_seats(seats: &[Seat], viewer: usize, call: u64, bps: u64, limit: u64) -> Self {
        let cap = seats[viewer].paid + call;
        let mut gross = cap;
        let mut opponents = 0;
        let mut short = [0; 8];
        let mut count = 0;
        for (i, s) in seats.iter().enumerate() {
            if i == viewer {
                continue;
            }
            gross += s.paid.min(cap);
            if !s.folded {
                opponents += 1;
                let limit = s.paid + s.stack;
                if limit < cap {
                    short[count] = limit;
                    count += 1;
                }
            }
        }

        let after_rake = |pot: u64| {
            let fee = (u128::from(pot) * u128::from(bps) / 10_000) as u64;
            pot - fee.min(limit)
        };
        let mut net = [0; 9];
        let mut previous = 0;
        short[..count].sort_unstable();
        for (j, &level) in short[..count].iter().enumerate() {
            if j == 0 || level != short[j - 1] {
                let mut pot = level;
                for (i, s) in seats.iter().enumerate() {
                    if i != viewer {
                        pot += s.paid.min(level);
                    }
                }
                let total = after_rake(pot);
                net[opponents] = total - previous;
                previous = total;
            }
            opponents -= 1;
        }
        // A nominal blind can exceed what every other player can cover.
        // Returned chips are never subject to rake.
        let refund = if opponents == 0 {
            let mut matched = short[count - 1];
            for s in seats {
                if s.folded {
                    matched = matched.max(s.paid);
                }
            }
            cap.saturating_sub(matched)
        } else {
            0
        };
        net[opponents] = after_rake(gross - refund) - previous + refund;
        CallLayers {
            gross,
            net,
            split: count != 0,
        }
    }
}

#[cfg(test)]
mod tests;
