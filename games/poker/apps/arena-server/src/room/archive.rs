//! Pending hand results share the encrypted room transaction. A settlement
//! survives seat changes and closure until the gateway confirms delivery.
use super::*;

pub(super) fn new_id() -> String {
    format!("{:032x}", OsRng.gen::<u128>())
}

#[derive(Clone, Serialize, Deserialize)]
struct Participant {
    uid: String,
    name: String,
    kind: String,
    seat: usize,
}

// Only the snapshot writer serializes this structure. HTTP always renders a
// separate redacted view for each participant, never a copy of this hand.
#[derive(Clone, Serialize, Deserialize)]
pub(crate) struct Settlement {
    pub id: String,
    pub ended: u64,
    pub number: u64,
    seats: Vec<Participant>,
    #[serde(
        serialize_with = "Hand::serialize",
        deserialize_with = "Hand::deserialize"
    )]
    hand: Hand,
}

impl Settlement {
    fn replay(&self, viewer: usize) -> Value {
        let mut hand = self.hand.view(viewer);
        let mut frames = self.hand.replay(viewer);
        for snapshot in frames.iter_mut().chain(std::iter::once(&mut hand)) {
            for (i, p) in self.seats.iter().enumerate() {
                let seat = &mut snapshot["seats"][i];
                seat["name"] = json!(p.name);
                seat["kind"] = json!(p.kind);
                seat["roster_index"] = json!(p.seat);
            }
        }
        json!({"me":self.seats[viewer].seat,"hand_no":self.number,
            "sb":hand["sb"],"bb":hand["bb"],"ante":hand["ante"],
            "hand":hand,"replay":frames})
    }

    fn result(&self, room: &Room) -> Value {
        let final_state = self.hand.view(usize::MAX);
        let mut players = Vec::new();
        let mut replays = serde_json::Map::new();
        for (i, p) in self.seats.iter().enumerate() {
            // Both amounts already exclude returned, uncalled chips. Payouts
            // include side pots, odd chips and any applicable rake.
            let delta = final_state["payouts"][i].as_i64().unwrap()
                - final_state["seats"][i]["paid"].as_i64().unwrap();
            players.push(json!({"uid":p.uid,"name":p.name,"bot":p.uid.is_empty(),
                "seat":p.seat,"win":delta>0,"delta":delta,"bb":final_state["bb"]}));
            if !p.uid.is_empty() {
                replays.insert(p.uid.clone(), self.replay(i));
            }
        }
        json!({"id":self.id,"room":room.code,"room_id":room.instance,"ended":self.ended,
              "hand_no":self.number,"mode":room.rules.mode,"players":players,"replays":replays})
    }
}

impl Room {
    pub fn instance(&self) -> &str {
        &self.instance
    }

    pub fn listing(&self) -> Value {
        let players = self
            .players
            .iter()
            .enumerate()
            .map(|(i, p)| {
                json!({"seat":i,"uid":p.account.as_deref().unwrap_or(""),"name":p.name,
                "online":p.online(),"bot":p.kind!="human","host":i==self.owner,
                "stack":p.stack,"eliminated":p.eliminated,"kind":p.kind})
            })
            .collect::<Vec<_>>();
        let phase = if self.number == 0 {
            "waiting"
        } else if self.running() {
            "playing"
        } else if self.winner().is_some() {
            "finished"
        } else {
            "between"
        };
        let (_, stakes, _) = self.rules.level(self.number);
        json!({"code":self.code,"id":self.instance,"phase":phase,"capacity":self.rules.capacity,
            "mode":self.rules.mode,"solo":!self.multiplayer()&&players.len()>1,
            "can_join":!self.running()&&!self.tournament_started()&&players.len()<self.rules.capacity,
            "buy_in":self.rules.buy_in,"min_buy_in":self.rules.min_buy_in,"max_buy_in":self.rules.max_buy_in,
            "sb":stakes.sb,"bb":stakes.bb,"ante":stakes.ante,"hand_no":self.number,"players":players})
    }

    pub fn close(&mut self) {
        self.hand = None;
        self.players.clear();
        self.dealt.clear();
        self.seq += 1;
    }

    pub(super) fn archive_settlement(&mut self) {
        if self
            .pending
            .last()
            .is_some_and(|item| item.number == self.number)
        {
            return;
        }
        let seats = self
            .dealt
            .iter()
            .map(|&seat| {
                let p = &self.players[seat];
                Participant {
                    uid: p.account.clone().unwrap_or_default(),
                    name: p.name.clone(),
                    kind: p.kind.clone(),
                    seat,
                }
            })
            .collect();
        self.pending.push(Settlement {
            id: format!("{}-{}", self.instance, self.number),
            ended: self
                .turn_started
                .duration_since(SystemTime::UNIX_EPOCH)
                .unwrap_or_default()
                .as_secs(),
            number: self.number,
            seats,
            hand: self.hand.as_ref().unwrap().clone(),
        });
    }
    pub(super) fn backlog_full(&self) -> bool {
        // Apply backpressure before the next deal, never during a live hand.
        !self.pending.is_empty()
            && (self.pending.len() >= 32
                || !serde_json::to_vec(&self.pending).is_ok_and(|bytes| bytes.len() < 1024 * 1024))
    }
    pub fn unacked(&self) -> bool {
        !self.pending.is_empty()
    }
    pub fn results(&self) -> impl Iterator<Item = (u64, u64, String)> + '_ {
        self.pending
            .iter()
            .map(|item| (item.ended, item.number, item.id.clone()))
    }
    pub fn result(&self, id: &str) -> Option<Value> {
        self.pending
            .iter()
            .find(|item| item.id == id)
            .map(|item| item.result(self))
    }
    pub fn acknowledge(&mut self, ids: &std::collections::HashSet<String>) -> usize {
        let old = self.pending.len();
        self.pending.retain(|item| !ids.contains(&item.id));
        if self.pending.len() != old {
            self.resume_clock_if_ready();
        }
        old - self.pending.len()
    }
}
