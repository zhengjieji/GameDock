//! Seat-scoped snapshots. Commands keep HTTP seq validation. Never put a seat token in a URL.
use super::*;
use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use std::time::{Duration, Instant};
use tokio::time::timeout;

pub async fn upgrade(
    ws: WebSocketUpgrade,
    State(rooms): State<Directory>,
    headers: HeaderMap,
) -> Response {
    let session = auth::session(&headers).to_owned();
    static SLOTS: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(256);
    let Ok(permit) = SLOTS.try_acquire() else {
        return StatusCode::TOO_MANY_REQUESTS.into_response();
    };
    ws.max_frame_size(1024)
        .max_message_size(1024)
        .on_upgrade(move |socket| async move {
            let _slot = permit;
            serve(socket, rooms, session).await;
        })
}
async fn serve(mut ws: WebSocket, rooms: Directory, header_session: String) {
    let Ok(Some(Ok(Message::Text(text)))) = timeout(Duration::from_secs(5), ws.recv()).await else {
        return;
    };
    let Ok(auth) = serde_json::from_str::<Value>(&text) else {
        return;
    };
    let (Some(token), Some(code)) = (auth["token"].as_str(), auth["room"].as_str()) else {
        return;
    };
    if rooms.auth.platform() && (header_session.is_empty() || auth.get("session").is_some()) {
        return;
    }
    let session = auth["session"].as_str().unwrap_or(&header_session);
    if !header_session.is_empty() && session != header_session {
        return;
    }
    if !rooms
        .auth
        .identify(session)
        .is_some_and(|u| u.table() && u.room.as_deref().is_none_or(|scope| scope == code))
    {
        return;
    }
    let Ok(table) = find(&rooms, code) else {
        return;
    };
    let mut version = None;
    let connection = Arc::new(());
    let mut last_pong = Instant::now();
    let mut received = true;
    let mut heartbeat = tokio::time::interval(Duration::from_secs(5));
    heartbeat.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    loop {
        let changed = table.updates.notified();
        let message = {
            let Ok(mut room) = table.data.lock() else {
                return;
            };
            // A logout or expired account must also close already-open streams.
            let Some(user) = rooms.auth.identify(session).filter(|u| u.table()) else {
                return;
            };
            let Some(me) = room.identify(token, user.username.as_deref()) else {
                return;
            };
            if version.is_none() {
                room.attach_stream(me, &connection);
            }
            if last_pong.elapsed() > Duration::from_secs(28) {
                return;
            }
            // A server-side loop alone cannot establish that a viewer is
            // still present. Renew the seat on login or a real client frame.
            if received {
                if table.poll(&rooms, &mut room, me).is_err() {
                    return;
                }
                received = false;
            } else if last_pong.elapsed() < Duration::from_secs(5)
                && room.solo_bot_due()
                && table
                    .update(&rooms, &mut room, |r| r.tick().map_err(invalid))
                    .is_err()
            {
                return;
            }
            let current = room.private_version(me);
            if version == Some(current) {
                None
            } else {
                version = Some(current);
                Some(room.view(me))
            }
        };
        if let Some(v) = message {
            if !matches!(
                timeout(
                    Duration::from_secs(4),
                    ws.send(Message::Text(v.to_string().into()))
                )
                .await,
                Ok(Ok(()))
            ) {
                return;
            }
        }
        tokio::select! {
            _=changed=>{},
            _=tokio::time::sleep(Duration::from_millis(220))=>{},
            _=heartbeat.tick()=>{
                if !matches!(timeout(Duration::from_secs(3),ws.send(Message::Ping(vec![1].into()))).await,Ok(Ok(()))) {return}
            },
            msg=ws.recv()=> match msg {
                Some(Ok(Message::Pong(_)))=>{last_pong=Instant::now();received=true;},
                Some(Ok(Message::Ping(_)))=>{},
                _=>return,
            }
        }
    }
}
