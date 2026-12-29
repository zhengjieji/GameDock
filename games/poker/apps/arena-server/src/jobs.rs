//! Bounded study queue. Unpredictable handles are independent of table seats.
use super::*;
use crate::auth::User;
use axum::extract::{Path, Query};
use axum::{body::Bytes, Extension};
mod checkpoints;
pub mod practice;
mod sweep;
pub use checkpoints::{
    checkpoint_info, download_checkpoint, open_checkpoint, resume, resume_job, sweep_job,
    view_checkpoint, view_job,
};
use postflop_solver::Profile;
use std::{
    collections::VecDeque,
    fs,
    hash::{DefaultHasher, Hash, Hasher},
    io::Write,
    sync::LazyLock,
    time::{Duration, Instant},
};
use strategy_engine::suits::canonical;
use tokio::sync::Semaphore;
type Failure = (StatusCode, Json<Value>);
type Job = Arc<Mutex<Record>>;
// Charge the additional board ranks, initial accumulators, chance values
// and seek index separately from the file. An in-flight reader keeps its
// reservation even if the completed job is evicted.
struct StoredView {
    viewer: postflop_solver::Viewer,
    _memory: TreePermit,
}
impl StoredView {
    fn reserve(viewer: postflop_solver::Viewer) -> Option<Arc<Self>> {
        static MEMORY: Semaphore = Semaphore::const_new(256 * 1024);
        let kib = viewer.bytes().div_ceil(1024).try_into().ok()?;
        let memory = MEMORY.try_acquire_many(kib).ok()?;
        Some(Arc::new(Self {
            viewer,
            _memory: memory,
        }))
    }
}
// Provenance never comes from the solver request, checkpoint metadata or
// browser. A file upload must stay an upload through every local resume.
#[derive(Clone)]
enum Origin {
    Local,
    Uploaded,
    Practice(String),
}
struct Restore {
    data: Bytes,
    iterations: usize,
    origin: Origin,
}
struct Record {
    owner: Option<String>,
    origin: Origin,
    checkpoint_reservation: usize,
    display_input: Option<Value>,
    resumed_from: usize,
    opened_at: Option<usize>,
    view: Option<Arc<StoredView>>,
    checkpoint: Option<Bytes>,
    checkpoint_iteration: usize,
    stack: Option<u64>,
    min_bet: Option<u64>,
    status: &'static str,
    error: Option<String>,
    current: usize,
    total: usize,
    started: Instant,
    elapsed: u128,
    source: &'static str,
    result: Option<Arc<Value>>,
    retrieved: bool,
}
impl Record {
    fn terminal(&self) -> bool {
        matches!(self.status, "cancelled" | "error" | "done")
    }
    fn snapshot(&self) -> Value {
        json!({"status":self.status,"current":self.current,"total":self.total,"error":self.error,
        "checkpoint_ready":self.checkpoint.is_some(),"checkpoint_iteration":self.checkpoint_iteration,
        "checkpoint_bytes":self.checkpoint.as_ref().map_or(0,Bytes::len),"resumed_from":self.resumed_from,
        "opened_at":self.opened_at,"indexed_view":self.view.is_some(),
        "view_index_bytes":self.view.as_ref().map_or(0,|v|v.viewer.bytes()),
        "source":self.source,"elapsed_ms":if self.terminal(){self.elapsed}else{self.started.elapsed().as_millis()},
        "version":env!("CARGO_PKG_VERSION")})
    }
}
static REGISTRY: LazyLock<Mutex<VecDeque<(String, Job)>>> = LazyLock::new(Default::default);
type Cache = VecDeque<(String, Arc<Value>)>;
static CACHE: LazyLock<Mutex<Cache>> = LazyLock::new(Default::default);
// The shared games host has a single compute lane across solvers. A queued
// or paused job does not hold it. The standalone desktop keeps two workers.
pub(super) static WORKERS: LazyLock<Semaphore> = LazyLock::new(|| {
    Semaphore::new(
        if std::env::var_os("POKERLAB_PLATFORM_KEY_FILE").is_some() {
            1
        } else {
            2
        },
    )
});
// Pausing returns the computation permit, but the tree and GPU buffers are
// still alive. Hold a separate permit until the blocking worker really exits.
static RESIDENT: Semaphore = Semaphore::const_new(4);
const MAX_FILE: usize = postflop_solver::checkpoint::MAX_BYTES;
const CHECKPOINT_BUDGET: usize = 4 * MAX_FILE;
// Only a loopback operator can opt into this profile, before binding the
// listener. One big solve or checkpoint view may retain a tree at a time.
pub static PROFILE: std::sync::OnceLock<Profile> = std::sync::OnceLock::new();
pub fn profile() -> Profile {
    PROFILE.get().copied().unwrap_or(Profile::Standard)
}
pub fn workstation() -> bool {
    profile() != Profile::Standard
}
pub fn high_memory() -> bool {
    profile() == Profile::HighMemory
}
pub fn checkpoint_limit() -> usize {
    postflop_solver::checkpoint::max_bytes_for(profile())
}
static BIG_TREE: Semaphore = Semaphore::const_new(1);
type TreePermit = tokio::sync::SemaphorePermit<'static>;
fn acquire_tree(large: bool) -> Result<Option<TreePermit>, Failure> {
    if !large {
        return Ok(None);
    }
    if !workstation() {
        return Err(invalid("大树求解需在本机启动时指定 --workstation".into()));
    }
    BIG_TREE.try_acquire().map(Some).map_err(|_| {
        err(
            StatusCode::TOO_MANY_REQUESTS,
            "已有大树正在计算、暂停或读取，请稍后重试",
        )
    })
}

// Reserve worst-case capacity while a file can still grow. Only discard
// completed results that were fetched or passed their collection window.
// Plan every removal first so a rejected submission preserves all handles.
fn admit(jobs: &mut VecDeque<(String, Job)>, reservation: usize) -> Result<(), Failure> {
    let mut used = reservation;
    let limit = CHECKPOINT_BUDGET + if workstation() { checkpoint_limit() } else { 0 };
    let mut eligible = Vec::new();
    for (index, (_, job)) in jobs.iter().enumerate() {
        let j = job.lock().map_err(|_| unavailable())?;
        let bytes = if !j.terminal() {
            j.checkpoint_reservation
        } else {
            j.checkpoint.as_ref().map_or(0, Bytes::len)
        };
        used += bytes;
        if j.terminal()
            && (j.retrieved || j.started.elapsed().as_millis().saturating_sub(j.elapsed) > 60_000)
        {
            eligible.push((index, bytes));
        }
    }
    let mut remove = Vec::new();
    for (index, bytes) in eligible {
        if used <= limit && jobs.len() - remove.len() < 12 {
            break;
        }
        if used > limit && bytes == 0 {
            continue;
        }
        remove.push(index);
        used -= bytes;
    }
    if used > limit || jobs.len() - remove.len() >= 12 {
        return Err(err(
            StatusCode::TOO_MANY_REQUESTS,
            "求解任务或检查点空间已满，请先读取已完成的结果",
        ));
    }
    for i in remove.into_iter().rev() {
        jobs.remove(i);
    }
    Ok(())
}
pub fn shutdown() {
    if let Ok(registry) = REGISTRY.lock() {
        for (_, job) in registry.iter() {
            if let Ok(mut j) = job.lock() {
                if !j.terminal() {
                    j.status = "cancelled";
                }
            }
        }
    }
}
fn missing() -> Failure {
    err(StatusCode::NOT_FOUND, "任务或节点不存在，可能已过期")
}
fn lookup(id: &str) -> Result<Job, Failure> {
    REGISTRY
        .lock()
        .map_err(|_| unavailable())?
        .iter()
        .find(|x| x.0 == id)
        .map(|x| x.1.clone())
        .ok_or_else(missing)
}
pub fn owns(id: &str, owner: Option<&str>) -> bool {
    lookup(id)
        .ok()
        .and_then(|j| j.lock().ok().map(|v| v.owner.as_deref() == owner))
        .unwrap_or(false)
}
fn disk_slot(key: &str) -> Option<std::path::PathBuf> {
    let dir = std::env::var_os("POKERLAB_CACHE").filter(|s| !s.is_empty())?;
    let mut h = DefaultHasher::new();
    key.hash(&mut h);
    Some(std::path::PathBuf::from(dir).join(format!("study-{}.json", h.finish() % 8)))
}
fn disk_get(key: &str) -> Option<Arc<Value>> {
    let path = disk_slot(key)?;
    if fs::metadata(&path).ok()?.len() > 16_777_216 {
        return None;
    }
    let data = fs::read(&path).ok()?;
    let (stored, value): (String, Value) = serde_json::from_slice(&data).ok()?;
    (key == stored && value["nodes"].is_array()).then(|| Arc::new(value))
}
fn disk_put(key: &str, value: &Value) -> std::io::Result<()> {
    let Some(file) = disk_slot(key) else {
        return Ok(());
    };
    let data = serde_json::to_vec(&(key, value))?;
    if data.len() > 16_777_216 {
        return Ok(());
    }
    fs::create_dir_all(file.parent().unwrap())?;
    let tmp = file.with_extension(format!("{:016x}.tmp", OsRng.gen::<u64>()));
    let mut out = fs::File::create_new(&tmp)?;
    let result = out.write_all(&data);
    drop(out);
    let result = result.and_then(|_| fs::rename(&tmp, &file));
    if result.is_err() {
        let _ = fs::remove_file(tmp);
    }
    result
}
fn run(
    job: &Job,
    // Arguments drop in reverse order on cancellation or decode failure.
    // Keep the reservation through destruction of the input archive.
    residency: (TreePermit, Option<TreePermit>),
    mut input: Value,
    save: bool,
    resume: Option<Bytes>,
    opening: Option<Vec<String>>,
) -> Result<(), String> {
    // Pauses release the CPU slot but retain the independent residency permit.
    let mut permit = None;
    let mut active = Duration::ZERO;
    let mut last = Instant::now();
    let mut paused_at = None;
    let public = save.then(|| input.clone());
    let mut failure = None;
    let (resumed_from, opened_at) = {
        let j = job.lock().unwrap();
        (j.resumed_from, j.opened_at)
    };
    let expanded = input["large_tree"] == true && high_memory();
    let active_limit = Duration::from_secs(if expanded { 900 } else { 300 });
    let mut progress =
        |n: usize, total: usize, mut frame: Option<&mut postflop_solver::checkpoint::Frame<'_>>| loop {
            let mut j = job.lock().unwrap();
            let now = Instant::now();
            if permit.is_some() {
                active += now - last;
            }
            last = now;
            j.current = n;
            j.total = total;
            if j.status == "cancelled" {
                return false;
            }
            if let (Some(request), Some(frame)) = (public.as_ref(), frame.as_deref_mut()) {
                if (frame.finished || j.status == "paused") && j.checkpoint_iteration != n {
                    // Never hold the job mutex during device transfers or encoding.
                    drop(j);
                    let data = match frame.encode_for_browsing(request) {
                        Ok(bytes) => bytes,
                        Err(e) => {
                            failure = Some(e);
                            return false;
                        }
                    };
                    j = job.lock().unwrap();
                    if j.status == "cancelled" {
                        return false;
                    }
                    j.checkpoint = Some(data);
                    j.checkpoint_iteration = n;
                }
            }
            // A pause requested before the first deal becomes downloadable at
            // the first complete iteration. An imported file is already usable.
            let initial = save && frame.is_none() && j.checkpoint.is_none() && j.status == "paused";
            if j.status == "paused" && !initial {
                permit.take();
                paused_at.get_or_insert(now);
            } else {
                paused_at = None;
                if permit.is_none() {
                    permit = WORKERS.try_acquire().ok();
                }
                j.status = if initial {
                    "paused"
                } else if permit.is_some() {
                    "running"
                } else {
                    "queued"
                };
            }
            if active > active_limit
                || paused_at.is_some_and(|t| now - t > Duration::from_secs(300))
            {
                j.status = "cancelled";
                j.elapsed = j.started.elapsed().as_millis();
                return false;
            }
            if permit.is_some() {
                return true;
            }
            drop(j);
            std::thread::sleep(Duration::from_millis(15));
        };
    if !progress(
        opened_at.unwrap_or(resumed_from),
        opened_at.unwrap_or_else(|| input["iterations"].as_u64().unwrap_or(0) as usize),
        None,
    ) {
        return Ok(());
    }
    let suits = canonical(&mut input);
    let key = format!(
        "{}:postflop-v3:{expanded}:{input}",
        env!("CARGO_PKG_VERSION")
    );
    // Cached result JSON has no live accumulators. Device availability can
    // also change between runs, so check it afresh for Auto / CUDA jobs.
    // A private user must not share a study cache or write ranges to plain disk.
    let cacheable = job.lock().unwrap().owner.is_none()
        && !save
        && !matches!(input["backend"].as_str(), Some("cuda" | "auto"));
    let hit = if cacheable {
        CACHE
            .lock()
            .unwrap()
            .iter()
            .find(|e| e.0 == key)
            .map(|e| e.1.clone())
    } else {
        None
    };
    let mut view = None;
    let (output, source) = if let Some(hit) = hit {
        (hit, "memory")
    } else if let Some(hit) = cacheable.then(|| disk_get(&key)).flatten() {
        (hit, "disk")
    } else {
        let solved = if let Some(line) = opening.as_ref() {
            let data = resume.clone().ok_or("Missing archive")?;
            postflop_solver::open_with_view(data, &suits.to_internal(line), profile(), progress)
        } else {
            postflop_solver::solve_with_view(&input, resume.as_deref(), profile(), progress)
        };
        if let Some(e) = failure {
            return Err(e);
        }
        let (v, viewer) = solved?;
        view = viewer.and_then(StoredView::reserve);
        if job.lock().unwrap().status == "cancelled" {
            return Ok(());
        }
        if cacheable && disk_put(&key, &v).is_err() {
            eprintln!("Study cache write failed; results remain available in memory.")
        }
        let backend = if v["backend"] == "cuda" {
            "cuda"
        } else {
            "cpu"
        };
        (Arc::new(v), backend)
    };
    if cacheable && source != "memory" {
        let mut cache = CACHE.lock().unwrap();
        if cache.len() >= 4 {
            cache.pop_front();
        }
        cache.push_back((key, output.clone()));
    }
    // A checkpoint-enabled result is not cached, so use its existing
    // allocation while restoring the caller's original suits.
    let mut v = Arc::try_unwrap(output).unwrap_or_else(|shared| (*shared).clone());
    suits.restore(&mut v);
    // A resume can own the last reference to a multi-GiB input after
    // admission evicts its parent. Free it before advertising completion,
    // outside the job lock but still under the large-tree reservation.
    let archive = if opening.is_some() {
        resume
    } else {
        drop(resume);
        None
    };
    let mut j = job.lock().unwrap();
    if j.status != "cancelled" {
        j.current = v["iterations"].as_u64().unwrap_or(0) as usize;
        if let Some(data) = archive {
            j.checkpoint = Some(data);
            j.checkpoint_iteration = j.current;
        }
        j.view = view;
        j.result = Some(Arc::new(v));
        j.source = source;
        // A client observing "done" can immediately open another street.
        drop((permit, residency));
        j.status = "done";
        j.elapsed = j.started.elapsed().as_millis();
    }
    Ok(())
}
fn options(input: &mut Value) -> Result<bool, Failure> {
    if !input.is_object() {
        return Err(invalid("请输入求解配置".into()));
    }
    Ok(
        match input
            .as_object_mut()
            .and_then(|obj| obj.remove("save_checkpoint"))
        {
            Some(Value::Bool(enabled)) => enabled,
            None => false,
            _ => return Err(invalid("save_checkpoint 必须为布尔值".into())),
        },
    )
}

pub async fn estimate(
    State(svc): State<Directory>,
    headers: HeaderMap,
    Input(mut input): Input<Value>,
) -> Reply {
    static PLANS: Semaphore = Semaphore::const_new(2);
    svc.auth.recheck(auth::session(&headers))?;
    options(&mut input)?;
    let pool = if svc.auth.platform() {
        &*WORKERS
    } else {
        &PLANS
    };
    let permit = pool.try_acquire().map_err(|_| {
        err(
            StatusCode::TOO_MANY_REQUESTS,
            "正在检查其他下注树，请稍后重试",
        )
    })?;
    let result = tokio::task::spawn_blocking(move || {
        let _permit = permit;
        postflop_solver::estimate_with_profile(&input, profile())
            .map(Json)
            .map_err(|e| err(StatusCode::UNPROCESSABLE_ENTITY, &e))
    })
    .await
    .map_err(|_| unavailable())?;
    svc.auth.recheck(auth::session(&headers))?;
    result
}

pub async fn submit(
    State(svc): State<Directory>,
    headers: HeaderMap,
    Extension(user): Extension<User>,
    Input(mut input): Input<Value>,
) -> Result<(StatusCode, Json<Value>), Failure> {
    svc.auth.recheck(auth::session(&headers))?;
    let save = options(&mut input)?;
    let id = enqueue(input, user.username, save, None, None, None)?;
    Ok((StatusCode::ACCEPTED, Json(json!({"id":id}))))
}

fn enqueue(
    input: Value,
    owner: Option<String>,
    save: bool,
    resume: Option<Restore>,
    held: Option<TreePermit>,
    opening: Option<Vec<String>>,
) -> Result<String, Failure> {
    let large = input
        .get("large_tree")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let exclusive = match held {
        Some(permit) => Some(permit),
        None => acquire_tree(large)?,
    };
    let reservation = if save && large {
        checkpoint_limit()
    } else if save {
        MAX_FILE
    } else {
        0
    };
    let resident = RESIDENT.try_acquire().map_err(|_| {
        err(
            StatusCode::TOO_MANY_REQUESTS,
            "正在运行、排队或暂停的求解任务已达 4 个，请等待任务完成或取消暂停中的任务",
        )
    })?;
    let id = format!("{:032x}", OsRng.gen::<u128>());
    let (data, iteration, origin) = match resume {
        Some(source) => (Some(source.data), source.iterations, source.origin),
        None => (None, 0, Origin::Local),
    };
    let opened_at = opening.as_ref().map(|_| iteration);
    let resumed_from = if opened_at.is_some() { 0 } else { iteration };
    let job = Arc::new(Mutex::new(Record {
        owner,
        origin,
        checkpoint_reservation: reservation,
        display_input: save.then(|| input.clone()),
        resumed_from,
        opened_at,
        view: None,
        checkpoint_iteration: resumed_from,
        checkpoint: if opened_at.is_some() {
            None
        } else {
            data.clone()
        },
        stack: input["stack"].as_u64(),
        min_bet: input.get("min_bet").map_or(Some(1), Value::as_u64),
        status: "queued",
        error: None,
        current: resumed_from,
        total: opened_at.unwrap_or_else(|| input["iterations"].as_u64().unwrap_or(0) as usize),
        started: Instant::now(),
        elapsed: 0,
        source: "pending",
        result: None,
        retrieved: false,
    }));
    {
        let mut jobs = REGISTRY.lock().map_err(|_| unavailable())?;
        admit(&mut jobs, reservation)?;
        jobs.push_back((id.clone(), job.clone()));
    }
    tokio::spawn(async move {
        let handle = job.clone();
        let result = tokio::task::spawn_blocking(move || {
            run(&handle, (resident, exclusive), input, save, data, opening)
        })
        .await
        .unwrap_or_else(|_| Err("求解线程异常退出".into()));
        if let Err(e) = result {
            let mut j = job.lock().unwrap();
            if j.status != "cancelled" {
                j.error = Some(e);
                j.status = "error";
                j.elapsed = j.started.elapsed().as_millis();
            }
        }
    });
    Ok(id)
}
pub async fn get(
    State(service): State<Directory>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Query(q): Query<HashMap<String, String>>,
) -> Reply {
    let job = lookup(&id)?;
    let summary = q.get("summary").is_some_and(|s| s == "true");
    let (mut value, result, mark_retrieved) = {
        let j = job.lock().map_err(|_| unavailable())?;
        (j.snapshot(), j.result.clone(), j.terminal() && !summary)
    };
    if let Some(result) = result {
        if summary {
            value["result"] = json!({"oop_ev":result["oop_ev"],"gap":result["gap"],"nodes":result["nodes"].as_array().map(Vec::len)});
        } else {
            value["result"] = (*result).clone();
        }
    }
    // Copying a large result takes time. A revoked read must not make the
    // completed job eligible for early eviction before its owner can retry.
    service.auth.recheck(auth::session(&headers))?;
    if mark_retrieved {
        job.lock().map_err(|_| unavailable())?.retrieved = true;
    }
    Ok(Json(value))
}
pub async fn cancel(Path(id): Path<String>) -> Reply {
    let job = lookup(&id)?;
    let mut j = job.lock().map_err(|_| unavailable())?;
    if !j.terminal() {
        j.status = "cancelled";
        j.retrieved = true;
        j.elapsed = j.started.elapsed().as_millis();
    }
    Ok(Json(j.snapshot()))
}
pub async fn pause(Path(id): Path<String>, Input(v): Input<Value>) -> Reply {
    let pause = v["pause"]
        .as_bool()
        .ok_or_else(|| invalid("缺少 pause".into()))?;
    let job = lookup(&id)?;
    let mut j = job.lock().map_err(|_| unavailable())?;
    if !j.terminal() {
        j.status = if pause { "paused" } else { "queued" }
    }
    Ok(Json(j.snapshot()))
}
fn output(id: &str) -> Result<Arc<Value>, Failure> {
    lookup(id)?
        .lock()
        .map_err(|_| unavailable())?
        .result
        .clone()
        .ok_or_else(|| invalid("尚无可用策略".into()))
}
pub(crate) struct Study {
    pub id: String,
    pub stack: u64,
    pub bb: u64,
    pub result: Arc<Value>,
}

fn accessible(id: &str, record: &Job, owner: Option<&str>) -> Option<Study> {
    let j = record.lock().ok()?;
    if j.owner.as_deref() != owner || j.status != "done" {
        return None;
    }
    Some(Study {
        id: id.into(),
        stack: j.stack?,
        bb: j.min_bet?,
        result: j.result.clone()?,
    })
}
pub(crate) fn for_table(id: &str, owner: Option<&str>) -> Result<Study, Failure> {
    accessible(id, &lookup(id)?, owner).ok_or_else(missing)
}
pub(crate) fn table_options(
    owner: Option<&str>,
    supplied: &[String],
) -> Result<Vec<Study>, Failure> {
    // Local anonymous jobs are bearer capabilities. Do not enumerate them
    // even for a seat that owns this room. Snapshot the Arc handles first.
    let jobs = REGISTRY
        .lock()
        .map_err(|_| unavailable())?
        .iter()
        .rev()
        .filter(|(id, _)| owner.is_some() || supplied.contains(id))
        .cloned()
        .collect::<Vec<_>>();
    Ok(jobs
        .iter()
        .filter_map(|(id, j)| accessible(id, j, owner))
        .take(32)
        .collect())
}
pub async fn node(Path((id, n)): Path<(String, usize)>) -> Reply {
    let result = output(&id)?;
    Ok(Json(result["nodes"].get(n).ok_or_else(missing)?.clone()))
}
pub async fn strategy(Path(id): Path<String>, Input(v): Input<Value>) -> Reply {
    let result = output(&id)?;
    let n = v["node"].as_u64().ok_or_else(missing)? as usize;
    let a = result["nodes"].get(n).ok_or_else(missing)?;
    let combo = v["combo"].as_str().ok_or_else(missing)?;
    if v.get("board").is_some_and(|x| *x != a["board"]) {
        return Err(invalid("公共牌不匹配".into()));
    }
    let row = a["combos"]
        .as_array()
        .and_then(|r| r.iter().find(|x| x["combo"] == combo))
        .ok_or_else(missing)?;
    let actions: Vec<_> = a["actions"]
        .as_array()
        .ok_or_else(missing)?
        .iter()
        .map(|a| json!({"label":a["label"],"to":a["to"]}))
        .collect();
    Ok(Json(
        json!({"version":env!("CARGO_PKG_VERSION"),"actor":a["actor"],"board":a["board"],"row":row,"actions":actions,"gap":result["gap"]}),
    ))
}
pub async fn study(
    State(service): State<Directory>,
    Path(kind): Path<String>,
    headers: HeaderMap,
    Input(input): Input<Value>,
) -> Result<Response, Failure> {
    if kind == "preflop_library" {
        // The immutable public menu is independent of every seat, holding
        // and session. Share the encoded bytes, never an authorization check.
        static MENU: LazyLock<Bytes> = LazyLock::new(|| {
            let value =
                strategy_engine::study("preflop_library", &json!({})).expect("public catalog");
            Bytes::from(serde_json::to_vec(&value).expect("catalog JSON"))
        });
        if input != json!({}) {
            return Err(err(
                StatusCode::UNPROCESSABLE_ENTITY,
                "查询翻前策略库应提交空对象",
            ));
        }
        let body = MENU.clone();
        service.auth.recheck(auth::session(&headers))?;
        return Ok(([(header::CONTENT_TYPE, "application/json")], body).into_response());
    }
    static QUEUE: study_queue::StudyQueue = study_queue::StudyQueue::new();
    QUEUE
        .run(service, headers, move || {
            strategy_engine::study(&kind, &input)
        })
        .await
        .map(IntoResponse::into_response)
}
