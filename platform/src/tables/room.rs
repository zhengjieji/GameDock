use super::{changed, number, token, User};
use crate::{Error, Result};
use dock_cards::{Game, Round, Rules};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
const ONLINE: u64 = 15_000;
const TRANSFER: u64 = 60_000;
const EXPIRE: u64 = 300_000;
const WAIT: u64 = 1_800_000;
const BOT_MS: u64 = 850;
const BETWEEN: u64 = 12_000;

#[derive(Clone, Serialize, Deserialize)]
struct Seat {
    player: String,
    uid: String,
    name: String,
    last: u64,
    bot: bool,
    host: bool,
    auto: bool,
    guest: bool,
    departed: bool,
}
impl Seat {
    fn player(user: &User, time: u64, host: bool) -> Self {
        Self {
            player: token(18),
            uid: user.uid.clone(),
            name: user.name.clone(),
            last: time,
            bot: false,
            host,
            auto: false,
            guest: !user.invite.is_empty(),
            departed: false,
        }
    }
    fn bot(n: usize) -> Self {
        Self {
            player: token(18),
            uid: String::new(),
            name: format!("Bot {n}"),
            last: 0,
            bot: true,
            host: false,
            auto: false,
            guest: false,
            departed: false,
        }
    }
    fn online(&self, time: u64) -> bool {
        self.bot || (self.last != 0 && time.saturating_sub(self.last) < ONLINE)
    }
}
#[derive(Clone, Serialize, Deserialize)]
pub(super) struct Room {
    pub code: String,
    pub id: String,
    pub game: Game,
    rules: Rules,
    capacity: usize,
    solo: bool,
    listed: bool,
    seconds: u64,
    players: Vec<Seat>,
    blocked: Vec<String>,
    original: Vec<Seat>,
    round: Option<Round>,
    number: u64,
    step: u64,
    totals: Vec<i32>,
    delta: Option<Vec<i32>>,
    updated: u64,
    ended: u64,
    due_at: u64,
    bot_at: u64,
    paused_at: Option<u64>,
    restored: u64,
    #[serde(skip)]
    report: Option<Value>,
}
impl Room {
    pub fn create(game: Game, code: String, user: &User, v: &Value, time: u64) -> Result<Self> {
        let capacity = number(&v["capacity"])?;
        let bots = v.get("bots").map(number).transpose()?.unwrap_or(0);
        let seconds = v["seconds"]
            .as_u64()
            .unwrap_or(if game == Game::Thirteen { 90 } else { 30 });
        if !game.seats(capacity)
            || (bots != 0 && bots != capacity - 1)
            || !matches!(seconds, 0 | 15 | 30 | 60 | 90 | 120)
        {
            return Err(Error::new(400, "请检查人数和计时设置"));
        }
        let rules = Rules {
            special: v["special"] != false,
            shooting: v["shooting"] != false,
        };
        let mut r = Self {
            code,
            id: token(24),
            game,
            rules,
            capacity,
            solo: bots != 0,
            listed: bots == 0 && v["listed"] != false,
            seconds,
            players: vec![Seat::player(user, time, true)],
            blocked: vec![],
            original: vec![],
            round: None,
            number: 0,
            step: 0,
            totals: vec![0],
            delta: None,
            updated: time,
            ended: 0,
            due_at: 0,
            bot_at: 0,
            paused_at: None,
            restored: 0,
            report: None,
        };
        if r.solo {
            r.begin(time)?;
        }
        Ok(r)
    }
    pub fn report(&self) -> Option<&Value> {
        self.report.as_ref()
    }
    pub fn paused(&self) -> bool {
        self.paused_at.is_some()
    }
    pub fn running_clock(&self) -> bool {
        self.due_at != 0 && !self.paused()
    }
    pub fn restore(&mut self, time: u64, saved: u64) {
        if self.round.is_some() && !self.paused() {
            self.paused_at = Some(saved.max(self.updated).min(time));
        }
        for p in &mut self.players {
            p.last = 0;
        }
        self.restored = time;
        self.updated = time;
    }
    pub fn seat(&self, id: &str) -> Option<usize> {
        self.players.iter().position(|p| !p.bot && p.uid == id)
    }
    fn joinable(&self) -> bool {
        !self.solo && self.round.is_none() && self.players.len() < self.capacity
    }
    pub fn join(&mut self, user: &User, v: &Value, time: u64) -> Result<usize> {
        if !self.joinable()
            || self.blocked.contains(&user.uid)
            || v.get("listing")
                .is_some_and(|id| *id != self.id || !self.listed || !user.invite.is_empty())
        {
            return Err(Error::new(409, "房间已满或暂时不能加入"));
        }
        if self.players.iter().any(|p| p.name == user.name) {
            return Err(Error::new(409, "房间内已有同名玩家，请先更改昵称"));
        }
        self.players.push(Seat::player(user, time, false));
        self.paused_at = None;
        self.totals.push(0);
        self.updated = time;
        Ok(self.players.len() - 1)
    }
    fn begin(&mut self, time: u64) -> Result<()> {
        while self.players.len() < self.capacity {
            let n = self.players.iter().filter(|p| p.bot).count() + 1;
            self.players.push(Seat::bot(n));
            self.totals.push(0);
        }
        self.original = self.players.clone();
        self.number += 1;
        self.step = 0;
        self.delta = None;
        self.ended = 0;
        self.round = Some(
            Round::deal(
                self.game,
                self.capacity,
                self.rules,
                &mut rand::thread_rng(),
            )
            .map_err(|_| Error::internal())?,
        );
        self.clock(time);
        Ok(())
    }
    fn clock(&mut self, time: u64) {
        self.bot_at = time + BOT_MS;
        self.due_at = if self.seconds == 0 {
            0
        } else {
            time + self.seconds * 1000
        };
        self.updated = time;
    }
    fn settle(&mut self, time: u64, delta: Vec<i32>) {
        self.ended = time;
        self.due_at = time + BETWEEN;
        let mut players = vec![];
        for (i, p) in self.original.iter().enumerate() {
            self.totals[i] += delta[i];
            players.push(
                json!({"seat":i,"name":p.name,"bot":p.bot,"uid":p.uid,"win":delta[i]>0,
                "delta":delta[i],"rank":1+delta.iter().filter(|&&d|d>delta[i]).count()}),
            );
        }
        self.delta = Some(delta);
        self.report = Some(
            json!({"id":format!("{}-{}",self.id,self.number),"room":self.code,"ended":time/1000,
            "players":players,"replay":self.replay()}),
        );
    }
    fn replay(&self) -> Value {
        json!({"game":self.game.id(),"number":self.number,"rules":self.rules,"score":self.delta,
            "names":self.original.iter().map(|p|&p.name).collect::<Vec<_>>(),
            "round":self.round.as_ref().and_then(Round::finished_view),"views":vec![json!({});self.capacity]})
    }
    fn play(&mut self, s: usize, v: &Value, time: u64) -> Result<()> {
        let r = self.round.as_mut().ok_or_else(changed)?;
        r.play(s, v, &mut rand::thread_rng())
            .map_err(|msg| Error::new(400, msg))?;
        self.step += 1;
        self.updated = time;
        if let Some(delta) = r.scores() {
            self.settle(time, delta);
        } else if self.game == Game::Landlord {
            self.clock(time);
        }
        Ok(())
    }
    pub fn hint(&self, s: usize) -> Result<Value> {
        let r = self
            .round
            .as_ref()
            .filter(|r| r.pending(s))
            .ok_or_else(changed)?;
        Ok(r.automatic(s))
    }
    pub fn checked_hint(&self, s: usize, query: &Value) -> Result<Value> {
        // Older clients request the current suggestion with only a room code.
        // Once pinned, never return a play from a later hand or turn.
        if query.get("id").is_some_and(|id| *id != self.id)
            || query.get("number").is_some_and(|n| *n != self.number)
            || self.game == Game::Landlord && query.get("step").is_some_and(|n| *n != self.step)
        {
            return Err(changed());
        }
        self.hint(s)
    }
    fn promote(&mut self, time: u64) {
        if self.players.iter().any(|p| p.host) {
            return;
        }
        let best = self
            .players
            .iter_mut()
            .filter(|p| !p.bot)
            .max_by_key(|p| (p.online(time), !p.guest));
        if let Some(p) = best {
            p.host = true;
            if p.guest {
                self.listed = false;
            }
        }
    }
    pub fn empty(&self) -> bool {
        self.players.iter().all(|p| p.bot)
    }
    fn remove(&mut self, s: usize, time: u64) {
        if self.round.is_some() && self.delta.is_none() {
            let p = &mut self.players[s];
            p.departed = true;
            p.bot = true;
            p.host = false;
            p.auto = false;
            p.uid.clear();
            p.name.push_str(" · 代打");
        } else {
            self.players.remove(s);
            self.totals.remove(s);
            self.waiting();
        }
        self.promote(time);
    }
    fn waiting(&mut self) {
        self.round = None;
        self.delta = None;
        self.original.clear();
        self.due_at = 0;
        for i in (0..self.players.len()).rev() {
            if self.players[i].bot {
                self.players.remove(i);
                self.totals.remove(i);
            }
        }
    }
    pub fn command(
        &mut self,
        s: usize,
        path: &str,
        v: &Value,
        time: u64,
        removed: &mut Option<String>,
    ) -> Result<()> {
        self.report = None;
        self.updated = time;
        let host = self.players[s].host;
        match path {
            "/api/leave" => self.remove(s, time),
            "/api/listed" if host && !self.players[s].guest && !self.solo => {
                self.listed = v["enabled"].as_bool().ok_or_else(changed)?;
            }
            "/api/kick" if host && self.round.is_none() => {
                let i = number(&v["seat"])?;
                if i == s || i >= self.players.len() || v["player"] != self.players[i].player {
                    return Err(changed());
                }
                let id = self.players[i].uid.clone();
                self.blocked.push(id.clone());
                *removed = Some(id);
                self.remove(i, time);
            }
            "/api/start" if host && self.round.is_none() => self.begin(time)?,
            "/api/autoplay" if self.round.is_some() => {
                if v["number"] != self.number {
                    return Err(changed());
                }
                let enable = v["enabled"].as_bool().ok_or_else(changed)?;
                if enable
                    && !self.players[s].auto
                    && self.game == Game::Landlord
                    && self.round.as_ref().is_some_and(|r| r.pending(s))
                {
                    self.bot_at = time + BOT_MS;
                }
                self.players[s].auto = enable;
            }
            "/api/play" if !self.players[s].auto => {
                if v["number"] != self.number
                    || (self.game == Game::Landlord && v["step"] != self.step)
                {
                    return Err(changed());
                }
                self.play(s, v, time)?;
            }
            _ => return Err(Error::forbidden()),
        }
        Ok(())
    }
    pub fn heartbeat(&mut self, s: usize, time: u64) {
        self.players[s].last = time;
        if let Some(start) = self.paused_at.take() {
            self.updated = time;
            let gap = time.saturating_sub(start);
            if self.due_at != 0 {
                self.due_at += gap;
            }
            self.bot_at = time + BOT_MS;
        }
    }
    pub fn due(&self, time: u64) -> bool {
        if self.round.is_none() && time >= self.updated + WAIT {
            return true;
        }
        let people = || self.players.iter().filter(|p| !p.bot);
        if !people().any(|p| p.online(time)) {
            return !self.paused() || people().any(|p| time >= p.last.max(self.restored) + EXPIRE);
        }
        if people()
            .any(|p| time >= p.last.max(self.restored) + if p.host { TRANSFER } else { EXPIRE })
        {
            return true;
        }
        self.round.as_ref().is_some_and(|r| {
            self.due_at != 0 && time >= self.due_at
                || time >= self.bot_at
                    && self.players.iter().enumerate().any(|(i, p)| {
                        r.pending(i)
                            && (p.bot || p.auto || time >= p.last.max(self.restored) + TRANSFER)
                    })
        })
    }
    pub fn advance(&mut self, time: u64) -> Result<bool> {
        self.report = None;
        let mut dirty = false;
        let last = |p: &Seat| p.last.max(self.restored);
        let latest = self
            .players
            .iter()
            .filter(|p| !p.bot)
            .map(last)
            .max()
            .unwrap_or(0);
        if time >= latest + EXPIRE || (self.round.is_none() && time >= self.updated + WAIT) {
            self.players.clear();
            return Ok(true);
        }
        for i in (0..self.players.len()).rev() {
            if self
                .players
                .get(i)
                .is_some_and(|p| !p.bot && time >= p.last.max(self.restored) + EXPIRE)
            {
                self.remove(i, time);
                dirty = true;
            }
        }
        if !self.players.iter().any(|p| !p.bot && p.online(time)) {
            if self.paused_at.is_none() {
                self.paused_at = Some(time);
                return Ok(true);
            }
            return Ok(dirty);
        }
        if let Some(i) = self
            .players
            .iter()
            .position(|p| p.host && time >= p.last.max(self.restored) + TRANSFER)
        {
            self.players[i].host = false;
            self.promote(time);
            dirty = true;
        }
        if self.round.is_none() {
            return Ok(dirty);
        }
        let expired = self.due_at != 0 && time >= self.due_at;
        if self.delta.is_some() {
            if !expired {
                return Ok(dirty);
            }
            if self.players.iter().any(|p| p.departed) {
                self.waiting();
                self.updated = time;
            } else {
                self.begin(time)?;
            }
            return Ok(true);
        }
        for i in 0..self.players.len() {
            let p = &self.players[i];
            if !self.round.as_ref().unwrap().pending(i) {
                continue;
            }
            if expired
                || time >= self.bot_at
                    && (p.bot || p.auto || time >= p.last.max(self.restored) + TRANSFER)
            {
                self.play(i, &self.hint(i)?, time)?;
                if self.game == Game::Landlord {
                    return Ok(true);
                }
                dirty = true;
            }
        }
        Ok(dirty)
    }
    fn roster(&self, time: u64, trusted: bool) -> Value {
        let active = self.round.is_some() && !self.paused();
        Value::Array(self.players.iter().enumerate().map(|(i,p)|{
            let mut v=json!({"name":p.name,"seat":i,"host":p.host,"bot":p.bot,"online":p.online(time),
                "autoplay":p.auto || active && !p.bot && time>=p.last.max(self.restored)+TRANSFER});
            if trusted{v["uid"]=json!(p.uid);}else{v["player"]=json!(p.player);}
            v
        }).collect())
    }
    pub fn directory(&self, time: u64) -> Value {
        let phase = if self.paused() {
            "paused"
        } else if self.round.is_none() {
            "waiting"
        } else if self.delta.is_some() {
            "between"
        } else {
            "playing"
        };
        json!({"id":self.id,"code":self.code,"phase":phase,"capacity":self.capacity,"solo":self.solo,
            "listed":self.listed,"can_join":self.joinable(),"blocked":self.blocked,"players":self.roster(time,true)})
    }
    pub fn resume(&self, id: &str) -> Value {
        let s = self.seat(id).unwrap();
        json!({"active":true,"code":self.code,"id":self.id,"seat":s,"host":self.players[s].host,"solo":self.solo,"can_join":self.joinable()})
    }
    pub fn view(&self, s: usize, time: u64) -> Value {
        let mut v = json!({"active":true,"id":self.id,"code":self.code,"me":s,"solo":self.solo,"capacity":self.capacity,
            "players":self.roster(time,false),"listed":self.listed,"number":self.number,"step":self.step,
            "totals":self.totals,"score":self.delta,"rules":self.rules,"seconds":self.seconds,
            "remaining":self.due_at.saturating_sub(time),"round":self.round.as_ref().map(|r|r.view(s))});
        if self.delta.is_some() {
            v["names"] = json!(self.original.iter().map(|p| &p.name).collect::<Vec<_>>());
        }
        v
    }
}
