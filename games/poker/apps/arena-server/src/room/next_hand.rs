use super::*;
use std::sync::Arc;

const INTERMISSION: Duration = Duration::from_secs(10);
// Ping/Pong runs every five seconds, and web clients also poll every eight.
// A request that finished the old hand alone cannot authorize another deal.
const LIVE_FOR: Duration = Duration::from_secs(9);

impl Player {
    pub(super) fn observe(&mut self, now: SystemTime) {
        self.observed = Some(now);
        self.streams.retain(|stream| stream.strong_count() > 0);
    }

    pub(super) fn watching(&self, now: SystemTime) -> bool {
        self.token.is_some()
            && self.online()
            && (self.streams.is_empty() || self.streams.iter().any(|s| s.strong_count() > 0))
            && self
                .observed
                .is_some_and(|at| now.duration_since(at).is_ok_and(|age| age < LIVE_FOR))
    }
}

impl Room {
    // Each authenticated socket owns one lifetime marker. A closed socket
    // immediately stops counting even if its last Pong was very recent.
    // Weak references survive transaction clones without extending the lease.
    pub(crate) fn attach_stream(&mut self, me: usize, stream: &Arc<()>) {
        let player = &mut self.players[me];
        if !player.watching(SystemTime::now()) {
            // The first authenticated poll after an absence must take the
            // slow path to restart any idle intermission.
            player.observed = None;
        }
        player.streams.retain(|s| s.strong_count() > 0);
        player.streams.push(Arc::downgrade(stream));
    }

    pub(super) fn between_hands(&self) -> bool {
        self.number > 0 && !self.running() && self.winner().is_none() && !self.empty()
    }

    // The same filter drives the clock and the actual deal. Tournament
    // contenders keep their seats even when another player is offline.
    pub(super) fn deal_seat(&self, p: &Player, automatic_at: Option<SystemTime>) -> bool {
        p.stack > 0
            && (self.tournament_started()
                || p.token.is_none()
                || automatic_at.map_or_else(|| p.online(), |now| p.watching(now)))
    }

    fn automatic_lineup(&self, now: SystemTime) -> bool {
        self.players.iter().any(|p| p.stack > 0 && p.watching(now))
            && self
                .players
                .iter()
                .filter(|p| self.deal_seat(p, Some(now)))
                .nth(1)
                .is_some()
    }

    // Called inside a transaction already advancing seq. Changes to the
    // roster or balances keep the running deadline while the table is viable.
    pub(super) fn plan_next_hand(&mut self) {
        if !self.between_hands() {
            self.next_paused = false;
            self.next_deadline = None;
            return;
        }
        if self.multiplayer() {
            self.next_paused = false;
        }
        let now = SystemTime::now();
        if self.next_paused || !self.automatic_lineup(now) {
            self.next_deadline = None;
        } else if self.next_deadline.is_none() && !self.backlog_full() {
            self.next_deadline = Some(now + INTERMISSION);
        }
    }

    // A returning observer or an archive acknowledgement can make an idle
    // table playable even when no command advanced the betting sequence.
    pub(super) fn resume_clock_if_ready(&mut self) {
        if self.next_deadline.is_none() && self.between_hands() {
            self.plan_next_hand();
            if self.next_deadline.is_some() {
                self.seq += 1;
            }
        }
    }

    pub(super) fn set_next_paused(&mut self, me: usize, pause: bool) -> Result<()> {
        if !self.between_hands() || self.multiplayer() || self.players[me].token.is_none() {
            return Err("只有单人对战可以暂停或继续下一手的倒计时".into());
        }
        if self.next_paused == pause {
            return Err("倒计时状态没有变化".into());
        }
        self.next_paused = pause;
        self.seq += 1;
        Ok(())
    }

    pub(crate) fn next_hand_due(&self) -> bool {
        self.next_deadline.is_some_and(|at| SystemTime::now() >= at)
    }

    pub(crate) fn advance_next_hand(&mut self) -> Result<()> {
        let now = SystemTime::now();
        if self.next_deadline.is_none_or(|at| now < at)
            || !self.between_hands()
            || self.next_paused
            || self.review_paused
        {
            return Err("尚未到自动发牌时间".into());
        }
        // A tab can be closed after settlement. Recheck under the same
        // lock that commits the new hand, without extending any seat lease.
        if !self.automatic_lineup(now) || self.backlog_full() {
            self.next_deadline = None;
            self.seq += 1;
            return Ok(());
        }
        self.start(Some(now))
    }

    pub(super) fn next_view(&self) -> Value {
        let deadline = self
            .next_deadline
            .and_then(|time| time.duration_since(SystemTime::UNIX_EPOCH).ok())
            .map(|time| time.as_millis());
        json!({
            "deadline_ms": deadline,
            "paused": self.next_paused,
            "can_pause": !self.multiplayer(),
        })
    }
}
