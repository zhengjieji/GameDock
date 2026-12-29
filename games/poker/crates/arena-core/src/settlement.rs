use super::{hand_rank, Hand, Kind};
use rand::seq::SliceRandom;

mod boards;
#[cfg(test)]
mod tests;

fn accept_holding(used: &mut u64, [a, b]: [u8; 2]) -> Result<[u8; 2], String> {
    if a >= 52 || b >= 52 || a == b {
        return Err("Invalid sampled opponent cards".into());
    }
    let pair = (1u64 << a) | (1u64 << b);
    if *used & pair != 0 {
        return Err("Sampled opponent cards overlap visible or assigned cards".into());
    }
    *used |= pair;
    Ok([a, b])
}

impl Hand {
    /// A call can be valued as a direct showdown only when it ends betting
    /// for the entire hand, including any action on future side pots.
    /// Does not inspect or deal private cards, even for a study prefix.
    pub fn call_ends_betting(&self, caller: usize) -> bool {
        if self.next != Some(caller) || self.seats[caller].bet >= self.price {
            return false;
        }
        let call = self.options(caller).call;
        let mut active = usize::from(self.seats[caller].stack > call);
        let mut actual = self.seats[caller].bet + call;
        let mut lowest = u64::MAX;
        for (i, p) in self.seats.iter().enumerate() {
            actual = actual.max(p.bet);
            if i != caller && p.active() {
                lowest = lowest.min(p.bet);
                active += 1;
            }
        }
        // Mirror advance() after the hypothetical call. A short blind
        // may leave the only active seat covering all actual bets.
        if active <= 1 {
            lowest >= actual
        } else {
            self.board.len() == 5 && lowest >= self.price
        }
    }

    /// Price a river call that closes the action. Fix only the caller's
    /// holding and the board. For each fresh uniform legal deal report the
    /// bettor's hypothetical cards and the caller's net change in chips.
    /// A false callback stops sampling. If a later player must still act
    /// there is no immediate payoff, so return without a callback.
    pub fn river_call_samples(
        &self,
        caller: usize,
        bettor: usize,
        limit: usize,
        rng: &mut impl rand::Rng,
        observe: impl FnMut([u8; 2], i64) -> bool,
    ) -> Result<(), String> {
        if self.board.len() != 5 {
            return Err("Expected a river decision".into());
        }
        self.closing_call_samples(caller, bettor, limit, rng, observe)
    }

    /// Sample the net payoff of a call that locks a postflop showdown.
    /// Returns no observations if another action could follow the call.
    /// Every deal replaces all unknown hands and future community cards.
    /// The callback receives only the simulated bettor's hand and the
    /// caller's profit relative to folding. Its likelihood calculation
    /// must only condition on cards visible at the time of the bet.
    pub fn closing_call_samples(
        &self,
        caller: usize,
        bettor: usize,
        limit: usize,
        rng: &mut impl rand::Rng,
        observe: impl FnMut([u8; 2], i64) -> bool,
    ) -> Result<(), String> {
        // The uniform path must still draw in seat order, even when
        // another live player's index precedes the bettor's.
        self.sample_closing_call::<false, false, _>(
            caller,
            bettor,
            limit,
            rng,
            |_, _, _| unreachable!(),
            observe,
        )
    }

    /// As [Self::closing_call_samples], with a custom distribution for the
    /// bettor. Each trial starts with only public cards and the caller's two
    /// cards blocked (bit `1 << card`). The sampler supplies one hypothetical
    /// holding, then all other live hands and the runout are uniform among
    /// the remaining cards. No original opponent holding or deck is read.
    ///
    /// An absent, invalid or blocked holding returns an error immediately,
    /// without resampling. Discard any earlier observations on error. No
    /// sampler is called if another betting decision can follow the call.
    pub fn closing_call_samples_with<R, S, F>(
        &self,
        caller: usize,
        bettor: usize,
        samples: usize,
        rng: &mut R,
        mut sampler: S,
        observe: F,
    ) -> Result<(), String>
    where
        R: rand::Rng,
        S: FnMut(u64, &mut R) -> Option<[u8; 2]>,
        F: FnMut([u8; 2], i64) -> bool,
    {
        self.sample_closing_call::<true, false, _>(
            caller,
            bettor,
            samples,
            rng,
            |mut used, rng, holes| {
                let pair = sampler(used, rng).ok_or("Bettor sampler returned no holding")?;
                holes[bettor] = accept_holding(&mut used, pair)?;
                Ok(used)
            },
            observe,
        )
    }

    /// Joint-range variant of [Self::closing_call_samples_with]. The sampler
    /// receives the same visible-card mask and proposes a full assignment
    /// indexed by the original seats. Every non-folded opponent, including
    /// a prior all-in, needs a valid disjoint pair. The caller's slot, folded
    /// slots and unused slots are ignored. Only the runout is then sampled.
    /// A missing or invalid assignment returns an error without retrying.
    pub fn closing_call_samples_from<R, S, F>(
        &self,
        caller: usize,
        bettor: usize,
        samples: usize,
        rng: &mut R,
        mut sampler: S,
        observe: F,
    ) -> Result<(), String>
    where
        R: rand::Rng,
        S: FnMut(u64, &mut R) -> Option<[[u8; 2]; 9]>,
        F: FnMut([u8; 2], i64) -> bool,
    {
        self.sample_closing_call::<true, true, _>(
            caller,
            bettor,
            samples,
            rng,
            |mut used, rng, holes| {
                let proposed =
                    sampler(used, rng).ok_or("Opponent sampler returned no assignment")?;
                for (i, seat) in self.seats.iter().enumerate() {
                    if i != caller && !seat.folded {
                        holes[i] = accept_holding(&mut used, proposed[i])?;
                    }
                }
                Ok(used)
            },
            observe,
        )
    }

    fn sample_closing_call<const CUSTOM: bool, const JOINT: bool, R: rand::Rng>(
        &self,
        caller: usize,
        bettor: usize,
        limit: usize,
        rng: &mut R,
        mut assign: impl FnMut(u64, &mut R, &mut [[u8; 2]; 9]) -> Result<u64, String>,
        mut observe: impl FnMut([u8; 2], i64) -> bool,
    ) -> Result<(), String> {
        if self.next != Some(caller)
            || !(3..=5).contains(&self.board.len())
            || !(1..=64).contains(&limit)
            || bettor == caller
            || self
                .seats
                .get(bettor)
                .is_none_or(|s| s.folded || s.bet != self.price)
            || self.seats[caller].bet >= self.price
        {
            return Err(
                "Expected a pending postflop call, current bettor and 1 to 64 deals".into(),
            );
        }
        // A live seat yet to match this price still gets a turn.
        // A seat that already paid the price has acted on this street.
        let call = self.options(caller).call;
        if !self.call_ends_betting(caller) {
            return Ok(());
        }
        let mut paid = [0; 9];
        for (i, p) in self.seats.iter().enumerate() {
            paid[i] = p.paid;
        }
        paid[caller] += call;
        // Match refund(): the largest contribution is capped by the
        // second largest, counting dead chips before charging any rake.
        let n = self.seats.len();
        let highest = (0..n).max_by_key(|&i| paid[i]).unwrap();
        let matched = (0..n)
            .filter(|&i| i != highest)
            .map(|i| paid[i])
            .max()
            .unwrap();
        paid[highest] = matched;
        let plan = boards::Pots::prepare(self, &paid[..n]);
        let cost = (paid[caller] - self.seats[caller].paid) as i64;
        let mut board = [0; 5];
        board[..self.board.len()].copy_from_slice(&self.board);
        let mut holes = [[0; 2]; 9];
        holes[caller] = self.holes[caller];
        let blocked = self
            .board
            .iter()
            .chain(&holes[caller])
            .fold(0u64, |m, &c| m | (1 << c));
        for _ in 0..limit {
            let mut used = if CUSTOM {
                assign(blocked, rng, &mut holes)?
            } else {
                blocked
            };
            let mut draw = || loop {
                let c = rng.gen_range(0..52u8);
                if used & (1 << c) == 0 {
                    used |= 1 << c;
                    break c;
                }
            };
            if !JOINT {
                for (i, p) in self.seats.iter().enumerate() {
                    // Integrate the unknown uniform folded cards out.
                    if i == caller || p.folded || (CUSTOM && i == bettor) {
                        continue;
                    }
                    holes[i] = [draw(), draw()];
                }
            }
            for card in &mut board[self.board.len()..] {
                *card = draw();
            }
            let delta = plan.payouts(&holes[..n], &board)[caller] as i64 - cost;
            if !observe(holes[bettor], delta) {
                break;
            }
        }
        Ok(())
    }

    fn terminal_simulation(&self, boards: usize) -> bool {
        self.simulation && self.next.is_none() && (1..=64).contains(&boards)
    }

    fn fixed_outcome(&self, boards: usize) -> bool {
        boards == 1 || self.locked_board >= 5 || self.seats.iter().filter(|s| !s.folded).count() < 2
    }

    /// Average the final stack over the original runout and additional
    /// boards, conditioning on every card visible at the final decision.
    /// This only accepts settled simulations. It never uses a live deck.
    pub fn mean_terminal_stack(
        &self,
        viewer: usize,
        boards: usize,
        rng: &mut impl rand::Rng,
    ) -> Result<f64, String> {
        if !self.terminal_simulation(boards) || viewer >= self.seats.len() {
            return Err("Expected a terminal simulation, seat and 1 to 64 boards".into());
        }
        let seat = &self.seats[viewer];
        if seat.folded || self.fixed_outcome(boards) {
            return Ok(seat.stack as f64);
        }
        let mut sum = self.payouts[viewer] as f64;
        self.additional_boards(boards, rng, |payouts| sum += payouts[viewer] as f64);
        // Refunds were settled before any showdown and remain unchanged.
        Ok((seat.stack - self.payouts[viewer]) as f64 + sum / boards as f64)
    }

    /// Average final chip stacks for all dealt seats over the same boards
    /// as [Self::mean_terminal_stack]. Unused entries are zero. Each extra
    /// board is drawn and settled only once, regardless of player count.
    pub fn mean_terminal_stacks(
        &self,
        boards: usize,
        rng: &mut impl rand::Rng,
    ) -> Result<[f64; 9], String> {
        if !self.terminal_simulation(boards) {
            return Err("Expected a terminal simulation and 1 to 64 boards".into());
        }
        let mut result = [0.; 9];
        if self.fixed_outcome(boards) {
            for (x, s) in result.iter_mut().zip(&self.seats) {
                *x = s.stack as f64;
            }
            return Ok(result);
        }
        let mut add = |payouts: &[u64]| {
            for (x, &amount) in result.iter_mut().zip(payouts) {
                *x += amount as f64;
            }
        };
        add(&self.payouts);
        self.additional_boards(boards, rng, add);
        for (i, s) in self.seats.iter().enumerate() {
            result[i] = (s.stack - self.payouts[i]) as f64 + result[i] / boards as f64;
        }
        Ok(result)
    }

    fn additional_boards(
        &self,
        boards: usize,
        rng: &mut impl rand::Rng,
        mut add: impl FnMut(&[u64]),
    ) {
        let fixed = &self.board[..self.locked_board];
        let blocked = self
            .holes
            .iter()
            .flatten()
            .chain(fixed)
            .fold(0_u64, |mask, &card| mask | (1 << card));
        let mut deck = [0; 52];
        let mut len = 0;
        for card in 0..52 {
            if blocked & (1 << card) == 0 {
                deck[len] = card;
                len += 1;
            }
        }
        let plan = boards::Pots::new(self);
        debug_assert_eq!(plan.rake, self.rake);
        let mut board = [0; 5];
        board[..self.locked_board].copy_from_slice(fixed);
        for _ in 1..boards {
            let (runout, _) = deck[..len].partial_shuffle(rng, 5 - self.locked_board);
            board[self.locked_board..].copy_from_slice(runout);
            let payouts = plan.payouts(&self.holes, &board);
            add(&payouts[..self.seats.len()]);
        }
    }
    /// At street close, only the amount matched by another player is at risk.
    /// Uncalled chips go straight back to the stack rather than into payouts.
    pub(super) fn refund(&mut self) {
        let (i, highest) = self
            .seats
            .iter()
            .enumerate()
            .max_by_key(|(_, s)| s.paid)
            .unwrap();
        let matched = self
            .seats
            .iter()
            .enumerate()
            .filter(|(j, _)| *j != i)
            .map(|(_, s)| s.paid)
            .max()
            .unwrap();
        // Include dead antes. A player can be all-in for less than the
        // ante, leaving an unmatched amount larger than the live blind.
        let excess = highest.paid - matched;
        if excess != 0 {
            let s = &mut self.seats[i];
            s.bet = s.bet.saturating_sub(excess);
            s.paid -= excess;
            s.stack += excess;
            if !self.simulation {
                self.record(Kind::Return, Some(i), excess, None);
                self.log
                    .push(format!("Seat {} gets {excess} uncalled chips back", i + 1));
            }
        }
    }

    // No flop, no drop. Incremental rounding of cumulative pot amounts
    // applies one cap across the main and side pots, before odd chips.
    fn net_pot(&mut self, gross: u64, pot_index: usize) -> u64 {
        if self.board.is_empty() || self.stakes.rake_bps == 0 {
            return gross;
        }
        let cumulative = gross + self.rake + self.payouts.iter().sum::<u64>();
        let amount = u128::from(cumulative) * u128::from(self.stakes.rake_bps) / 10_000;
        let target = (amount as u64).min(self.stakes.rake_cap);
        let fee = target - self.rake;
        self.rake = target;
        if fee > 0 {
            self.record(Kind::Rake, None, fee, Some(pot_index));
        }
        gross - fee
    }

    fn award(&mut self, seat: usize, amount: u64, pot_index: usize) {
        if amount > 0 {
            self.payouts[seat] += amount;
            self.record(Kind::Payout, Some(seat), amount, Some(pot_index));
        }
    }

    pub(super) fn finish(&mut self, showdown: bool) {
        self.next = None;
        if showdown && self.simulation {
            // advance() has already returned uncalled chips. Simulations
            // need final amounts only, not per-pot events or rank labels.
            let plan = boards::Pots::new(self);
            let board = self.board.as_slice().try_into().expect("five board cards");
            let paid = plan.payouts(&self.holes, board);
            self.rake = plan.rake;
            self.payouts.copy_from_slice(&paid[..self.seats.len()]);
        } else if showdown {
            self.showdown();
        } else {
            self.refund();
            self.collect();
            let i = self.seats.iter().position(|s| !s.folded).unwrap();
            let pot = self.seats.iter().map(|s| s.paid).sum();
            let prize = self.net_pot(pot, 0);
            self.award(i, prize, 0);
        }
        debug_assert_eq!(
            self.payouts.iter().sum::<u64>() + self.rake,
            self.seats.iter().map(|s| s.paid).sum::<u64>()
        );
        if !self.simulation && self.rake > 0 {
            self.log.push(format!("Rake {}", self.rake));
        }
        for (i, (s, &prize)) in self.seats.iter_mut().zip(&self.payouts).enumerate() {
            s.stack += prize;
            if !self.simulation && prize > 0 {
                self.log.push(format!("Seat {} wins {prize}", i + 1));
            }
        }
    }

    // The same rank used for settlement can be shown beside exposed cards.
    // Never attach it to live, folded or uncontested hands.
    pub(super) fn showdown_rank(&self, seat: usize) -> [u8; 6] {
        let mut seven = [0; 7];
        seven[..5].copy_from_slice(&self.board);
        seven[5..].copy_from_slice(&self.holes[seat]);
        hand_rank(&seven).expect("unique cards")
    }

    fn showdown(&mut self) {
        let n = self.seats.len();
        let mut ranked = Vec::new();
        let mut levels = Vec::new();
        // Hold'em assigns odd chips to winners clockwise after the button.
        for offset in 1..=n {
            let i = (self.button + offset) % n;
            let s = &self.seats[i];
            if !s.folded {
                ranked.push((i, s.paid, self.showdown_rank(i)));
                levels.push(s.paid);
            }
        }

        // A pot boundary requires a change of eligibility. Folded chips still
        // count, but splitting at a folder's bet would misallocate odd chips.
        levels.sort_unstable();
        levels.dedup();
        let mut previous = 0;
        for (pot_index, level) in levels.into_iter().enumerate() {
            let pot: u64 = self
                .seats
                .iter()
                .map(|s| s.paid.min(level) - s.paid.min(previous))
                .sum();
            previous = level;
            let pot = self.net_pot(pot, pot_index);
            let eligible = ranked.iter().filter(|(_, paid, _)| *paid >= level);
            let best = eligible.clone().map(|r| r.2).max().unwrap();
            let winners = eligible.filter(|r| r.2 == best);
            let count = winners.clone().count() as u64;
            for (offset, &(i, _, _)) in winners.enumerate() {
                let odd = u64::from((offset as u64) < pot % count);
                self.award(i, pot / count + odd, pot_index);
            }
        }
    }
}
