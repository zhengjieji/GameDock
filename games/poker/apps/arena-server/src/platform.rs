//! Authenticated gateway-only room administration and result delivery.
use super::*;
use serde::Deserialize;
use std::collections::HashSet;

fn tables(service: &Service) -> Result<Vec<Shared>, Failure> {
    if let Some(store) = &service.store {
        store.ready()?;
    }
    Ok(service
        .tables
        .lock()
        .map_err(|_| unavailable())?
        .values()
        .cloned()
        .collect())
}

pub(super) async fn rooms(State(service): State<Directory>) -> Reply {
    let mut list = Vec::new();
    for table in tables(&service)? {
        let room = table.data.lock().map_err(|_| unavailable())?;
        if !room.expired() {
            list.push(room.listing());
        }
    }
    list.sort_by(|a, b| a["code"].as_str().cmp(&b["code"].as_str()));
    let solves = usize::from(jobs::WORKERS.available_permits() == 0);
    Ok(Json(json!({"rooms":list,"solves":solves})))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Close {
    code: String,
    id: String,
}

pub(super) async fn close(State(service): State<Directory>, Json(req): Json<Close>) -> Reply {
    let table = find(&service, &req.code)?;
    let mut room = table.data.lock().map_err(|_| unavailable())?;
    if room.instance() != req.id {
        return Err(invalid("房间已更换".into()));
    }
    table.update(&service, &mut room, |r| {
        r.close();
        Ok(())
    })?;
    Ok(Json(json!({"closed":true,"code":req.code,"id":req.id})))
}

pub(super) async fn results(State(service): State<Directory>) -> Reply {
    // Bound the amount of private replay data one poll can materialize.
    static READ: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(1);
    let guard = READ
        .try_acquire()
        .map_err(|_| err(StatusCode::TOO_MANY_REQUESTS, "正在读取战绩"))?;
    let snapshot = tables(&service)?;
    tokio::task::spawn_blocking(move || {
        let _guard = guard;
        let mut pending = Vec::new();
        for (i, table) in snapshot.iter().enumerate() {
            let room = table.data.lock().map_err(|_| unavailable())?;
            pending.extend(room.results().map(|(ended, n, id)| (ended, n, id, i)));
        }
        pending.sort_unstable();
        let mut results = Vec::new();
        let mut bytes = 0;
        for (_, _, id, i) in pending.into_iter().take(32) {
            let item = snapshot[i]
                .data
                .lock()
                .map_err(|_| unavailable())?
                .result(&id);
            if let Some(result) = item {
                bytes += serde_json::to_vec(&result)
                    .map_err(|_| unavailable())?
                    .len();
                if bytes > 2 * 1024 * 1024 && !results.is_empty() {
                    break;
                }
                results.push(result);
            }
        }
        let mut output = json!({});
        output["results"] = Value::Array(results);
        Ok(Json(output))
    })
    .await
    .map_err(|_| unavailable())?
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Ack {
    ids: Vec<String>,
}

pub(super) async fn ack(State(service): State<Directory>, Json(req): Json<Ack>) -> Reply {
    if req.ids.len() > 256
        || req.ids.iter().any(|id| {
            id.is_empty()
                || id.len() > 96
                || !id
                    .bytes()
                    .all(|ch| ch.is_ascii_alphanumeric() || ch == b'-' || ch == b'_')
        })
    {
        return Err(err(StatusCode::BAD_REQUEST, "无效战绩编号"));
    }
    let ids: HashSet<_> = req.ids.into_iter().collect();
    let mut count = 0;
    for table in tables(&service)? {
        let mut current = table.data.lock().map_err(|_| unavailable())?;
        if !current.unacked() {
            continue;
        }
        let mut candidate = current.clone();
        let removed = candidate.acknowledge(&ids);
        if removed != 0 {
            // Closed tables cannot accept actions, but their encrypted
            // snapshots must remain until the final result is acknowledged.
            service.save(&candidate)?;
            *current = candidate;
            count += removed;
        }
    }
    Ok(Json(json!({"acked":count})))
}
