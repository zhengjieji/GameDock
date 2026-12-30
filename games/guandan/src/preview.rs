//! A seat picker can see the public lobby but never a player snapshot.
//! Interest is advisory. Only POST join assigns a seat under the room lock.
use super::{Command, Duration, Instant, Message, Peer, Player, Room, Server, WebSocket};
use serde_json::{json, Value};

const LIMIT: usize = 16;

#[derive(Default)]
pub(super) struct Preview {
    viewers: Vec<Viewer>,
    next: u64,
    pub revision: u64,
}

struct Viewer {
    key: u64,
    account: Option<String>,
    owner: usize,
    choice: Option<usize>,
}

impl Preview {
    pub fn active(&self) -> bool {
        !self.viewers.is_empty()
    }

    pub fn counts(&self) -> [usize; 4] {
        let mut counts = [0; 4];
        for seat in self.viewers.iter().filter_map(|v| v.choice) {
            counts[seat] += 1;
        }
        counts
    }

    // Never let a choice follow a different host or reappear after a
    // confirmed occupant leaves. The enclosing room update wakes all readers.
    pub fn reconcile(&mut self, owner: usize, players: &[Option<Player>; 4]) {
        for v in &mut self.viewers {
            if v.owner != owner
                || v.choice.is_some_and(|i| players[i].is_some())
                || v.account
                    .as_ref()
                    .is_some_and(|id| players.iter().flatten().any(|p| p.id.as_ref() == Some(id)))
            {
                if v.choice.take().is_some() {
                    self.revision += 1;
                }
                v.owner = owner;
            }
        }
    }

    fn open(&mut self, owner: usize, peer: &Peer) -> Option<u64> {
        if self.viewers.len() >= LIMIT {
            return None;
        }
        self.next += 1;
        self.viewers.push(Viewer {
            key: self.next,
            account: peer.id.clone(),
            owner,
            choice: None,
        });
        Some(self.next)
    }
}

impl Room {
    // Only a lobby search binds the join to a specific listed instance.
    // Direct invitations and typed codes continue to work for private tables.
    pub(super) fn check_listing(
        &self,
        peer: &Peer,
        listing: Option<&str>,
    ) -> Result<(), &'static str> {
        if listing.is_some_and(|id| !peer.member() || !self.listed || self.instance != id) {
            return Err("房间已关闭或不再公开，请返回大厅重新选择");
        }
        Ok(())
    }

    fn check_preview(&self, peer: &Peer) -> Result<(), &'static str> {
        if self.solo
            || self.closed_by_admin
            || self.players.iter().all(Option::is_none)
            || self.idle_expired(Instant::now())
            || !peer.permits(&self.code)
        {
            return Err("房间不存在或已结束");
        }
        if peer.id.as_ref().is_some_and(|id| self.banned.contains(id)) {
            return Err("你已被房主移出房间");
        }
        if self.game.is_some() {
            return Err("牌局已经开始");
        }
        Ok(())
    }

    fn notify_selection(&mut self) {
        self.preview.revision += 1;
        // No player revision, activity timestamp or idle timer changes.
        self.changed.send_replace(self.seq);
    }

    fn pick(&mut self, key: u64, peer: &Peer, command: &Command) {
        let choice = command
            .offset
            .filter(|d| (1..=3).contains(d))
            .filter(|_| command.preview_owner.is_none_or(|o| o == self.owner))
            .map(|d| (self.owner + d) % 4)
            .filter(|&i| self.players[i].is_none())
            .filter(|_| peer.id.as_deref().and_then(|id| self.by_id(id)).is_none());
        let mut changed = false;
        for v in &mut self.preview.viewers {
            if v.key == key {
                changed |= v.choice != choice;
                v.choice = choice;
                v.owner = self.owner;
            } else if choice.is_some() && peer.id.is_some() && v.account == peer.id {
                changed |= v.choice.take().is_some();
            }
        }
        if changed {
            self.notify_selection();
        }
    }

    fn preview_view(&self, key: u64) -> Value {
        let names = self
            .players
            .each_ref()
            .map(|p| p.as_ref().map(|p| p.name.as_str()));
        let choice = self
            .preview
            .viewers
            .iter()
            .find(|v| v.key == key)
            .and_then(|v| v.choice);
        json!({"phase":"lobby","code":self.code,"owner":self.owner,"names":names,
            "choice":choice,"selecting":self.preview.counts(),"selection_seq":self.preview.revision})
    }

    fn close_preview(&mut self, key: u64) {
        if let Some(i) = self.preview.viewers.iter().position(|v| v.key == key) {
            if self.preview.viewers.swap_remove(i).choice.is_some() {
                self.notify_selection();
            }
        }
    }
}

async fn send(sock: &mut WebSocket, data: Message) -> bool {
    matches!(
        tokio::time::timeout(Duration::from_secs(4), sock.send(data)).await,
        Ok(Ok(()))
    )
}

async fn fail(sock: &mut WebSocket, why: &str) {
    send(sock, Message::Text(json!({"error":why}).to_string().into())).await;
}

pub(super) async fn watch_lobby(
    mut sock: WebSocket,
    server: &Server,
    peer: Peer,
    mut auth: Command,
) {
    let code = auth.code.to_ascii_uppercase();
    let listing = auth.listing.take();
    if !peer.permits(&code) {
        fail(&mut sock, "游客只能加入邀请链接中的房间").await;
        return;
    }
    let room = server.rooms.lock().await.get(&code).cloned();
    let Some(room) = room else {
        fail(&mut sock, "房间不存在或已结束").await;
        return;
    };
    let registration = {
        let mut r = room.lock().await;
        let owner = r.owner;
        r.check_preview(&peer)
            .and_then(|()| r.check_listing(&peer, listing.as_deref()))
            .and_then(|()| {
                r.preview
                    .open(owner, &peer)
                    .ok_or("正在选座的人较多，请稍后再试")
            })
            .map(|key| (key, r.changed.subscribe()))
    };
    let (key, mut changes) = match registration {
        Ok(pair) => pair,
        Err(reason) => {
            fail(&mut sock, reason).await;
            return;
        }
    };
    let mut pending = Some(auth);
    let mut ping = tokio::time::interval(Duration::from_secs(5));
    let mut pong = Instant::now();
    let mut publish = true;
    let mut window = pong;
    let mut inputs = 0;
    loop {
        if publish {
            let data = {
                let mut r = room.lock().await;
                if r.store.as_ref().is_some_and(|s| s.failed()) {
                    break;
                }
                r.check_preview(&peer)
                    .and_then(|()| r.check_listing(&peer, listing.as_deref()))
                    .map(|()| {
                        if let Some(cmd) = pending.take() {
                            r.pick(key, &peer, &cmd);
                        }
                        changes.borrow_and_update();
                        r.preview_view(key)
                    })
            };
            let data = match data {
                Ok(data) => data,
                Err(reason) => {
                    fail(&mut sock, reason).await;
                    break;
                }
            };
            if !send(&mut sock, Message::Text(data.to_string().into())).await {
                break;
            }
            publish = false;
        }
        tokio::select! {
            change=changes.changed()=>{ if change.is_err(){break;} publish=true; },
            _=ping.tick()=>{
                if pong.elapsed()>=Duration::from_secs(15) || !send(&mut sock,Message::Ping(vec![].into())).await { break; }
                publish=true;
            }
            packet=sock.recv()=>{
                match packet {
                    Some(Ok(Message::Pong(_)|Message::Ping(_)))=>pong=Instant::now(),
                    Some(Ok(Message::Text(data)))=>{
                        if window.elapsed()>=Duration::from_secs(1) {window=Instant::now();inputs=0;}
                        inputs+=1;
                        if inputs>24 {break;}
                        if data=="ping" {
                            if !send(&mut sock,Message::Text("pong".into())).await {break;}
                            continue;
                        }
                        let Ok(cmd)=serde_json::from_str::<Command>(&data) else {break;};
                        pending=Some(cmd);
                        publish=true;
                    },
                    _=>break,
                }
            }
        }
    }
    room.lock().await.close_preview(key);
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::http::HeaderMap;
    use std::sync::Arc;
    use tokio::sync::Semaphore;

    #[test]
    fn observing_a_lobby_cannot_take_a_seat_or_extend_its_lifetime() {
        let server = Server {
            store: None,
            rooms: Default::default(),
            clients: Default::default(),
            workers: Arc::new(Semaphore::new(1)),
            platform: Some("local".into()),
            outbox: None,
            music: Default::default(),
        };
        let make_peer = |scope: &str| {
            let mut headers = HeaderMap::new();
            headers.insert("x-platform-key", "local".parse().unwrap());
            headers.insert("x-platform-user", "g12".parse().unwrap());
            headers.insert("x-platform-room", scope.parse().unwrap());
            server.peer(&headers).unwrap()
        };
        let mut r = Room::new(
            "ABCDEF".into(),
            &Command {
                level: 2,
                ..Default::default()
            },
            30,
        );
        r.players[0] = Some(Player::new("Host".into(), Some("owner".into())));
        let p = make_peer("ABCDEF");
        assert!(r.check_preview(&make_peer("ZZZZZZ")).is_err());
        r.check_preview(&p).unwrap();
        let rev = r.seq;
        let touched = r.touched;
        let viewer = r.preview.open(0, &p).unwrap();
        r.pick(
            viewer,
            &p,
            &Command {
                offset: Some(2),
                ..Default::default()
            },
        );
        assert_eq!(
            r.preview_view(viewer),
            json!({"phase":"lobby","code":"ABCDEF","owner":0,
          "names":["Host",null,null,null],"selecting":[0,0,1,0],"choice":2,"selection_seq":1})
        );
        assert_eq!(r.seq, rev);
        assert_eq!(r.touched, touched);
        assert!(r.players[2].is_none());
        for _ in 1..LIMIT {
            assert!(r.preview.open(0, &p).is_some());
        }
        assert!(r.preview.open(0, &p).is_none());
        r.close_preview(viewer);
        assert_eq!(r.preview.counts(), [0; 4]);
        assert!(r.preview.open(0, &p).is_some());
        r.banned.insert("g12".into());
        assert!(r.check_preview(&p).is_err());
        r.banned.clear();
        r.start();
        assert!(r.check_preview(&p).is_err());
    }
}
