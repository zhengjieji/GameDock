use crate::auth::digest;
use arena_core::{Hand, Stakes};
use rand::{rngs::OsRng, Rng};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::time::{Duration, SystemTime};
use subtle::ConstantTimeEq;
mod archive;
mod next_hand;

pub const ROOM_TTL: Duration = Duration::from_secs(3 * 3600);
const PLATFORM_TTL: Duration = Duration::from_secs(300);
const LOBBY_IDLE: Duration = Duration::from_secs(30 * 60);
const OFFLINE: Duration = Duration::from_secs(15);
const BOT_PAUSE: Duration = Duration::from_millis(420);
const HUMAN_TIMEOUT: Duration = Duration::from_secs(60);
const KINDS: [&str; 6] = ["steady", "tight", "loose", "search", "book", "hybrid"];
const MAX_CHIPS: u64 = 1_000_000_000;

#[derive(Clone, Copy, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
enum Mode {
    #[default]
    Cash,
    Tournament,
}

#[derive(Clone, Copy, Deserialize, Serialize)]
struct Level {
    sb: u64,
    bb: u64,
    #[serde(default)]
    ante: u64,
    hands: u64,
}

#[derive(Clone, Serialize, Deserialize)]
pub struct Create {
    pub name: String,
    pub capacity: usize,
    pub sb: u64,
    pub bb: u64,
    pub min_buy_in: u64,
    pub max_buy_in: u64,
    pub buy_in: u64,
    pub bots: usize,
    // Older snapshots and clients inferred solo play from the roster.
    // Newly created friend tables can have bots before anyone else joins.
    #[serde(default)]
    solo: Option<bool>,
    #[serde(default)]
    listed: bool,
    #[serde(default)]
    bot_kind: Option<String>,
    #[serde(default)]
    mode: Mode,
    #[serde(default)]
    ante: u64,
    #[serde(default)]
    levels: Vec<Level>,
    #[serde(default)]
    rake_bps: u64,
    #[serde(default)]
    rake_cap: u64,
}

impl Create {
    fn validate(&mut self) -> Result<()> {
        if !(2..=9).contains(&self.capacity) || self.bots >= self.capacity {
            return Err("座位数或 AI 数量不正确".into());
        }
        if self
            .bot_kind
            .as_deref()
            .is_some_and(|kind| !KINDS.contains(&kind))
        {
            return Err("未知 AI 类型".into());
        }
        if self.sb == 0
            || self.sb > self.bb
            || self.bb > self.min_buy_in
            || self.min_buy_in > self.max_buy_in
            || self.max_buy_in > MAX_CHIPS
            || self.ante > MAX_CHIPS
        {
            return Err("请检查盲注、前注和买入上下限".into());
        }
        if self.mode == Mode::Cash {
            if !self.levels.is_empty() {
                return Err("常规桌不能设置升盲级别".into());
            }
            if self.rake_bps > 10_000
                || self.rake_cap > MAX_CHIPS
                || (self.rake_bps != 0 && self.rake_cap == 0)
            {
                return Err("请检查抽水比例和每手上限".into());
            }
            return Ok(());
        }
        if self.rake_bps != 0 || self.rake_cap != 0 {
            return Err("锦标赛不支持抽水".into());
        }
        if self.levels.is_empty() {
            self.levels.push(Level {
                sb: self.sb,
                bb: self.bb,
                ante: self.ante,
                hands: 1,
            });
        }
        let first = self.levels[0];
        if (first.sb, first.bb, first.ante) != (self.sb, self.bb, self.ante) {
            return Err("首级盲注和前注须与建桌参数相同".into());
        }
        if self.levels.len() > 64
            || self.levels.iter().any(|l| {
                l.sb == 0
                    || l.sb > l.bb
                    || l.bb > MAX_CHIPS
                    || l.ante > MAX_CHIPS
                    || !(1..=1_000_000).contains(&l.hands)
            })
        {
            return Err("请检查锦标赛级数、手数和盲注".into());
        }
        if self
            .levels
            .windows(2)
            .any(|w| w[1].bb <= w[0].bb || w[1].sb < w[0].sb || w[1].ante < w[0].ante)
        {
            return Err("大盲须逐级递增，小盲和前注不能降低".into());
        }
        Ok(())
    }

    // The last level repeats indefinitely. Zero hands played shows level 1.
    fn level(&self, hand_no: u64) -> (usize, Stakes, Option<u64>) {
        let mut stakes = Stakes {
            sb: self.sb,
            bb: self.bb,
            ante: self.ante,
            rake_bps: self.rake_bps,
            rake_cap: self.rake_cap,
        };
        let mut index = 0;
        let mut remaining = None;
        let mut offset = hand_no;
        for (i, l) in self.levels.iter().enumerate() {
            let last = i + 1 == self.levels.len();
            if offset <= l.hands || last {
                index = i;
                stakes.sb = l.sb;
                stakes.bb = l.bb;
                stakes.ante = l.ante;
                if !last {
                    remaining = Some(l.hands - offset);
                }
                break;
            }
            offset -= l.hands;
        }
        (index + 1, stakes, remaining)
    }
}
#[derive(Deserialize)]
pub struct Join {
    pub room: String,
    pub name: String,
    pub buy_in: u64,
    pub listing: Option<String>,
}
#[derive(Deserialize)]
pub struct Command {
    pub seq: u64,
    pub action: String,
    pub to: Option<u64>,
    pub seat: Option<usize>,
    pub buy_in: Option<u64>,
    pub rebuy_revision: Option<u64>,
    pub kind: Option<String>,
    pub listed: Option<bool>,
    #[serde(default)]
    pub review: bool,
}
#[derive(Clone, Serialize, Deserialize)]
struct Player {
    name: String,
    stack: u64,
    // A one-hand private target. Never part of the hand's effective stacks.
    #[serde(default)]
    pending_rebuy: Option<u64>,
    #[serde(default)]
    rebuy_revision: u64,
    kind: String,
    eliminated: bool,
    // Private snapshot fields. Neither is ever included in a seat view.
    token: Option<[u8; 32]>,
    account: Option<String>,
    #[serde(default)]
    presence: Option<Presence>,
    // A recovered seat is not proof that anyone is watching the table.
    #[serde(skip)]
    observed: Option<SystemTime>,
    #[serde(skip)]
    streams: Vec<std::sync::Weak<()>>,
}

/// A recovery ticket is stored only in memory or in the encrypted snapshot.
/// It is still useless without a matching gateway identity.
#[derive(Clone, Serialize, Deserialize)]
struct Presence {
    ticket: String,
    last: SystemTime,
    online: bool,
}
impl Player {
    fn online(&self) -> bool {
        self.presence.as_ref().is_none_or(|p| p.online)
    }
    fn attach(&mut self, ticket: &str) {
        self.presence = Some(Presence {
            ticket: ticket.to_owned(),
            last: SystemTime::now(),
            online: true,
        });
    }
}
// arena_core::Hand does not implement generic Serialize. This opt-in adapter
// is only used for encrypted, authenticated server-side snapshots.
mod private_hand {
    use super::*;
    #[derive(Serialize)]
    struct Save<'a>(#[serde(serialize_with = "Hand::serialize")] &'a Hand);
    #[derive(Deserialize)]
    struct Load(#[serde(deserialize_with = "Hand::deserialize")] Hand);
    pub fn serialize<S: serde::Serializer>(
        hand: &Option<Hand>,
        s: S,
    ) -> std::result::Result<S::Ok, S::Error> {
        hand.as_ref().map(Save).serialize(s)
    }
    pub fn deserialize<'de, D: serde::Deserializer<'de>>(
        d: D,
    ) -> std::result::Result<Option<Hand>, D::Error> {
        Ok(Option::<Load>::deserialize(d)?.map(|h| h.0))
    }
}

#[derive(Clone, Serialize, Deserialize)]
pub struct Room {
    code: String,
    #[serde(default = "archive::new_id")]
    instance: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pending: Vec<archive::Settlement>,
    rules: Create,
    players: Vec<Player>,
    #[serde(default)]
    platform: bool,
    #[serde(default)]
    lobby_activity: Option<SystemTime>,
    #[serde(default)]
    blocked: std::collections::BTreeSet<String>,
    owner: usize,
    owner_seen: SystemTime,
    next_button: usize,
    previous_bb: Option<usize>,
    // Hand indices are dense. A player who busted can still be in the room.
    dealt: Vec<usize>,
    #[serde(with = "private_hand")]
    hand: Option<Hand>,
    number: u64,
    seq: u64,
    turn_started: SystemTime,
    // A paused practice hand remains a running hand, including for joins.
    // The pause belongs to the only human seat and survives a server restart.
    #[serde(default)]
    review_paused: bool,
    #[serde(default)]
    next_paused: bool,
    #[serde(skip)]
    next_deadline: Option<SystemTime>,
    pub last_seen: SystemTime,
    #[serde(skip, default = "SystemTime::now")]
    pub saved_at: SystemTime,
    #[serde(default)]
    pub advice: crate::decisions::Turn,
}
type Result<T> = std::result::Result<T, String>;

// No deck, ticket or opponents' real holdings cross the lock boundary.
// Search receives an independent simulation and other policies get only the
// acting seat's redacted view. Neither object is persisted or broadcast.
pub(super) struct BotTurn {
    seq: u64,
    actor: usize,
    kind: String,
    bb: u64,
    view: Value,
    simulation: Option<Hand>,
}

pub(super) struct BotChoice {
    seq: u64,
    actor: usize,
    action: String,
    to: u64,
}

impl BotTurn {
    pub(super) fn choose(self) -> BotChoice {
        let (action, to) = if self.kind == "search" {
            self.simulation
                .as_ref()
                .and_then(|h| arena_bots::choose_search(h, self.actor, OsRng.gen()).ok())
                .unwrap_or_else(|| arena_bots::choose(&self.view, "steady", self.bb))
        } else {
            arena_bots::choose(&self.view, &self.kind, self.bb)
        };
        BotChoice {
            seq: self.seq,
            actor: self.actor,
            action,
            to,
        }
    }
}

impl Room {
    pub fn new(code: String, mut rules: Create) -> Result<(Self, String)> {
        rules.validate()?;
        let now = SystemTime::now();
        let mut room = Self {
            code,
            instance: archive::new_id(),
            pending: Vec::new(),
            rules,
            players: vec![],
            platform: false,
            lobby_activity: None,
            blocked: Default::default(),
            owner: 0,
            owner_seen: now,
            next_button: 0,
            previous_bb: None,
            dealt: vec![],
            hand: None,
            number: 0,
            seq: 0,
            turn_started: now,
            review_paused: false,
            next_paused: false,
            next_deadline: None,
            last_seen: now,
            saved_at: now,
            advice: Default::default(),
        };
        let token = room.join(&room.rules.name.clone(), room.rules.buy_in)?;
        let preset = room.rules.bot_kind.clone();
        for n in 0..room.rules.bots {
            room.add_bot(preset.as_deref().unwrap_or(KINDS[n % 3]), room.rules.buy_in)?;
        }
        Ok((room, token))
    }
    pub fn bind_creator(&mut self, username: Option<String>) {
        self.players[0].account = username;
    }
    fn check_platform_name(name: &str) -> Result<()> {
        let name = name.trim();
        if name.is_empty()
            || name.chars().count() > 10
            || name.chars().any(|c| {
                matches!(c,
            '\u{200b}'..='\u{200f}'|'\u{202a}'..='\u{202e}'|'\u{2060}'..='\u{206f}'|'\u{feff}')
            })
        {
            return Err("昵称需为 1 至 10 个可显示字符".into());
        }
        let compact: String = name
            .chars()
            .filter(|c| !c.is_whitespace())
            .map(|c| match c {
                '\u{ff01}'..='\u{ff5e}' => char::from_u32(c as u32 - 0xfee0).unwrap(),
                _ => c,
            })
            .collect();
        let prefix = compact.trim_end_matches(|c: char| c.is_ascii_digit());
        if prefix.eq_ignore_ascii_case("bot") || prefix.eq_ignore_ascii_case("ai") {
            return Err("这是电脑玩家的保留昵称，请换一个".into());
        }
        Ok(())
    }
    fn lobby_action(&mut self) {
        if self.platform && self.number == 0 {
            self.lobby_activity = Some(SystemTime::now());
        }
    }
    pub fn enable_platform(&mut self, token: &str) -> Result<()> {
        Self::check_platform_name(&self.players[0].name)?;
        self.platform = true;
        self.players[0].attach(token);
        self.lobby_action();
        Ok(())
    }
    pub fn platform(&self) -> bool {
        self.platform
    }
    pub fn account(&self, seat: usize) -> Option<&str> {
        self.players.get(seat)?.account.as_deref()
    }
    fn solo_table(&self) -> bool {
        self.rules
            .solo
            .unwrap_or_else(|| !self.multiplayer() && self.players.len() > 1)
    }
    fn can_list(&self) -> bool {
        // GameDock reserves the g prefix for room-scoped guest IDs.
        self.platform
            && !self.solo_table()
            && self
                .account(self.owner)
                .is_some_and(|uid| !uid.starts_with('g'))
    }
    pub fn listed(&self) -> bool {
        self.rules.listed && self.can_list()
    }
    fn can_join(&self) -> bool {
        !self.running() && !self.tournament_started() && self.players.len() < self.rules.capacity
    }
    pub fn resume(&self, user: &str) -> Option<Value> {
        if self.expired() || !self.platform {
            return None;
        }
        let i = self
            .players
            .iter()
            .position(|p| p.account.as_deref() == Some(user))?;
        let seat = &self.players[i];
        let presence = seat.presence.as_ref()?;
        Some(json!({
            "active":true,"name":seat.name,"room":self.code,"id":self.instance,"token":presence.ticket,
            "seq":self.seq,"host":self.owner==i,"buy_in":self.rules.buy_in,
            "can_join": self.can_join(),
            "running":self.running(),"lobby":self.number==0
        }))
    }
    pub fn code(&self) -> &str {
        &self.code
    }
    pub fn expired(&self) -> bool {
        let ttl = if self.platform {
            PLATFORM_TTL
        } else {
            ROOM_TTL
        };
        self.empty()
            || self.last_seen.elapsed().unwrap_or_default() >= ttl
            || (self.platform
                && self.number == 0
                && self
                    .lobby_activity
                    .unwrap_or(self.turn_started)
                    .elapsed()
                    .unwrap_or_default()
                    >= LOBBY_IDLE)
    }
    pub fn identify(&self, token: &str, account: Option<&str>) -> Option<usize> {
        if token.len() != 32 {
            return None;
        }
        let hash = digest(token);
        self.players.iter().position(|p| {
            p.token
                .is_some_and(|stored| bool::from(stored.ct_eq(&hash)))
                && p.account.as_deref() == account
        })
    }
    pub fn seen(&mut self, me: usize) {
        let now = SystemTime::now();
        self.players[me].observe(now);
        if let Some(p) = self.players[me].presence.as_mut() {
            p.last = now;
            if !p.online {
                p.online = true;
                self.seq += 1;
            }
        }
        self.last_seen = now;
        if me == self.owner {
            self.owner_seen = now;
        } else if now.duration_since(self.owner_seen).unwrap_or_default() >= HUMAN_TIMEOUT {
            self.owner = me;
            self.owner_seen = now;
            self.seq += 1;
        }
    }
    /// Avoid copying the deck or replay on every WebSocket poll. Only a
    /// transition-free heartbeat is allowed to bypass the write transaction.
    pub fn heartbeat(&mut self, me: usize) -> bool {
        let now = SystemTime::now();
        if !self.players[me].online()
            || (self.between_hands() && !self.players[me].watching(now))
            || now.duration_since(self.saved_at).unwrap_or_default() >= Duration::from_secs(15)
            || (me != self.owner
                && now.duration_since(self.owner_seen).unwrap_or_default() >= HUMAN_TIMEOUT)
            || (self.bot_actor_at(now).is_some() && !self.multiplayer())
        {
            return false;
        }
        self.last_seen = now;
        self.players[me].observe(now);
        if let Some(p) = self.players[me].presence.as_mut() {
            p.last = now;
        }
        if me == self.owner {
            self.owner_seen = now;
        }
        true
    }
    pub fn presence_due(&self) -> bool {
        if !self.platform {
            return false;
        }
        self.players.iter().any(|seat| {
            seat.presence.as_ref().is_some_and(|p| {
                let elapsed = p.last.elapsed().unwrap_or_default();
                (p.online && elapsed >= OFFLINE) || (elapsed >= PLATFORM_TTL && !self.running())
            })
        }) || (self.owner_seen.elapsed().unwrap_or_default() >= HUMAN_TIMEOUT
            && self
                .players
                .iter()
                .enumerate()
                .any(|(i, p)| i != self.owner && p.token.is_some() && p.online()))
    }
    /// A disconnected player is never removed during a live hand. Tournament
    /// seats also remain fixed once the first deal has started.
    pub fn maintain_presence(&mut self) {
        if !self.platform {
            return;
        }
        for i in (0..self.players.len()).rev() {
            let Some(p) = self.players[i].presence.as_mut() else {
                continue;
            };
            let elapsed = p.last.elapsed().unwrap_or_default();
            if p.online && elapsed >= OFFLINE {
                p.online = false;
                self.seq += 1;
            }
            if elapsed >= PLATFORM_TTL && !self.running() {
                if self.tournament_started() {
                    self.retire(i);
                } else {
                    self.remove(i);
                }
            }
        }
        if self.owner_seen.elapsed().unwrap_or_default() >= HUMAN_TIMEOUT {
            if let Some(i) = self
                .players
                .iter()
                .position(|p| p.token.is_some() && p.online())
            {
                self.owner = i;
                self.owner_seen = self.players[i].presence.as_ref().unwrap().last;
                self.seq += 1;
            }
        }
        self.plan_next_hand();
    }
    fn running(&self) -> bool {
        self.hand.as_ref().and_then(Hand::actor).is_some()
    }
    pub fn version(&self) -> (u64, bool) {
        (self.seq, self.timeout_ready())
    }
    pub fn private_version(&self, me: usize) -> ((u64, bool), u64) {
        (self.version(), self.players[me].rebuy_revision)
    }
    fn tournament_started(&self) -> bool {
        self.rules.mode == Mode::Tournament && self.number > 0
    }
    fn winner(&self) -> Option<&str> {
        if !self.tournament_started() || self.running() {
            return None;
        }
        let mut contenders = self.players.iter().filter(|p| !p.eliminated);
        let winner = contenders.next()?;
        contenders.next().is_none().then_some(winner.name.as_str())
    }
    fn check_buy_in(&self, amount: u64) -> Result<()> {
        if self.rules.mode == Mode::Tournament && amount != self.rules.buy_in {
            return Err(format!("锦标赛每位玩家须买入 {}", self.rules.buy_in));
        }
        if !(self.rules.min_buy_in..=self.rules.max_buy_in).contains(&amount) {
            return Err(format!(
                "买入需在 {} 至 {} 之间",
                self.rules.min_buy_in, self.rules.max_buy_in
            ));
        }
        Ok(())
    }
    fn add(&mut self, p: Player) -> Result<()> {
        if self.tournament_started() {
            return Err("锦标赛已经开始，不能加入".into());
        }
        if self.running() {
            return Err("这手牌还没结束，请在结算后加入".into());
        }
        if self.players.len() >= self.rules.capacity {
            return Err("房间已满".into());
        }
        self.check_buy_in(p.stack)?;
        if p.name.is_empty() || p.name.chars().count() > 18 || p.name.chars().any(char::is_control)
        {
            return Err("昵称需为 1 至 18 个可显示字符".into());
        }
        if self.players.iter().any(|x| x.name == p.name) {
            return Err("昵称已被使用".into());
        }
        self.players.push(p);
        self.seq += 1;
        self.last_seen = SystemTime::now();
        Ok(())
    }
    pub fn join(&mut self, name: &str, amount: u64) -> Result<String> {
        self.join_as(name, amount, None)
    }
    pub fn join_as(&mut self, name: &str, amount: u64, account: Option<String>) -> Result<String> {
        if self.platform && account.as_ref().is_none_or(|id| self.blocked.contains(id)) {
            return Err("已被移出此桌，不能重新加入".into());
        }
        if self.platform {
            Self::check_platform_name(name)?;
            if self
                .players
                .iter()
                .any(|p| p.name.eq_ignore_ascii_case(name.trim()))
            {
                return Err("昵称已被使用".into());
            }
        }
        if account.is_some() && self.players.iter().any(|p| p.account == account) {
            return Err("同一账号在同一牌桌只能占一个座位".into());
        }
        let token = format!("{:032x}", OsRng.gen::<u128>());
        self.add(Player {
            name: name.trim().into(),
            stack: amount,
            pending_rebuy: None,
            rebuy_revision: 0,
            kind: "human".into(),
            eliminated: false,
            token: Some(digest(&token)),
            account,
            presence: None,
            observed: Some(SystemTime::now()),
            streams: Vec::new(),
        })?;
        if self.platform {
            self.players.last_mut().unwrap().attach(&token);
            self.lobby_action();
        }
        self.plan_next_hand();
        Ok(token)
    }
    fn add_bot(&mut self, kind: &str, amount: u64) -> Result<()> {
        if !KINDS.contains(&kind) {
            return Err("未知 AI 类型".into());
        }
        let name = (1..=10)
            .map(|i| format!("Bot {i}"))
            .find(|n| self.players.iter().all(|p| &p.name != n))
            .unwrap();
        self.add(Player {
            name,
            stack: amount,
            pending_rebuy: None,
            rebuy_revision: 0,
            kind: kind.into(),
            eliminated: false,
            token: None,
            account: None,
            presence: None,
            observed: None,
            streams: Vec::new(),
        })
    }
    // The caller holds the room lock and has checked seq, ownership and
    // the betting round. Validate the entire selection before touching the
    // roster. No seat is ever vacant, even when replacing several bots.
    fn replace_bots(&mut self, cmd: &Command) -> Result<()> {
        if self.rules.mode != Mode::Cash {
            return Err("只有常规桌可以更换筹码已用完的 AI".into());
        }
        if cmd.to.unwrap_or(0) != 0 {
            return Err("更换 AI 时请填写买入金额".into());
        }
        let amount = cmd.buy_in.ok_or("缺少 AI 买入金额")?;
        self.check_buy_in(amount)?;
        if cmd.kind.as_deref().is_some_and(|k| !KINDS.contains(&k)) {
            return Err("未知 AI 类型".into());
        }
        let targets: Vec<_> = self
            .players
            .iter()
            .enumerate()
            .filter(|(i, p)| {
                cmd.seat.is_none_or(|seat| seat == *i)
                    && p.token.is_none()
                    && p.stack == 0
                    && KINDS.contains(&p.kind.as_str())
            })
            .map(|(i, _)| i)
            .collect();
        if targets.is_empty() {
            return Err("只能更换筹码已用完的 AI，请重新选择座位".into());
        }
        for i in targets {
            let p = &mut self.players[i];
            p.stack = amount;
            if let Some(kind) = &cmd.kind {
                p.kind.clone_from(kind);
            }
        }
        // Historical frames derive player identity from the current roster.
        // Clear them once, without rotating the button or shifting seats.
        self.hand = None;
        self.dealt.clear();
        self.seq += 1;
        Ok(())
    }
    fn remove(&mut self, index: usize) {
        self.players.remove(index);
        self.previous_bb = self.previous_bb.and_then(|i| {
            if i == index {
                None
            } else {
                Some(i - usize::from(i > index))
            }
        });
        if self.owner == index {
            self.owner_seen = SystemTime::now();
            self.owner = self
                .players
                .iter()
                .position(|p| p.token.is_some() && p.online())
                .or_else(|| self.players.iter().position(|p| p.token.is_some()))
                .unwrap_or_default();
            if let Some(p) = self
                .players
                .get(self.owner)
                .and_then(|p| p.presence.as_ref())
            {
                self.owner_seen = p.last;
            }
        } else if index < self.owner {
            self.owner -= 1;
        }
        if index < self.next_button {
            self.next_button -= 1;
        }
        if self.next_button >= self.players.len() {
            self.next_button = 0;
        }
        // A replacement seat must never inherit a previous occupant's cards.
        self.hand = None;
        self.dealt.clear();
        self.seq += 1;
    }
    pub fn empty(&self) -> bool {
        self.players.iter().all(|p| p.token.is_none())
    }
    fn start(&mut self, automatic_at: Option<SystemTime>) -> Result<()> {
        if self.backlog_full() {
            return Err("战绩尚未同步，暂时无法发下一手，请稍后重试".into());
        }
        if self.rules.mode == Mode::Tournament
            && !self.tournament_started()
            && self.players.iter().any(|p| !p.online())
        {
            return Err("请等待离线玩家重新连接，或将其移出房间后再开赛".into());
        }
        if self.winner().is_some() {
            return Err("锦标赛已经结束".into());
        }
        let dealt: Vec<_> = (0..self.players.len())
            .filter(|&i| self.deal_seat(&self.players[i], automatic_at))
            .collect();
        if dealt.len() < 2
            || (!self.tournament_started()
                && !dealt.iter().any(|&i| self.players[i].token.is_some()))
        {
            return Err("至少需要两位有筹码的玩家才能开局，其中至少一位须为真人".into());
        }
        let mut button = dealt
            .iter()
            .position(|&i| i >= self.next_button)
            .unwrap_or_default();
        let bb_offset = if dealt.len() == 2 { 1 } else { 2 };
        if let Some(previous) = self.previous_bb {
            if self.tournament_started() {
                // Tournament roster indices are stable even after a bust.
                // Advance the BB first, then count back among surviving seats.
                let big = dealt.iter().position(|&i| i > previous).unwrap_or(0);
                button = (big + dealt.len() - bb_offset) % dealt.len();
            } else if dealt.len() == 2 {
                // Preserve cash-table heads-up rotation across roster changes.
                if let Some(i) = dealt.iter().position(|&i| i == previous) {
                    button = i;
                }
            }
        }
        let stacks = dealt.iter().map(|&i| self.players[i].stack).collect();
        let (_, stakes, _) = self.rules.level(self.number + 1);
        let hand = Hand::with_stakes(stacks, button, stakes)?;
        self.previous_bb = Some(dealt[(button + bb_offset) % dealt.len()]);
        self.next_button = (dealt[button] + 1) % self.players.len();
        self.dealt = dealt;
        self.hand = Some(hand);
        self.number += 1;
        self.next_deadline = None;
        self.next_paused = false;
        self.refresh();
        Ok(())
    }
    fn refresh(&mut self) {
        let settled_tournament = self.tournament_started() && !self.running();
        for (&i, stack) in self.dealt.iter().zip(self.hand.as_ref().unwrap().stacks()) {
            self.players[i].stack = stack;
            // A zero stack during a hand may still win at showdown.
            if settled_tournament {
                self.players[i].eliminated = stack == 0;
            }
        }
        self.seq += 1;
        self.turn_started = SystemTime::now();
        if self.platform && !self.running() {
            self.archive_settlement();
        }
        if !self.running() && self.rules.mode == Mode::Cash {
            for p in &mut self.players {
                if let Some(target) = p.pending_rebuy.take() {
                    p.stack = p.stack.max(target);
                }
            }
        }
        self.plan_next_hand();
    }
    fn timeout_ready(&self) -> bool {
        !self.review_paused
            && self.hand.as_ref().and_then(Hand::actor).is_some_and(|i| {
                self.players[self.dealt[i]].token.is_some()
                    && self.turn_started.elapsed().unwrap_or_default() >= HUMAN_TIMEOUT
            })
    }
    /// Use the same roster rule as review mode, including human spectators.
    /// No browser, owner or connected session is required for a shared table.
    fn multiplayer(&self) -> bool {
        self.players
            .iter()
            .filter(|p| p.token.is_some())
            .nth(1)
            .is_some()
    }
    pub(super) fn automatic_timeout_due(&self) -> bool {
        self.timeout_ready() && self.multiplayer()
    }
    /// The only operation available to the server's turn clock. Both the
    /// scheduler and an authenticated advance command hold the table lock.
    /// Recheck the actual decision here before touching the hand.
    pub(super) fn advance_timeout(&mut self) -> Result<()> {
        if !self.timeout_ready() {
            return Err("目前没有行动超时的玩家".into());
        }
        let hand = self.hand.as_mut().unwrap();
        let actor = hand.actor().unwrap();
        let action = if hand.decision(actor).unwrap().call == 0 {
            "check"
        } else {
            "fold"
        };
        hand.act(actor, action, 0)?;
        self.refresh();
        Ok(())
    }
    /// Called with the roster index resolved from this request's seat token.
    pub fn search_auth(&self, me: usize, seq: u64) -> Result<()> {
        if self.review_paused {
            return Err("请先结束本次点评".into());
        }
        if seq != self.seq {
            return Err("牌局已更新，请刷新后重试".into());
        }
        let actor = self
            .hand
            .as_ref()
            .and_then(Hand::actor)
            .ok_or("当前没有待处理的行动")?;
        if self.dealt[actor] != me || self.players[me].token.is_none() {
            return Err("只能查询自己行动轮次的提示".into());
        }
        if self.timeout_ready() {
            return Err("当前行动已超时".into());
        }
        Ok(())
    }
    /// Move an actor-only simulation out of the room lock. Discard every real
    /// hidden card here, before the solver receives anything.
    pub fn search_hand(&self, me: usize, seq: u64) -> Result<Hand> {
        self.search_auth(me, seq)?;
        let h = self.hand.as_ref().unwrap();
        h.sample_for(h.actor().unwrap(), &mut rand::thread_rng())
    }
    fn bot_actor_at(&self, now: SystemTime) -> Option<usize> {
        if self.review_paused
            || now.duration_since(self.turn_started).unwrap_or_default() < BOT_PAUSE
        {
            return None;
        }
        let actor = self.hand.as_ref()?.actor()?;
        self.players[self.dealt[actor]]
            .token
            .is_none()
            .then_some(actor)
    }
    pub(super) fn automatic_bot_due(&self) -> bool {
        self.bot_actor_at(SystemTime::now()).is_some() && self.multiplayer()
    }
    pub(super) fn solo_bot_due(&self) -> bool {
        self.bot_actor_at(SystemTime::now()).is_some() && !self.multiplayer()
    }
    pub(super) fn bot_turn(&self) -> Option<BotTurn> {
        let actor = self.bot_actor_at(SystemTime::now())?;
        let hand = self.hand.as_ref()?;
        let kind = self.players[self.dealt[actor]].kind.clone();
        let simulation = if kind == "search" {
            hand.sample_for(actor, &mut rand::thread_rng()).ok()
        } else {
            None
        };
        Some(BotTurn {
            seq: self.seq,
            actor,
            kind,
            bb: self.rules.level(self.number).1.bb,
            view: hand.policy_view(actor),
            simulation,
        })
    }
    pub(super) fn apply_bot(&mut self, choice: BotChoice) -> Result<()> {
        if self.seq != choice.seq || self.bot_actor_at(SystemTime::now()) != Some(choice.actor) {
            return Err("AI 行动轮次已更新".into());
        }
        self.hand
            .as_mut()
            .unwrap()
            .act(choice.actor, &choice.action, choice.to)?;
        self.refresh();
        Ok(())
    }
    // Solo practice follows its viewer. Multiplayer bots are driven only
    // by the room clock, independent of polling rate or connected clients.
    pub fn tick(&mut self) -> Result<()> {
        self.resume_clock_if_ready();
        if !self.multiplayer() {
            if let Some(turn) = self.bot_turn() {
                self.apply_bot(turn.choose())?;
            }
        }
        Ok(())
    }
    // Retired tournament seats cannot change indices or drop chips. Keep the
    // final standings intact once the tournament has finished.
    fn retire(&mut self, me: usize) {
        let end = self.winner().is_some();
        let spare = (1..=10)
            .map(|i| format!("Bot {i}"))
            .find(|name| self.players.iter().all(|p| &p.name != name))
            .unwrap();
        let p = &mut self.players[me];
        p.account = None;
        p.presence = None;
        p.token = None;
        if !end {
            p.kind = "steady".into();
            p.name = spare;
        }
        if self.owner == me {
            self.owner = self
                .players
                .iter()
                .position(|p| p.token.is_some() && p.online())
                .or_else(|| self.players.iter().position(|p| p.token.is_some()))
                .unwrap_or_default();
            self.owner_seen = SystemTime::now();
        }
        self.seq += 1;
    }
    pub fn command(&mut self, me: usize, cmd: Command) -> Result<()> {
        self.execute(me, cmd)?;
        self.plan_next_hand();
        self.lobby_action();
        Ok(())
    }
    fn execute(&mut self, me: usize, cmd: Command) -> Result<()> {
        if cmd.seq != self.seq {
            return Err("牌局已更新，请刷新后重试".into());
        }
        let action = cmd.action.as_str();
        if self.platform && action == "leave" && !self.multiplayer() {
            self.remove(me);
            return Ok(());
        }
        if cmd.review || action == "resume_review" {
            // Count the full roster, including human seats not dealt into this hand.
            if !self.running()
                || self
                    .players
                    .iter()
                    .enumerate()
                    .any(|(i, p)| p.token.is_some() != (i == me))
            {
                return Err("只有单人对战支持行动后暂停并查看点评".into());
            }
            if cmd.review && !matches!(action, "fold" | "check" | "call" | "raise_to" | "all_in") {
                return Err("请在轮到你行动时开启点评".into());
            }
        }
        if self.review_paused {
            if action != "resume_review" {
                return Err("请先结束本次点评".into());
            }
            self.review_paused = false;
            self.turn_started = SystemTime::now();
            self.seq += 1;
            return Ok(());
        }
        if action == "resume_review" {
            return Err("当前没有进行中的点评".into());
        }
        if action == "reserve_rebuy" {
            if self.rules.mode != Mode::Cash || !self.running() || self.timeout_ready() {
                return Err("只能在常规桌对局中预约补充筹码".into());
            }
            let target = cmd.buy_in.ok_or("请填写要补到的筹码总额")?;
            if target != 0 {
                self.check_buy_in(target)?;
            }
            let player = &mut self.players[me];
            if cmd.rebuy_revision != Some(player.rebuy_revision) {
                return Err("预约金额已变更，请重新确认".into());
            }
            if target != 0 && player.stack >= target {
                return Err("目标金额必须高于当前筹码".into());
            }
            // Save in the room transaction without changing the betting
            // revision, the actor's draft, or their turn deadline.
            if target == 0 && player.pending_rebuy.is_none() {
                return Err("当前没有待补充的筹码".into());
            }
            player.rebuy_revision = player
                .rebuy_revision
                .checked_add(1)
                .ok_or("预约次数已达上限")?;
            player.pending_rebuy = (target > 0).then_some(target);
            return Ok(());
        }
        if self.running() {
            // Expiry changes the allowed command even though the hand's seq
            // has not advanced. Check under the same lock as the action.
            if action == "advance" {
                return self.advance_timeout();
            }
            if self.timeout_ready() {
                return Err("行动已超时，请等待下一位玩家行动".into());
            }
            let h = self.hand.as_mut().unwrap();
            let actor = h.actor().unwrap();
            if self.dealt[actor] != me {
                return Err("还没轮到你行动".into());
            }
            if !matches!(action, "fold" | "check" | "call" | "raise_to" | "all_in") {
                return Err("请等本手结束后再操作".into());
            }
            h.act(actor, action, cmd.to.unwrap_or(0))?;
            self.refresh();
            self.review_paused = cmd.review && self.running();
            self.next_paused = cmd.review && self.between_hands();
            return Ok(());
        }
        if matches!(action, "pause_next" | "resume_next") {
            return self.set_next_paused(me, action == "pause_next");
        }
        if self.platform && action == "transfer" {
            let i = cmd.seat.ok_or("缺少座位")?;
            if me != self.owner
                || i == me
                || self
                    .players
                    .get(i)
                    .is_none_or(|p| p.token.is_none() || !p.online())
            {
                return Err("房主只能移交给其他在线玩家".into());
            }
            self.owner = i;
            self.owner_seen = self.players[i].presence.as_ref().unwrap().last;
            self.seq += 1;
            return Ok(());
        }
        if self.platform && self.tournament_started() && action == "leave" {
            self.retire(me);
            return Ok(());
        }
        if self.tournament_started() && action != "start" {
            return Err("锦标赛开始后，不能补充筹码或更换玩家".into());
        }
        match action {
            "leave" => self.remove(me),
            "rebuy" => {
                if self.rules.mode != Mode::Cash {
                    return Err("锦标赛不能补充筹码".into());
                }
                let amount = cmd.buy_in.ok_or("请填写要补到的筹码总额")?;
                self.check_buy_in(amount)?;
                if amount <= self.players[me].stack {
                    return Err("目标金额必须高于当前筹码".into());
                }
                self.players[me].stack = amount;
                self.seq += 1;
            }
            _ if me != self.owner => return Err("仅房主可执行此操作".into()),
            "set_listing" if self.can_list() => {
                self.rules.listed = cmd.listed.ok_or("请选择是否在大厅公开")?;
                self.seq += 1;
            }
            "add_bot" => self.add_bot(
                cmd.kind.as_deref().unwrap_or("steady"),
                cmd.buy_in.unwrap_or(self.rules.buy_in),
            )?,
            "replace_bots" => self.replace_bots(&cmd)?,
            "start" => self.start(None)?,
            "remove_bot" | "kick" => {
                let i = cmd.seat.ok_or("缺少座位")?;
                if i == me
                    || i >= self.players.len()
                    || (action == "kick") != self.players[i].token.is_some()
                {
                    return Err("请检查座位".into());
                }
                if self.platform && action == "kick" {
                    let account = self.players[i].account.clone().ok_or("账号无效")?;
                    if self.blocked.len() >= 512 {
                        return Err("本桌移出人数已达上限".into());
                    }
                    self.blocked.insert(account);
                }
                self.remove(i);
            }
            _ => return Err("当前无法执行该操作".into()),
        }
        Ok(())
    }
    pub fn view(&self, me: usize) -> Value {
        let (level, stakes, remaining) = self.rules.level(self.number);
        let winner = self.winner();
        let mut replay = vec![];
        let hand = self.hand.as_ref().map(|h| {
            let viewer = self
                .dealt
                .iter()
                .position(|&i| i == me)
                .unwrap_or(usize::MAX);
            let mut v = h.view(viewer);
            let expired = self.timeout_ready();
            v["timeout_ready"] = json!(expired);
            // Only mask the live controls. A replay records the choices
            // offered at the start of the turn, before its clock expired.
            if self.review_paused || expired {
                v["legal"] = Value::Null;
            } else if let Some((call_add, check)) = h.waiting_price(viewer) {
                v["pre_action"] = json!({"call_add":call_add,"check":check});
            }
            if self.review_paused {
                v["review_paused"] = json!(true);
            } else if h
                .actor()
                .is_some_and(|i| self.players[self.dealt[i]].token.is_some())
            {
                if let Ok(start) = self.turn_started.duration_since(SystemTime::UNIX_EPOCH) {
                    v["turn_deadline_ms"] = json!((start + HUMAN_TIMEOUT).as_millis());
                }
            }
            if h.actor().is_none() && v["replay_limited"] == true {
                v["log"]
                    .as_array_mut()
                    .unwrap()
                    .push(json!("本手超过逐步回放上限，结算和行动记录仍可保存。"));
            }
            replay = h.replay(viewer);
            for snapshot in replay.iter_mut().chain(std::iter::once(&mut v)) {
                for (seat, &idx) in self.dealt.iter().enumerate() {
                    let p = &self.players[idx];
                    let out = &mut snapshot["seats"][seat];
                    out["name"] = json!(p.name);
                    out["kind"] = json!(p.kind);
                    out["roster_index"] = json!(idx);
                }
            }
            v
        });
        let players = self
            .players
            .iter()
            .map(|p| {
                json!({"name":p.name,"stack":p.stack,
                "kind":p.kind,"eliminated":p.eliminated})
            })
            .collect::<Vec<_>>();
        let mut state = json!({"room":self.code,"seq":self.seq,"me":me,"host":self.owner==me,"players":players,
          "mode":self.rules.mode,"sb":stakes.sb,"bb":stakes.bb,"ante":stakes.ante,
          "rake_bps":stakes.rake_bps,"rake_cap":stakes.rake_cap,
          "levels":self.rules.levels,"level":level,"hands_left_in_level":remaining,
          "tournament_started":self.tournament_started(),"tournament_over":winner.is_some(),"winner":winner,
          "buy_in":self.rules.buy_in,"min_buy_in":self.rules.min_buy_in,
          "max_buy_in":self.rules.max_buy_in,"capacity":self.rules.capacity,
          "hand_no":self.number});
        if let Some(player) = self
            .players
            .get(me)
            .filter(|_| self.rules.mode == Mode::Cash)
        {
            let min = self.rules.min_buy_in.max(player.stack.saturating_add(1));
            state["top_up"] = json!({
                "min": (min <= self.rules.max_buy_in).then_some(min),
                "max": self.rules.max_buy_in,
                "pending": player.pending_rebuy,
                "revision": player.rebuy_revision,
                "after_hand": self.running(),
            });
        }
        if self.platform {
            state["owner"] = json!(self.owner);
            if me == self.owner && self.can_list() && !self.tournament_started() {
                state["listed"] = json!(self.rules.listed);
            }
            for (i, p) in self.players.iter().enumerate() {
                if p.token.is_some() {
                    state["players"][i]["online"] = json!(p.online());
                }
            }
        }
        // Move the timeline instead of serializing every snapshot twice.
        state["hand"] = hand.unwrap_or(Value::Null);
        if self.between_hands() {
            state["next_hand"] = self.next_view();
        }
        state["replay"] = Value::Array(replay);
        state
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn table() -> Room {
        let rules = Create {
            name: "Alice".into(),
            capacity: 3,
            bots: 0,
            solo: None,
            listed: false,
            bot_kind: None,
            sb: 1,
            bb: 2,
            min_buy_in: 20,
            max_buy_in: 400,
            buy_in: 200,
            mode: Mode::Cash,
            ante: 0,
            levels: vec![],
            rake_bps: 0,
            rake_cap: 0,
        };
        let mut room = Room::new("ABCDEF".into(), rules).unwrap().0;
        room.join("Bob", 200).unwrap();
        room
    }
    fn play(room: &mut Room, seat: usize, action: &str) -> Result<()> {
        room.command(
            seat,
            Command {
                seq: room.seq,
                action: action.into(),
                to: None,
                seat: None,
                buy_in: None,
                rebuy_revision: None,
                listed: None,
                kind: None,
                review: false,
            },
        )
    }

    #[test]
    fn cash_top_up_uses_the_table_cap_and_cannot_touch_a_live_pot() {
        let mut r = table();
        let buy = |r: &mut Room, n| {
            r.command(
                0,
                serde_json::from_value(json!({
                    "action":"rebuy","seq":r.seq,"buy_in":n
                }))
                .unwrap(),
            )
        };
        assert_eq!(r.view(0)["top_up"]["min"], 201);
        assert!(buy(&mut r, 200).is_err());
        assert!(buy(&mut r, 401).is_err());
        buy(&mut r, 400).unwrap();
        assert!(r.view(0)["top_up"]["min"].is_null());
        play(&mut r, 0, "start").unwrap();
        let before = r.view(0);
        assert!(buy(&mut r, 400).is_err());
        assert_eq!(r.view(0)["hand"], before["hand"]);
        let mut t = Room::new("TOUR00".into(), tournament()).unwrap().0;
        assert!(t.view(0).get("top_up").is_none());
        assert!(buy(&mut t, 200).is_err());
    }

    #[test]
    fn reserved_chips_settle_once_without_resetting_the_actor_or_rewriting_results() {
        let mut r = table();
        play(&mut r, 0, "start").unwrap();
        let reserve = |r: &mut Room, seat, n, previous: Option<u64>| {
            r.command(
                seat,
                serde_json::from_value(json!({
                    "action":"reserve_rebuy","seq":r.seq,"buy_in":n,"rebuy_revision":previous
                }))
                .unwrap(),
            )
        };
        let before = (r.seq, r.turn_started, r.view(0)["hand"].clone());
        assert!(reserve(&mut r, 0, 401, Some(0)).is_err());
        let other = r.private_version(1);
        reserve(&mut r, 0, 300, Some(0)).unwrap();
        assert_eq!(other, r.private_version(1));
        assert_eq!(r.private_version(0).1, 1);
        assert!(reserve(&mut r, 0, 280, Some(0)).is_err());
        assert_eq!(r.view(0)["top_up"]["pending"], 300);
        assert!(r.view(1)["top_up"]["pending"].is_null());
        reserve(&mut r, 0, 0, Some(1)).unwrap();
        assert!(reserve(&mut r, 0, 300, Some(0)).is_err());
        reserve(&mut r, 0, 400, Some(2)).unwrap();
        reserve(&mut r, 1, 200, Some(0)).unwrap();
        assert_eq!((r.seq, r.turn_started, r.view(0)["hand"].clone()), before);
        play(&mut r, 0, "fold").unwrap();
        assert_eq!(r.players[0].stack, 400);
        assert_eq!(r.players[1].stack, 201);
        assert_eq!(r.view(0)["hand"]["seats"][0]["stack"], 199);
        assert!(r.players.iter().all(|p| p.pending_rebuy.is_none()));
        assert!(reserve(&mut r, 1, 300, None).is_err());
        play(&mut r, 0, "start").unwrap();
        assert_eq!(r.players[0].stack, 398);
    }

    fn tournament() -> Create {
        serde_json::from_value(json!({
            "name": "Alice", "capacity": 4, "bots": 0,
            "sb": 1, "bb": 2, "ante": 1, "buy_in": 200,
            "min_buy_in": 20, "max_buy_in": 500, "mode": "tournament",
            "levels": [
                {"sb": 1, "bb": 2, "ante": 1, "hands": 2},
                {"sb": 2, "bb": 4, "ante": 2, "hands": 1}
            ]
        }))
        .unwrap()
    }

    fn hosted(rules: Create) -> Room {
        let (mut r, token) = Room::new("ABCDEF".into(), rules).unwrap();
        r.bind_creator(Some("owner".into()));
        r.enable_platform(&token).unwrap();
        r.join_as("Guest 1", 200, Some("guest".into())).unwrap();
        r
    }

    #[test]
    fn old_room_snapshots_do_not_appear_in_the_public_directory() {
        let mut archive = serde_json::to_value(hosted(table().rules)).unwrap();
        let rules = archive["rules"].as_object_mut().unwrap();
        rules.remove("solo");
        rules.remove("listed");
        let room: Room = serde_json::from_value(archive).unwrap();
        assert!(!room.listed());
        assert_eq!(room.view(0)["listed"], false);
        assert!(room.view(1).get("listed").is_none());
        assert!(room.can_join());
    }

    #[test]
    fn full_gateway_backlog_halts_new_deals_and_keeps_unacked_results() {
        let mut r = hosted(table().rules);
        for _ in 0..32 {
            play(&mut r, 0, "start").unwrap();
            let seat = r.dealt[r.hand.as_ref().unwrap().actor().unwrap()];
            play(&mut r, seat, "fold").unwrap();
        }
        let ids: Vec<_> = r.results().map(|(_, _, id)| id).collect();
        assert_eq!(ids.len(), 32);
        let stacks = r.hand.as_ref().unwrap().stacks();
        assert!(play(&mut r, 0, "start").is_err());
        assert_eq!(r.hand.as_ref().unwrap().stacks(), stacks);
        assert_eq!(r.acknowledge(&[ids[0].clone()].into_iter().collect()), 1);
        play(&mut r, 0, "start").unwrap();
        assert!(r.result(&ids[0]).is_none());
        assert!(r.result(&ids[1]).is_some());
    }

    #[test]
    fn reserved_names_and_waiting_room_idle_deadline() {
        let mut r = hosted(table().rules);
        for name in [
            "Bot 1",
            "BOT2",
            "Ｂｏｔ ３",
            "ai  7",
            "A I",
            "Guest 1",
            " guest 1 ",
        ] {
            assert!(r.join_as(name, 200, Some("player1".into())).is_err());
        }
        r.lobby_activity = Some(SystemTime::now() - LOBBY_IDLE);
        r.seen(0);
        assert!(r.expired());
        assert!(r.resume("owner").is_none());
        r.lobby_activity = Some(SystemTime::now() - LOBBY_IDLE + Duration::from_secs(2));
        let then = r.lobby_activity;
        assert!(play(&mut r, 1, "add_bot").is_err());
        assert_eq!(r.lobby_activity, then);
        play(&mut r, 0, "add_bot").unwrap();
        assert!(r.lobby_activity > then);
        assert_eq!(r.players[2].name, "Bot 1");
        play(&mut r, 0, "start").unwrap();
        r.lobby_activity = Some(SystemTime::now() - LOBBY_IDLE);
        assert!(!r.expired());
    }

    #[test]
    fn heartbeat_recovery_transfer_and_vacant_expiry() {
        let mut r = hosted(table().rules);
        assert!(!r.presence_due());
        r.players[0].presence.as_mut().unwrap().last -= OFFLINE;
        assert!(r.presence_due());
        r.maintain_presence();
        assert_eq!(r.owner, 0);
        assert_eq!(r.view(1)["players"][0]["online"], false);
        let seq = r.seq;
        let ticket = r.resume("owner").unwrap();
        assert_eq!(
            r.identify(ticket["token"].as_str().unwrap(), Some("owner")),
            Some(0)
        );
        assert_eq!(r.seq, seq);
        assert!(!r.heartbeat(0));
        r.seen(0);
        assert_eq!(r.view(1)["players"][0]["online"], true);
        assert!(!r.presence_due());
        r.owner_seen -= HUMAN_TIMEOUT;
        r.players[0].presence.as_mut().unwrap().last = r.owner_seen;
        r.maintain_presence();
        assert_eq!(r.owner, 1);
        r.seen(0);
        assert_eq!(r.owner, 1);
        r.players[0].presence.as_mut().unwrap().last -= PLATFORM_TTL;
        r.maintain_presence();
        assert_eq!(r.players.len(), 1);
        assert_eq!(r.owner, 0);
        assert_eq!(r.players[0].name, "Guest 1");
        assert!(r.resume("owner").is_none());
        r.last_seen -= PLATFORM_TTL;
        assert!(r.expired());
        assert!(r.resume("guest").is_none());
    }

    #[test]
    fn offline_player_waits_for_settlement_before_release() {
        for rules in [table().rules, tournament()] {
            let mut r = hosted(rules);
            play(&mut r, 0, "start").unwrap();
            let before = r.view(0)["hand"].clone();
            let old = r.players[0].presence.as_mut().unwrap();
            old.last -= PLATFORM_TTL;
            r.owner_seen = old.last;
            r.maintain_presence();
            assert_eq!(r.players.len(), 2);
            assert_eq!(r.owner, 1);
            assert_eq!(r.view(0)["hand"], before);
            assert!(!r.presence_due());
            assert!(play(&mut r, 0, "leave").is_err());
            r.turn_started -= HUMAN_TIMEOUT;
            assert!(r.automatic_timeout_due());
            r.advance_timeout().unwrap();
            assert!(!r.running());
            assert!(r.presence_due());
            let stack = r.players[1].stack;
            r.maintain_presence();
            assert!(r.resume("owner").is_none());
            assert_eq!(r.players[r.owner].stack, stack);
            if r.tournament_started() {
                assert_eq!(r.players.len(), 2);
                assert_eq!(r.players[0].name, "Bot 1");
                assert_eq!(r.players.iter().map(|p| p.stack).sum::<u64>(), 400);
            } else {
                assert_eq!(r.players.len(), 1);
            }
        }
    }

    #[test]
    fn cash_skips_offline_seats_and_tournament_waits_before_first_deal() {
        for rules in [table().rules, tournament()] {
            let mut r = hosted(rules);
            r.players[1].presence.as_mut().unwrap().last -= OFFLINE;
            r.maintain_presence();
            r.add_bot("steady", 200).unwrap();
            if r.rules.mode == Mode::Tournament {
                assert!(play(&mut r, 0, "start").is_err());
                r.seen(1);
                play(&mut r, 0, "start").unwrap();
                assert_eq!(r.dealt, [0, 1, 2]);
            } else {
                play(&mut r, 0, "start").unwrap();
                assert_eq!(r.dealt, [0, 2]);
                r.seen(1);
                assert_eq!(r.dealt, [0, 2]);
                assert_eq!(r.players[1].stack, 200);
            }
        }
    }

    fn empty_bot_table() -> Room {
        let mut r = table();
        r.rules.capacity = 6;
        for kind in ["steady", "loose", "book", "tight"] {
            r.add_bot(kind, 120).unwrap();
        }
        // Both a human and two AIs sat out. The roster and dealt indices
        // intentionally disagree. Settle the three-handed pot by folding.
        for i in [1, 2, 5] {
            r.players[i].stack = 0;
        }
        play(&mut r, 0, "start").unwrap();
        assert_eq!(r.dealt, [0, 3, 4]);
        while let Some(i) = r.hand.as_ref().unwrap().actor() {
            let seat = r.dealt[i];
            play(&mut r, seat, "fold").unwrap();
        }
        assert!(!r.view(0)["replay"].as_array().unwrap().is_empty());
        r
    }

    fn replace_request(seq: u64, fields: Value) -> Command {
        let mut cmd = json!({"seq":seq,"action":"replace_bots"});
        cmd.as_object_mut()
            .unwrap()
            .extend(fields.as_object().unwrap().clone());
        serde_json::from_value(cmd).unwrap()
    }

    #[test]
    fn replace_all_empty_bots_commits_once_without_reordering_or_funding_people() {
        let mut r = empty_bot_table();
        let original = r.view(0);
        let positions = (r.owner, r.next_button, r.previous_bb, r.number);
        let seq = r.seq;
        let args = json!({"buy_in":137,"seat":null,"kind":null});
        r.command(0, replace_request(seq, args.clone())).unwrap();
        assert_eq!(r.seq, seq + 1);
        assert_eq!((r.owner, r.next_button, r.previous_bb, r.number), positions);
        let after = r.view(0);
        let mut expected = original["players"].clone();
        for i in [2, 5] {
            expected[i]["stack"] = json!(137);
        }
        assert_eq!(after["players"], expected);
        assert!(r.hand.is_none() && r.dealt.is_empty());
        assert_eq!(after["replay"], json!([]));
        let duplicate = r.command(0, replace_request(seq, args)).unwrap_err();
        assert!(duplicate.contains("更新"));
        assert!(r
            .command(0, replace_request(r.seq, json!({"buy_in":25})))
            .is_err());
        assert_eq!(r.view(0), after);
        play(&mut r, 0, "start").unwrap();
        assert_eq!(r.dealt, [0, 2, 3, 4, 5]);
    }

    #[test]
    fn replace_one_uses_roster_index_and_can_change_only_its_strategy() {
        let mut r = empty_bot_table();
        let seq = r.seq;
        let mut expected = r.view(0)["players"].clone();
        expected[5]["stack"] = json!(400);
        expected[5]["kind"] = json!("hybrid");
        let request = replace_request(seq, json!({"buy_in":400,"seat":5,"kind":"hybrid"}));
        r.command(0, request).unwrap();
        assert_eq!(r.view(0)["players"], expected);
        let old = replace_request(seq, json!({"buy_in":20}));
        assert!(r.command(0, old).unwrap_err().contains("更新"));
        assert_eq!(r.view(0)["players"], expected);
        let remaining = replace_request(r.seq, json!({"buy_in":20,"kind":"search"}));
        r.command(0, remaining).unwrap();
        expected[2]["stack"] = json!(20);
        expected[2]["kind"] = json!("search");
        assert_eq!(r.view(0)["players"], expected);
        assert_eq!(r.seq, seq + 2);
    }

    #[test]
    fn invalid_replacements_leave_all_seats_and_private_history_unchanged() {
        let mut r = empty_bot_table();
        let before = serde_json::to_value(&r).unwrap();
        let guest = replace_request(r.seq, json!({"buy_in":150}));
        assert!(r.command(1, guest).unwrap_err().contains("房主"));
        for fields in [
            json!({}),
            json!({"buy_in":19}),
            json!({"buy_in":401}),
            json!({"buy_in":150,"kind":""}),
            json!({"buy_in":150,"kind":"human"}),
            json!({"buy_in":150,"seat":0}),
            json!({"buy_in":150,"seat":1}),
            json!({"buy_in":150,"seat":3}),
            json!({"buy_in":150,"seat":6}),
            json!({"buy_in":150,"review":true}),
            json!({"buy_in":150,"to":1}),
        ] {
            let invalid = replace_request(r.seq, fields);
            assert!(r.command(0, invalid).is_err());
            assert_eq!(serde_json::to_value(&r).unwrap(), before);
        }
        play(&mut r, 0, "start").unwrap();
        let while_playing = replace_request(r.seq, json!({"buy_in":150}));
        let live = serde_json::to_value(&r).unwrap();
        assert!(r.command(0, while_playing).is_err());
        assert_eq!(serde_json::to_value(&r).unwrap(), live);
        let mut rules = tournament();
        rules.bots = 2;
        let mut t = Room::new("T".into(), rules).unwrap().0;
        t.players[2].stack = 0;
        t.players[2].eliminated = true;
        for number in [0, 1] {
            t.number = number;
            let locked = serde_json::to_value(&t).unwrap();
            let request = replace_request(t.seq, json!({"buy_in":200}));
            assert!(t.command(0, request).is_err());
            assert_eq!(serde_json::to_value(&t).unwrap(), locked);
        }
    }

    #[test]
    fn validate_levels_and_fixed_buy_in() {
        let mut rules = tournament();
        rules.levels[1].bb = 2;
        assert!(Room::new("T".into(), rules).is_err());
        let mut rules = tournament();
        rules.levels[0].ante = 0;
        assert!(Room::new("T".into(), rules).is_err());
        let mut rules = tournament();
        rules.rake_bps = 500;
        rules.rake_cap = 4;
        assert!(Room::new("T".into(), rules).is_err());
        let mut r = Room::new("T".into(), tournament()).unwrap().0;
        assert!(r.join("Bob", 210).is_err());
        assert!(r.add_bot("loose", 100).is_err());
        r.join("Bob", 200).unwrap();
        assert_eq!(r.view(0)["hands_left_in_level"], 2);
        for hand in 1..=4 {
            play(&mut r, 0, "start").unwrap();
            let v = r.view(0);
            assert_eq!(v["hand_no"], hand);
            assert_eq!(v["hand"]["button"], (hand - 1) % 2);
            assert_eq!(v["level"], if hand <= 2 { 1 } else { 2 });
            assert_eq!(v["hand"]["pot"], if hand <= 2 { 5 } else { 10 });
            if hand <= 2 {
                assert_eq!(v["hands_left_in_level"], 2 - hand);
            } else {
                assert!(v["hands_left_in_level"].is_null());
            }
            play(&mut r, (hand - 1) % 2, "fold").unwrap();
            assert!(r.join("Eve", 200).is_err());
            for action in ["add_bot", "leave", "kick", "rebuy"] {
                assert!(play(&mut r, 0, action).is_err());
            }
        }
    }

    #[test]
    fn all_in_is_not_elimination_until_paid_and_winner_stops_play() {
        use rand::{rngs::StdRng, SeedableRng};
        let mut r = Room::new("T".into(), tournament()).unwrap().0;
        r.join("Bob", 200).unwrap();
        // Replicate a heads-up all-in with fixed deals, continuing on ties.
        let mut rng = StdRng::seed_from_u64(1);
        for _ in 0..20 {
            play(&mut r, 0, "start").unwrap();
            let actor = r.hand.as_ref().unwrap().actor().unwrap();
            let (_, stakes, _) = r.rules.level(r.number);
            r.hand = Some(Hand::with_stakes_rng(vec![200; 2], actor, stakes, &mut rng).unwrap());
            play(&mut r, actor, "all_in").unwrap();
            let v = r.view(1 - actor);
            assert_eq!(v["players"][actor]["stack"], 0);
            assert_eq!(v["players"][actor]["eliminated"], false);
            assert_eq!(v["tournament_over"], false);
            play(&mut r, 1 - actor, "call").unwrap();
            if r.winner().is_some() {
                break;
            }
        }
        let winner = r.players.iter().position(|p| p.stack == 400).unwrap();
        let v = r.view(0);
        assert_eq!(v["players"][1 - winner]["eliminated"], true);
        assert_eq!(v["tournament_over"], true);
        assert_eq!(v["winner"], r.players[winner].name);
        assert!(play(&mut r, 0, "start").is_err());
    }

    #[test]
    fn spectator_host_can_continue_after_busting_and_big_blind_moves() {
        let mut rules = tournament();
        rules.bots = 2;
        let mut r = Room::new("T".into(), rules).unwrap().0;
        // State after seat 0 busted, seat 2 was the big blind.
        r.number = 1;
        r.previous_bb = Some(2);
        r.next_button = 1;
        r.players[0].stack = 0;
        r.players[0].eliminated = true;
        r.players[2].stack = 400;
        play(&mut r, 0, "start").unwrap();
        let v = r.view(0);
        assert_eq!(v["hand"]["button"], 1);
        assert_eq!(r.previous_bb, Some(1));
        assert_eq!(v["hand"]["seats"][1]["roster_index"], 2);
        assert_eq!(v["hand"]["seats"][0]["cards"], json!([]));
        assert_eq!(v["hand"]["seats"][1]["cards"], json!([]));
        assert!(v["hand"]["legal"].is_null());
    }

    #[test]
    fn tournament_blind_advances_from_previous_bb_across_eliminations() {
        // Last hand: 0 button, 1 SB, 2 BB, 3 UTG. The button may stay put
        // after a blind busts, but 3 must get the next BB whenever still in.
        for (busted, next_bb, button) in [
            (0b0100, 3, 0),
            (0b0010, 3, 0),
            (0b1000, 0, 1),
            (0b1100, 0, 1),
            (0b1001, 1, 2),
        ] {
            let mut rules = tournament();
            rules.bots = 3;
            let mut r = Room::new("T".into(), rules).unwrap().0;
            r.number = 1;
            r.previous_bb = Some(2);
            r.next_button = 1;
            for (i, player) in r.players.iter_mut().enumerate() {
                if busted & (1 << i) != 0 {
                    player.stack = 0;
                    player.eliminated = true;
                }
            }
            play(&mut r, 0, "start").unwrap();
            let view = r.view(0);
            let h = &view["hand"];
            let dealer = h["button"].as_u64().unwrap() as usize;
            assert_eq!(h["seats"][dealer]["roster_index"], button);
            let big = (dealer + if r.dealt.len() == 2 { 1 } else { 2 }) % r.dealt.len();
            assert_eq!(h["seats"][big]["roster_index"], next_bb);
            assert_eq!(h["seats"][big]["bet"], 2);
            assert_eq!(r.previous_bb, Some(next_bb));
        }
    }

    #[test]
    fn hints_require_the_current_human_and_matching_unexpired_version() {
        let mut r = table();
        assert!(r.search_hand(0, r.seq).is_err());
        play(&mut r, 0, "start").unwrap();
        let version = r.seq;
        assert!(r.search_hand(1, version).is_err());
        assert!(r.search_hand(0, version - 1).is_err());
        let mut shadow = r.search_hand(0, version).unwrap();
        assert_eq!(shadow.actor(), Some(0));
        let visible = shadow.view(0);
        assert_eq!(visible["seats"][1]["cards"], json!([]));
        assert_eq!(visible["log"], json!([]));
        assert_eq!(visible["events"], json!([]));
        shadow.act(0, "fold", 0).unwrap();
        let settled = shadow.view(0);
        assert_eq!(settled["events"], json!([]));
        assert_eq!(settled["log"], json!([]));
        assert!(shadow.replay(0).is_empty());
        assert!(r.search_auth(0, version).is_ok());
        r.turn_started -= HUMAN_TIMEOUT;
        assert!(r.search_auth(0, version).is_err());
        assert!(r.search_hand(0, version).is_err());
    }

    #[test]
    fn saved_hands_from_before_public_events_keep_their_log_and_resume_in_place() {
        let mut r = table();
        play(&mut r, 0, "start").unwrap();
        play(&mut r, 0, "call").unwrap();
        let mut saved = serde_json::to_value(&r).unwrap();
        let hand = &mut saved["hand"];
        hand.as_object_mut().unwrap().remove("events");
        for frame in hand["history"].as_array_mut().unwrap() {
            frame.as_object_mut().unwrap().remove("event_len");
        }
        let mut restored: Room = serde_json::from_value(saved).unwrap();
        let before = restored.view(1);
        assert_eq!(before["hand"]["events"], json!([]));
        assert_eq!(before["hand"]["log"], r.view(1)["hand"]["log"]);
        play(&mut restored, 1, "check").unwrap();
        play(&mut restored, 1, "all_in").unwrap();
        play(&mut restored, 0, "fold").unwrap();
        let after = restored.view(1);
        assert_eq!(after["replay"][0]["events"], json!([]));
        assert_eq!(after["replay"][1]["events"], json!([]));
        assert_eq!(after["replay"][2]["events"][0]["kind"], "check");
        assert_eq!(after["replay"][3]["events"][0]["amount"], 4);
        assert_eq!(after["replay"][3]["events"][1]["kind"], "flop");
        let saved = serde_json::to_vec(&restored).unwrap();
        let again: Room = serde_json::from_slice(&saved).unwrap();
        assert_eq!(again.view(1), after);
    }

    #[test]
    fn hybrid_survives_snapshot_and_default_cycle_stays_unchanged() {
        let mut cfg = tournament();
        cfg.bots = 3;
        let normal = Room::new("ABCDEF".into(), cfg.clone()).unwrap().0;
        let kinds: Vec<_> = normal.players.iter().map(|p| p.kind.as_str()).collect();
        assert_eq!(kinds, ["human", "steady", "tight", "loose"]);
        cfg.bots = 1;
        cfg.bot_kind = Some("hybrid".into());
        let (mut r, ticket) = Room::new("ABCDEF".into(), cfg).unwrap();
        r.bind_creator(Some("alice".into()));
        play(&mut r, 0, "start").unwrap();
        play(&mut r, 0, "call").unwrap();
        let version = r.seq;
        let mut restored: Room = serde_json::from_slice(&serde_json::to_vec(&r).unwrap()).unwrap();
        assert_eq!(restored.identify(&ticket, Some("alice")), Some(0));
        assert_eq!(restored.identify(&ticket, None), None);
        assert_eq!(restored.players[1].kind, "hybrid");
        assert_eq!(restored.view(0), r.view(0));
        restored.turn_started -= BOT_PAUSE;
        restored.tick().unwrap();
        assert_eq!(restored.seq, version + 1);
        assert_eq!(restored.view(0)["hand"]["seats"][1]["cards"], json!([]));
    }

    #[test]
    fn reviewed_action_and_pause_are_atomic_and_persist_until_resume() {
        let mut r = table();
        r.remove(1);
        r.add_bot("steady", 200).unwrap();
        let review = |seq, action: &str| {
            serde_json::from_value::<Command>(json!({
                "seq":seq,"action":action,"review":true
            }))
            .unwrap()
        };
        assert!(r.command(0, review(r.seq, "start")).is_err());
        play(&mut r, 0, "start").unwrap();
        assert!(r.command(0, review(r.seq, "check")).is_err());
        assert!(r.command(0, review(r.seq, "advance")).is_err());
        assert!(!r.review_paused);
        let old_seq = r.seq;
        r.command(0, review(old_seq, "call")).unwrap();
        let mut r: Room = serde_json::from_slice(&serde_json::to_vec(&r).unwrap()).unwrap();
        assert_eq!(r.seq, old_seq + 1);
        let expected = r.view(0);
        assert_eq!(expected["hand"]["pot"], 4);
        assert_eq!(expected["hand"]["review_paused"], true);
        assert!(expected["hand"]["legal"].is_null());
        assert!(expected["hand"].get("turn_deadline_ms").is_none());
        assert!(r.join("Bob", 200).is_err());
        assert!(r.search_auth(0, r.seq).is_err());
        assert!(play(&mut r, 1, "resume_review").is_err());
        assert!(play(&mut r, 0, "advance").is_err());
        assert!(play(&mut r, 0, "start").is_err());
        assert!(r.command(0, review(old_seq, "call")).is_err());
        r.turn_started -= HUMAN_TIMEOUT + BOT_PAUSE;
        r.tick().unwrap();
        assert_eq!(r.view(0), expected);
        play(&mut r, 0, "resume_review").unwrap();
        assert_eq!(r.seq, old_seq + 2);
        assert!(!r.review_paused);
        assert!(play(&mut r, 0, "resume_review").is_err());
        r.tick().unwrap();
        assert_eq!(r.seq, old_seq + 2);
        r.turn_started -= BOT_PAUSE;
        r.tick().unwrap();
        assert_eq!(r.seq, old_seq + 3);
    }
    #[test]
    fn review_preserves_the_full_clock_across_streets() {
        let mut r = table();
        r.remove(1);
        r.add_bot("steady", 200).unwrap();
        // Seat 0 closes the preflop action from the BB and acts first on the flop.
        r.next_button = 1;
        play(&mut r, 0, "start").unwrap();
        play(&mut r, 1, "call").unwrap();
        let review = serde_json::from_value(json!({
            "seq":r.seq,"action":"check","review":true
        }))
        .unwrap();
        r.command(0, review).unwrap();
        r.turn_started -= HUMAN_TIMEOUT + BOT_PAUSE;
        let paused = r.view(0);
        assert_eq!(paused["hand"]["actor"], 0);
        assert_eq!(paused["hand"]["street"], "flop");
        assert_eq!(paused["hand"]["timeout_ready"], false);
        assert!(paused["hand"].get("turn_deadline_ms").is_none());
        assert!(paused["hand"]["legal"].is_null());
        assert!(play(&mut r, 0, "advance").is_err());
        assert!(play(&mut r, 0, "check").is_err());
        assert!(r.search_auth(0, r.seq).is_err());
        let before_resume = SystemTime::now();
        play(&mut r, 0, "resume_review").unwrap();
        let live = r.view(0);
        assert!(r.turn_started >= before_resume);
        assert_eq!(live["hand"]["timeout_ready"], false);
        assert!(live["hand"].get("turn_deadline_ms").is_some());
        assert_eq!(live["hand"]["legal"]["check"], true);
        r.turn_started -= HUMAN_TIMEOUT;
        assert!(r.timeout_ready());
    }
    #[test]
    fn review_never_pauses_multiplayer_and_only_holds_the_clock_after_settlement() {
        let mut r = table();
        play(&mut r, 0, "start").unwrap();
        let before = r.view(0);
        let review = |seq, action: &str| {
            serde_json::from_value(json!({"seq":seq,"action":action,"review":true})).unwrap()
        };
        assert!(r.command(0, review(r.seq, "call")).is_err());
        assert_eq!(r.view(0), before);
        play(&mut r, 0, "fold").unwrap();
        r.remove(1);
        r.add_bot("steady", 200).unwrap();
        r.next_button = 0;
        r.previous_bb = None;
        play(&mut r, 0, "start").unwrap();
        r.command(0, review(r.seq, "fold")).unwrap();
        assert!(!r.review_paused && !r.running());
        assert!(r.view(0)["hand"].get("review_paused").is_none());
        assert_eq!(
            r.view(0)["next_hand"],
            json!({"deadline_ms":null,"paused":true,"can_pause":true})
        );
        r.join("Carol", 200).unwrap();
        assert!(!r.next_paused && r.next_deadline.is_some());
    }
    #[test]
    fn search_bot_is_private_and_advances_one_legal_action() {
        let mut cfg = tournament();
        cfg.bots = 1;
        cfg.bot_kind = Some("search".into());
        let mut r = Room::new("T".into(), cfg).unwrap().0;
        play(&mut r, 0, "start").unwrap();
        play(&mut r, 0, "call").unwrap();
        let version = r.seq;
        assert_eq!(r.players[1].kind, "search");
        assert!(r.search_auth(1, version).is_err());
        r.turn_started -= BOT_PAUSE;
        r.tick().unwrap();
        assert_eq!(r.seq, version + 1);
        let v = r.view(0);
        assert_eq!(v["hand"]["seats"][1]["cards"], json!([]));
        assert!(v.get("actions").is_none());
    }

    #[test]
    fn guest_can_advance_even_if_idle_host_is_still_connected() {
        let mut r = table();
        play(&mut r, 0, "start").unwrap();
        r.turn_started -= HUMAN_TIMEOUT;
        r.seen(0);
        let guest = r.view(1);
        assert_eq!(guest["host"], false);
        assert_eq!(guest["hand"]["timeout_ready"], true);
        assert_eq!(
            guest["hand"]["turn_deadline_ms"],
            (r.turn_started + HUMAN_TIMEOUT)
                .duration_since(SystemTime::UNIX_EPOCH)
                .unwrap()
                .as_millis() as u64
        );
        play(&mut r, 1, "advance").unwrap();
        assert!(!r.running());
        assert!(r.view(0)["hand"].get("turn_deadline_ms").is_none());
        assert_eq!(r.owner, 0);
    }

    #[test]
    fn replay_is_private_and_never_inherited_by_replacement() {
        let mut r = table();
        play(&mut r, 0, "start").unwrap();
        let live = r.view(0);
        assert_eq!(live["replay"], json!([]));
        play(&mut r, 0, "fold").unwrap();
        let alice = r.view(0);
        let bob = r.view(1);
        let deal = &alice["replay"][0];
        assert_eq!(deal["seats"], live["hand"]["seats"]);
        assert_eq!(deal["seats"][1]["cards"], json!([]));
        assert_eq!(bob["replay"][0]["seats"][0]["cards"], json!([]));
        assert!(bob["replay"][0]["legal"].is_null());
        assert_eq!(bob["replay"][1]["street"], "finished");
        r.join("Eve", 200).unwrap();
        let spectator = r.view(2);
        assert_eq!(spectator["replay"][0]["seats"][0]["cards"], json!([]));
        assert_eq!(spectator["replay"][0]["seats"][1]["cards"], json!([]));
        play(&mut r, 0, "leave").unwrap();
        assert!(r.view(0)["hand"].is_null());
        assert_eq!(r.view(0)["replay"], json!([]));
    }

    #[test]
    fn timeout_changes_version_and_checks_when_free() {
        let mut r = table();
        play(&mut r, 0, "start").unwrap();
        play(&mut r, 0, "call").unwrap();
        let seq = r.seq;
        assert_eq!(r.version(), (seq, false));
        assert!(play(&mut r, 0, "advance").is_err());
        r.turn_started -= HUMAN_TIMEOUT;
        assert_eq!(r.version(), (seq, true));
        let expired = r.view(1);
        assert!(play(&mut r, 1, "check").is_err());
        assert!(play(&mut r, 1, "all_in").is_err());
        assert_eq!(r.view(1), expired);
        assert!(expired["hand"]["legal"].is_null());
        play(&mut r, 0, "advance").unwrap();
        assert_eq!(r.version(), (seq + 1, false));
        let next = r.view(1);
        assert_eq!(next["hand"]["street"], "flop");
        assert_eq!(next["hand"]["legal"]["check"], true);
        assert!(
            next["hand"]["turn_deadline_ms"].as_u64()
                > expired["hand"]["turn_deadline_ms"].as_u64()
        );
    }

    #[test]
    fn timeout_rejects_late_bets_and_preserves_the_recorded_choice() {
        let mut r = table();
        play(&mut r, 0, "start").unwrap();
        let legal = r.view(0)["hand"]["legal"].clone();
        assert_eq!(legal["call_add"], 1);
        r.turn_started -= HUMAN_TIMEOUT;
        let expired = r.view(0);
        let seq = r.seq;
        for action in ["all_in", "raise_to", "call", "fold"] {
            let cmd = serde_json::from_value(json!({
                "seq":seq,"action":action,"to":if action == "raise_to" { 6 } else { 0 }
            }))
            .unwrap();
            assert!(r.command(0, cmd).unwrap_err().contains("超时"));
            assert_eq!(r.view(0), expired);
        }
        assert!(expired["hand"]["legal"].is_null());
        assert_eq!(expired["hand"]["actor"], 0);
        play(&mut r, 0, "advance").unwrap();
        let after = r.view(0);
        assert_eq!(r.version(), (seq + 1, false));
        assert_eq!(after["hand"]["street"], "finished");
        assert_eq!(after["hand"]["seats"][0]["state"], "folded");
        assert_eq!(after["hand"]["seats"][0]["stack"], 199);
        assert_eq!(after["replay"][0]["legal"], legal);
        assert!(play(&mut r, 1, "advance").is_err());
    }

    #[test]
    fn timeout_cannot_be_converted_to_a_review_pause() {
        let mut r = table();
        r.remove(1);
        r.add_bot("steady", 200).unwrap();
        play(&mut r, 0, "start").unwrap();
        r.turn_started -= HUMAN_TIMEOUT;
        let mut restored: Room = serde_json::from_slice(&serde_json::to_vec(&r).unwrap()).unwrap();
        let before = restored.view(0);
        let cmd = serde_json::from_value(json!({
            "seq":r.seq,"action":"call","review":true
        }))
        .unwrap();
        assert!(restored.command(0, cmd).unwrap_err().contains("超时"));
        assert_eq!(restored.view(0), before);
        assert!(!restored.review_paused);
        play(&mut restored, 0, "advance").unwrap();
        assert!(!restored.running());
    }

    fn service_with(r: Room) -> (crate::Service, crate::Shared) {
        let code = r.code().to_owned();
        let table = crate::Table::new(r);
        let service = crate::Service {
            tables: std::sync::Mutex::new([(code, table.clone())].into()),
            auth: Default::default(),
            store: None,
        };
        (service, table)
    }

    #[test]
    fn first_deal_is_manual_and_lobby_changes_keep_the_next_deadline() {
        let mut r = table();
        assert!(r.view(0).get("next_hand").is_none());
        assert!(r.advance_next_hand().is_err());
        assert!(play(&mut r, 0, "pause_next").is_err());
        play(&mut r, 0, "start").unwrap();
        assert!(r.view(0).get("next_hand").is_none());
        let before = SystemTime::now();
        play(&mut r, 0, "fold").unwrap();
        let at = r.next_deadline.unwrap();
        assert!(at >= before + Duration::from_secs(10));
        assert!(at <= SystemTime::now() + Duration::from_secs(10));
        let view = r.view(1);
        assert_eq!(view["next_hand"]["can_pause"], false);
        assert_eq!(
            view["next_hand"]["deadline_ms"],
            json!(at
                .duration_since(SystemTime::UNIX_EPOCH)
                .unwrap()
                .as_millis())
        );
        assert!(play(&mut r, 0, "pause_next").is_err());
        let rebuy = serde_json::from_value(json!({
            "action":"rebuy","seq":r.seq,"buy_in":250
        }))
        .unwrap();
        r.command(0, rebuy).unwrap();
        assert_eq!(r.next_deadline, Some(at));
        r.join("Cara", 200).unwrap();
        assert_eq!(r.next_deadline, Some(at));
        play(&mut r, 2, "leave").unwrap();
        assert!(r.hand.is_none());
        assert_eq!(r.next_deadline, Some(at));
        assert!(r.advance_next_hand().is_err());
        play(&mut r, 0, "start").unwrap();
        assert_eq!(r.number, 2);
        assert!(r.next_deadline.is_none());
        assert!(r.advance_next_hand().is_err());
    }

    #[test]
    fn clock_deals_once_without_host_and_does_not_count_a_disconnected_cash_seat() {
        let mut r = table();
        r.add_bot("steady", 200).unwrap();
        play(&mut r, 0, "start").unwrap();
        play(&mut r, 0, "fold").unwrap();
        play(&mut r, 1, "fold").unwrap();
        assert!(!r.running());
        let old = SystemTime::now() - Duration::from_secs(10);
        r.players[0].observed = Some(old);
        r.next_deadline = Some(SystemTime::now());
        let (seq, seen, owner_seen) = (r.seq, r.last_seen, r.owner_seen);
        let (service, table) = service_with(r);
        {
            let busy = table.data.lock().unwrap();
            service.maintain_tables(false);
            assert_eq!(busy.number, 1);
        }
        service.maintain_tables(false);
        service.maintain_tables(false);
        let mut r = table.data.lock().unwrap();
        assert_eq!(r.number, 2);
        assert_eq!(r.seq, seq + 1);
        assert_eq!(r.dealt, [1, 2]);
        assert_eq!(r.players[0].stack, 200);
        assert_eq!((r.last_seen, r.owner_seen), (seen, owner_seen));
        assert!(r.running() && r.next_deadline.is_none());
        let stale = serde_json::from_value(json!({"seq":seq,"action":"start"})).unwrap();
        assert!(r.command(0, stale).is_err());
    }

    #[test]
    fn solo_pause_is_durable_but_a_saved_room_cannot_deal_itself() {
        let mut r = table();
        r.remove(1);
        r.add_bot("steady", 200).unwrap();
        play(&mut r, 0, "start").unwrap();
        play(&mut r, 0, "fold").unwrap();
        assert!(r.next_deadline.is_some());
        let mut old = serde_json::to_value(&r).unwrap();
        old.as_object_mut().unwrap().remove("next_paused");
        assert!(old.get("next_deadline").is_none());
        assert!(old["players"][0].get("observed").is_none());
        let (svc, table) = service_with(serde_json::from_value(old).unwrap());
        svc.maintain_tables(false);
        let mut stored = table.data.lock().unwrap();
        assert_eq!(stored.number, 1);
        assert!(stored.next_deadline.is_none());
        table.poll(&svc, &mut stored, 0).unwrap();
        assert!(stored.next_deadline.is_some());
        play(&mut stored, 0, "pause_next").unwrap();
        assert!(stored.next_paused && stored.next_deadline.is_none());
        let mut restored: Room =
            serde_json::from_slice(&serde_json::to_vec(&*stored).unwrap()).unwrap();
        table.poll(&svc, &mut restored, 0).unwrap();
        assert!(restored.next_paused && restored.next_deadline.is_none());
        assert!(restored.advance_next_hand().is_err());
        let now = SystemTime::now();
        play(&mut restored, 0, "resume_next").unwrap();
        assert!(restored.next_deadline.unwrap() >= now + Duration::from_secs(10));
        assert!(play(&mut restored, 0, "resume_next").is_err());
        restored.next_deadline = Some(SystemTime::now());
        restored.advance_next_hand().unwrap();
        assert_eq!(restored.number, 2);
    }

    #[test]
    fn closing_the_last_socket_disarms_a_recently_observed_seat() {
        use std::sync::Arc;

        let mut r = table();
        let first = Arc::new(());
        let second = Arc::new(());
        r.attach_stream(1, &first);
        r.attach_stream(1, &second);
        play(&mut r, 0, "start").unwrap();
        play(&mut r, 0, "fold").unwrap();
        let mut committed = r.clone();
        drop(first);
        assert!(committed.players[1].watching(SystemTime::now()));
        drop(second);
        assert!(!committed.players[1].watching(SystemTime::now()));
        committed.next_deadline = Some(SystemTime::now());
        committed.advance_next_hand().unwrap();
        assert_eq!(committed.number, 1);
        assert!(committed.next_deadline.is_none());
        // A client can reconnect immediately or fall back to HTTP polling.
        for socket in [None, Some(Arc::new(()))] {
            let mut resumed = committed.clone();
            if let Some(stream) = &socket {
                resumed.attach_stream(1, stream);
            }
            assert!(!resumed.heartbeat(1));
            resumed.seen(1);
            resumed.tick().unwrap();
            assert!(resumed.next_deadline.is_some());
        }
    }

    #[test]
    fn idle_or_busted_humans_do_not_start_a_bot_only_cash_game() {
        let mut r = table();
        r.remove(1);
        r.add_bot("steady", 200).unwrap();
        r.add_bot("tight", 200).unwrap();
        play(&mut r, 0, "start").unwrap();
        play(&mut r, 0, "fold").unwrap();
        play(&mut r, 1, "fold").unwrap();
        assert!(r.next_deadline.is_some());
        r.players[0].observed = Some(SystemTime::now() - Duration::from_secs(10));
        r.next_deadline = Some(SystemTime::now());
        r.advance_next_hand().unwrap();
        assert_eq!(r.number, 1);
        assert!(r.next_deadline.is_none());
        r.players[0].stack = 0;
        r.seen(0);
        r.tick().unwrap();
        assert!(r.next_deadline.is_none());
        let add = serde_json::from_value(json!({
            "action":"rebuy","seq":r.seq,"buy_in":200
        }))
        .unwrap();
        r.command(0, add).unwrap();
        assert!(r.next_deadline.is_some());
        r.players[1].stack = 0;
        r.players[2].stack = 0;
        r.next_deadline = Some(SystemTime::now());
        r.advance_next_hand().unwrap();
        assert!(r.next_deadline.is_none());
        assert_eq!(r.number, 1);
    }

    #[test]
    fn tournament_clock_keeps_live_contenders_and_stops_at_a_winner() {
        let mut r = Room::new("T".into(), tournament()).unwrap().0;
        r.join("Bob", 200).unwrap();
        play(&mut r, 0, "start").unwrap();
        play(&mut r, 0, "fold").unwrap();
        r.players[0].observed = None;
        r.next_deadline = Some(SystemTime::now());
        r.advance_next_hand().unwrap();
        assert_eq!(r.number, 2);
        assert_eq!(r.dealt, [0, 1]);
        play(&mut r, 1, "fold").unwrap();
        r.players[0].eliminated = true;
        r.players[0].stack = 0;
        r.plan_next_hand();
        assert!(r.winner().is_some());
        assert!(r.next_deadline.is_none());
        assert!(r.view(1).get("next_hand").is_none());
        assert!(r.advance_next_hand().is_err());
    }

    #[test]
    fn automatic_timeout_retries_busy_tables_without_faking_presence_or_dealing_again() {
        let mut r = table();
        play(&mut r, 0, "start").unwrap();
        r.turn_started -= HUMAN_TIMEOUT;
        r.owner_seen -= HUMAN_TIMEOUT;
        r.last_seen -= HUMAN_TIMEOUT;
        let before = (r.owner, r.owner_seen, r.last_seen);
        let seq = r.seq;
        let stored = serde_json::to_vec(&r).unwrap();
        let (service, t) = service_with(serde_json::from_slice(&stored).unwrap());
        {
            let guard = t.data.lock().unwrap();
            service.maintain_tables(false);
            assert_eq!(guard.version(), (seq, true));
        }
        service.maintain_tables(false);
        service.maintain_tables(true);
        let mut after = t.data.lock().unwrap();
        assert_eq!(after.version(), (seq + 1, false));
        assert_eq!((after.owner, after.owner_seen, after.last_seen), before);
        assert_eq!(after.players[0].stack, 199);
        assert_eq!(after.number, 1);
        assert!(!after.running());
        assert!(play(&mut after, 1, "advance").is_err());
    }

    #[test]
    fn automatic_timeout_never_replaces_a_bot_review_solo_turn_or_expired_room() {
        let mut solo = table();
        solo.remove(1);
        solo.add_bot("steady", 200).unwrap();
        play(&mut solo, 0, "start").unwrap();
        let mut review = solo.clone();
        let cmd = serde_json::from_value(json!({
            "seq":review.seq,"action":"call","review":true
        }))
        .unwrap();
        review.command(0, cmd).unwrap();
        let mut ai = table();
        ai.add_bot("steady", 200).unwrap();
        play(&mut ai, 0, "start").unwrap();
        play(&mut ai, 0, "call").unwrap();
        play(&mut ai, 1, "call").unwrap();
        assert_eq!(ai.hand.as_ref().unwrap().actor(), Some(2));
        let mut closed = table();
        play(&mut closed, 0, "start").unwrap();
        closed.last_seen -= ROOM_TTL;
        for (mut r, queued) in [(solo, false), (review, false), (ai, true), (closed, false)] {
            r.turn_started -= HUMAN_TIMEOUT;
            let before = r.view(0);
            let (service, t) = service_with(r);
            // Only the bot is scheduled, for its own policy. None of
            // these rooms should take the human timeout action.
            assert_eq!(service.maintain_tables(false).len(), usize::from(queued));
            let after = t.data.lock().unwrap();
            assert_eq!(after.view(0), before);
        }
    }

    #[test]
    fn multiplayer_clock_runs_one_redacted_bot_turn_for_every_policy() {
        for kind in KINDS {
            let mut r = table();
            r.add_bot(kind, 200).unwrap();
            play(&mut r, 0, "start").unwrap();
            play(&mut r, 0, "call").unwrap();
            play(&mut r, 1, "call").unwrap();
            let deadline = r.turn_started + BOT_PAUSE;
            assert_eq!(r.bot_actor_at(deadline - Duration::from_micros(1)), None);
            assert_eq!(r.bot_actor_at(deadline), Some(2));
            r.turn_started -= BOT_PAUSE;
            let turn = r.bot_turn().unwrap();
            assert_eq!(turn.kind, kind);
            assert_eq!(turn.view["actor"], 2);
            assert_eq!(turn.view["seats"][0]["cards"], json!([]));
            assert_eq!(turn.view["seats"][1]["cards"], json!([]));
            assert_eq!(turn.view["seats"][2]["cards"].as_array().unwrap().len(), 2);
            assert_eq!(turn.simulation.is_some(), kind == "search");
            if let Some(sim) = turn.simulation {
                let safe = sim.view(2);
                assert_eq!(safe["seats"], turn.view["seats"]);
                assert_eq!(safe["log"], json!([]));
                assert_eq!(safe["events"], json!([]));
                assert!(sim.replay(2).is_empty());
            }
            let seq = r.seq;
            r.tick().unwrap();
            assert_eq!(r.seq, seq);
            let before = (r.owner, r.owner_seen, r.last_seen);
            let (service, t) = service_with(r);
            let pending = service.maintain_tables(false);
            assert_eq!(pending.len(), 1);
            pending[0].play_bot(&service);
            // A duplicate wakeup cannot play the next seat.
            pending[0].play_bot(&service);
            let after = t.data.lock().unwrap();
            assert_eq!(after.seq, seq + 1);
            assert_eq!((after.owner, after.owner_seen, after.last_seen), before);
            assert_eq!(after.number, 1);
            let view = after.view(1);
            assert_eq!(view["hand"]["seats"][2]["cards"], json!([]));
            assert!(view.get("advice").is_none());
            assert!(view["hand"]["actor"].as_u64().unwrap() < 2);
        }
    }

    #[test]
    fn an_offline_fold_gives_the_bot_a_fresh_clock_and_stale_work_is_rejected() {
        let mut r = table();
        r.remove(1);
        r.add_bot("steady", 200).unwrap();
        r.join("Bob", 200).unwrap();
        play(&mut r, 0, "start").unwrap();
        r.turn_started -= HUMAN_TIMEOUT;
        let seq = r.seq;
        let (service, t) = service_with(r);
        assert!(service.maintain_tables(false).is_empty());
        {
            let mut r = t.data.lock().unwrap();
            assert_eq!(r.seq, seq + 1);
            assert_eq!(r.hand.as_ref().unwrap().actor(), Some(1));
            assert_eq!(r.bot_actor_at(r.turn_started), None);
            r.turn_started -= BOT_PAUSE;
            let old = r.bot_turn().unwrap().choose();
            r.owner_seen -= HUMAN_TIMEOUT;
            r.seen(2);
            let current = r.view(2);
            assert!(r.apply_bot(old).is_err());
            assert_eq!(r.view(2), current);
            assert!(service.maintain_tables(false).is_empty());
        }
        let pending = service.maintain_tables(false);
        assert_eq!(pending.len(), 1);
        pending[0].play_bot(&service);
        let after = t.data.lock().unwrap();
        assert_eq!(after.seq, seq + 3);
        assert_eq!(after.owner, 2);
        assert_eq!(after.number, 1);
        assert_ne!(after.hand.as_ref().unwrap().actor(), Some(1));
    }

    #[test]
    fn automatic_timeout_and_manual_advance_cannot_both_act_on_the_same_seat() {
        let mut r = table();
        play(&mut r, 0, "start").unwrap();
        play(&mut r, 0, "call").unwrap();
        r.turn_started -= HUMAN_TIMEOUT;
        let seq = r.seq;
        // Checking the BB option gives that same seat the first flop action.
        for automatic_first in [false, true] {
            let (service, t) = service_with(r.clone());
            if automatic_first {
                service.maintain_tables(false);
            }
            let cmd = serde_json::from_value(json!({"seq":seq,"action":"advance"})).unwrap();
            {
                let mut current = t.data.lock().unwrap();
                let result = t.update(&service, &mut current, |r| {
                    r.command(0, cmd).map_err(crate::invalid)
                });
                assert_eq!(result.is_err(), automatic_first);
            }
            service.maintain_tables(false);
            let after = t.data.lock().unwrap();
            assert_eq!(after.version(), (seq + 1, false));
            assert_eq!(after.view(1)["hand"]["street"], "flop");
            assert_eq!(after.view(1)["hand"]["actor"], 1);
            assert_eq!(after.view(1)["hand"]["legal"]["check"], true);
        }
    }

    #[test]
    fn guest_recovers_disconnected_table() {
        let mut r = table();
        play(&mut r, 0, "start").unwrap();
        assert!(play(&mut r, 1, "advance").is_err());
        r.seen(1);
        assert_eq!(r.owner, 0);
        r.owner_seen -= HUMAN_TIMEOUT;
        r.turn_started -= HUMAN_TIMEOUT;
        r.seen(1);
        assert_eq!(r.owner, 1);
        play(&mut r, 1, "advance").unwrap();
        assert!(!r.running());
        assert!(play(&mut r, 0, "start").is_err());
        play(&mut r, 1, "start").unwrap();
    }

    #[test]
    fn button_leaves_three_handed() {
        let mut r = table();
        r.join("Chen", 200).unwrap();
        play(&mut r, 0, "start").unwrap();
        play(&mut r, 0, "fold").unwrap();
        play(&mut r, 1, "fold").unwrap();
        play(&mut r, 0, "leave").unwrap();
        play(&mut r, 0, "start").unwrap();
        assert_eq!(r.view(1)["hand"]["button"], 1);
        assert_eq!(r.view(1)["hand"]["seats"][1]["name"], "Chen");
    }
}
