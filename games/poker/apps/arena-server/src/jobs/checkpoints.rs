//! HTTP transport for a self-contained portable solver file.
use super::*;
use axum::body::Body;
use http_body::{Body as HttpBody, Frame, SizeHint};
use postflop_solver::{checkpoint, Backend};
use serde::Deserialize;
use std::{
    convert::Infallible,
    future::poll_fn,
    pin::Pin,
    task::{Context, Poll},
};

// Keep Windows socket writes below the per-IoSlice u32 limit. Splitting
// Bytes shares the original allocation. One slow multi-GiB download may
// retain an evicted checkpoint, independently of the active tree permit.
struct Download {
    data: Bytes,
    _slot: Option<tokio::sync::SemaphorePermit<'static>>,
}
impl HttpBody for Download {
    type Data = Bytes;
    type Error = Infallible;
    fn poll_frame(
        mut self: Pin<&mut Self>,
        _: &mut Context<'_>,
    ) -> Poll<Option<Result<Frame<Bytes>, Infallible>>> {
        let n = self.data.len().min(1 << 20);
        Poll::Ready((n != 0).then(|| Ok(Frame::data(self.data.split_to(n)))))
    }
    fn is_end_stream(&self) -> bool {
        self.data.is_empty()
    }
    fn size_hint(&self) -> SizeHint {
        SizeHint::with_exact(self.data.len() as u64)
    }
}

pub async fn download_checkpoint(Path(id): Path<String>) -> Result<Response, Failure> {
    let job = lookup(&id)?;
    let saved = job
        .lock()
        .map_err(|_| unavailable())?
        .checkpoint
        .clone()
        .ok_or_else(|| {
            invalid("检查点尚未就绪。请启用 save_checkpoint，暂停或等待求解完成。".into())
        })?;
    static DOWNLOAD: Semaphore = Semaphore::const_new(1);
    let slot = if saved.len() > MAX_FILE {
        Some(DOWNLOAD.try_acquire().map_err(|_| {
            err(
                StatusCode::TOO_MANY_REQUESTS,
                "正在下载另一份大树检查点，请稍后重试",
            )
        })?)
    } else {
        None
    };
    Ok((
        [
            (header::CONTENT_TYPE, "application/octet-stream"),
            (
                header::CONTENT_DISPOSITION,
                "attachment; filename=\"pokerlab.rrcp\"",
            ),
        ],
        Body::new(Download {
            data: saved,
            _slot: slot,
        }),
    )
        .into_response())
}

// The solver needs a contiguous byte slice. Collect each network frame
// directly into its final allocation instead of retaining every frame, then
// copying a whole file. The explicit length checks also cover chunked input.
fn too_big() -> Failure {
    err(
        StatusCode::PAYLOAD_TOO_LARGE,
        &format!("检查点不能超过 {} MiB", checkpoint_limit() >> 20),
    )
}
async fn collect_upload(
    req: Request,
    declared: Option<usize>,
) -> Result<(Bytes, Option<TreePermit>), Failure> {
    let maximum = checkpoint_limit();
    let mut held = acquire_tree(declared.is_some_and(|len| len > MAX_FILE))?;
    let mut body = req.into_body();
    let mut output = Vec::new();
    let bad = || err(StatusCode::BAD_REQUEST, "无法读取检查点");
    while let Some(frame) = poll_fn(|cx| Pin::new(&mut body).poll_frame(cx)).await {
        let Ok(chunk) = frame.map_err(|_| bad())?.into_data() else {
            continue;
        };
        let need = output.len().checked_add(chunk.len()).ok_or_else(too_big)?;
        if need > maximum {
            return Err(too_big());
        }
        if declared.is_some_and(|n| need > n) {
            return Err(bad());
        }
        if need > MAX_FILE && held.is_none() {
            held = acquire_tree(true)?;
        }
        if need > output.capacity() {
            // Do not commit GiBs to clients which send only a header.
            let growth = (output.capacity() * 2).clamp(65536, maximum);
            let target = if need <= 65536 {
                65536
            } else {
                declared.unwrap_or(growth.max(need))
            };
            output
                .try_reserve_exact(target - output.len())
                .map_err(|_| err(StatusCode::SERVICE_UNAVAILABLE, "内存不足，无法读取检查点"))?;
        }
        output.extend_from_slice(&chunk);
    }
    if declared.is_some_and(|n| n != output.len()) {
        return Err(bad());
    }
    Ok((Bytes::from(output), held))
}

struct Archive {
    data: Bytes,
    origin: Origin,
    view: Option<(Arc<StoredView>, [Value; 3])>,
    request: Value,
    iterations: usize,
    goal_met: bool,
    gap: Option<f64>,
    held: Option<TreePermit>,
}

// The job owner was checked by the HTTP middleware. Keep a Bytes handle
// across admission so eviction of a retrieved result cannot invalidate it.
fn completed(id: &str) -> Result<Archive, Failure> {
    let job = lookup(id)?;
    let j = job.lock().map_err(|_| unavailable())?;
    if j.status != "done" || j.checkpoint_iteration != j.current {
        return Err(invalid("请等待求解完成或打开已下载的检查点".into()));
    }
    let result = j.result.as_deref().ok_or_else(unavailable)?;
    let data = j
        .checkpoint
        .clone()
        .ok_or_else(|| invalid("任务没有保留检查点".into()))?;
    let request = j.display_input.as_ref().ok_or_else(unavailable)?;
    // Pin the provenance snapshot until the job or view takes over the
    // permit. A simultaneous practice save must not rebind it in between.
    let held = acquire_tree(request["large_tree"] == true)?;
    Ok(Archive {
        origin: j.origin.clone(),
        view: j.view.clone().map(|v| (v, sweep::summary(result))),
        data,
        request: request.clone(),
        iterations: j.current,
        goal_met: result["stop_reason"] == "target",
        gap: result["gap"].as_f64(),
        held,
    })
}

async fn validate(req: Request, svc: &Directory) -> Result<Archive, Failure> {
    read_upload(req, svc, checkpoint::inspect_with_profile).await
}

async fn read_upload(
    req: Request,
    svc: &Directory,
    inspect: fn(&[u8], Profile) -> Result<checkpoint::Info, String>,
) -> Result<Archive, Failure> {
    static IMPORTS: Semaphore = Semaphore::const_new(2);
    let declared = req
        .headers()
        .get(header::CONTENT_LENGTH)
        .and_then(|v| v.to_str().ok()?.parse::<u64>().ok());
    if declared.is_some_and(|n| n > checkpoint_limit() as u64) {
        return Err(too_big());
    }
    let permit = IMPORTS
        .try_acquire_many(if workstation() { 2 } else { 1 })
        .map_err(|_| err(StatusCode::TOO_MANY_REQUESTS, "检查点导入繁忙"))?;
    let session = auth::session(req.headers()).to_owned();
    let seconds = match profile() {
        Profile::HighMemory => 360,
        Profile::Workstation => 120,
        Profile::Standard => 30,
    };
    let (data, held) = tokio::time::timeout(
        Duration::from_secs(seconds),
        collect_upload(req, declared.map(|n| n as usize)),
    )
    .await
    .map_err(|_| err(StatusCode::REQUEST_TIMEOUT, "检查点上传超时"))??;
    svc.auth.recheck(&session)?;
    let compute = if svc.auth.platform() {
        Some(
            WORKERS
                .try_acquire()
                .map_err(|_| err(StatusCode::TOO_MANY_REQUESTS, "求解任务繁忙，请稍后重试"))?,
        )
    } else {
        None
    };
    let verified = tokio::task::spawn_blocking(move || {
        let _permit = (permit, compute);
        let info =
            inspect(&data, profile()).map_err(|e| err(StatusCode::UNPROCESSABLE_ENTITY, &e))?;
        let mut expected = info.request.clone();
        canonical(&mut expected);
        if expected != info.input {
            return Err(err(
                StatusCode::UNPROCESSABLE_ENTITY,
                "检查点中的原始请求与规范化输入不匹配",
            ));
        }
        Ok(Archive {
            origin: Origin::Uploaded,
            view: None,
            data,
            request: info.request,
            iterations: info.iterations,
            goal_met: info.goal_met,
            gap: None,
            held,
        })
    })
    .await
    .map_err(|_| unavailable())??;
    svc.auth.recheck(&session)?;
    Ok(verified)
}

pub async fn checkpoint_info(State(svc): State<Directory>, req: Request) -> Reply {
    let info = validate(req, &svc).await?;
    Ok(Json(
        json!({"request":info.request,"iterations":info.iterations,"goal_met":info.goal_met}),
    ))
}

pub async fn resume(
    State(svc): State<Directory>,
    Extension(user): Extension<User>,
    req: Request,
) -> Result<(StatusCode, Json<Value>), Failure> {
    // Typed decoding also rejects duplicate keys instead of taking the last.
    let query = Query::<Resume>::try_from_uri(req.uri());
    // Consume a bounded upload before returning a parameter error. Closing
    // early while a client is still sending can hide the HTTP error in a reset.
    let upload = validate(req, &svc).await?;
    let Query(params) = query.map_err(|_| {
        invalid("必须指定 iterations，可选 backend 为 cpu、cuda 或 auto，参数不能重复".into())
    })?;
    if params.target_gap.is_some() {
        return Err(invalid(
            "如需提高求解精度，请先打开检查点，再按任务号续算".into(),
        ));
    }
    start_resume(user, params, upload)
}

pub struct Resume {
    iterations: usize,
    backend: Option<Backend>,
    target_gap: Option<f64>,
}

// Require named fields in both transports. Derived struct deserialization
// would also accept a positional JSON array such as [51, "cuda"].
impl<'de> Deserialize<'de> for Resume {
    fn deserialize<D: serde::Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        use serde::de::{Error, MapAccess, Visitor};
        struct Params;
        impl<'de> Visitor<'de> for Params {
            type Value = Resume;
            fn expecting(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                f.write_str("iterations and optional backend or target_gap")
            }
            fn visit_map<M: MapAccess<'de>>(self, mut map: M) -> Result<Resume, M::Error> {
                let (mut iterations, mut backend, mut target_gap) = (None, None, None);
                while let Some(key) = map.next_key::<String>()? {
                    match key.as_str() {
                        "iterations" if iterations.is_some() => {
                            return Err(M::Error::duplicate_field("iterations"))
                        }
                        "iterations" => iterations = Some(map.next_value()?),
                        "backend" if backend.is_some() => {
                            return Err(M::Error::duplicate_field("backend"))
                        }
                        "target_gap" if target_gap.is_some() => {
                            return Err(M::Error::duplicate_field("target_gap"))
                        }
                        // Only omission inherits the selector; null is invalid.
                        "backend" => backend = Some(map.next_value()?),
                        "target_gap" => {
                            let value = map.next_value::<f64>()?;
                            if !value.is_finite() || value < 0.0 {
                                return Err(M::Error::custom(
                                    "target_gap must be finite and nonnegative",
                                ));
                            }
                            target_gap = Some(value);
                        }
                        _ => {
                            return Err(M::Error::unknown_field(
                                &key,
                                &["iterations", "backend", "target_gap"],
                            ))
                        }
                    }
                }
                Ok(Resume {
                    iterations: iterations.ok_or_else(|| M::Error::missing_field("iterations"))?,
                    backend,
                    target_gap,
                })
            }
        }
        d.deserialize_map(Params)
    }
}

pub async fn resume_job(
    State(svc): State<Directory>,
    Path(id): Path<String>,
    Extension(user): Extension<User>,
    headers: HeaderMap,
    Input(params): Input<Resume>,
) -> Result<(StatusCode, Json<Value>), Failure> {
    svc.auth.recheck(auth::session(&headers))?;
    start_resume(user, params, completed(&id)?)
}

fn start_resume(
    user: User,
    params: Resume,
    info: Archive,
) -> Result<(StatusCode, Json<Value>), Failure> {
    let total = params.iterations;
    if !(1..=20_000).contains(&total) {
        return Err(invalid("总轮数必须为 1 至 20000".into()));
    }
    if let Some(target) = params.target_gap {
        if info.request["target_gap"]
            .as_f64()
            .is_none_or(|old| target >= old)
        {
            return Err(invalid("只能调低原检查点已有的停止目标".into()));
        }
        if info.goal_met && info.gap.is_none_or(|gap| target >= gap) {
            return Err(invalid("新停止目标必须低于已经达到的实际差距".into()));
        }
    } else if info.goal_met {
        return Err(invalid(
            "检查点已达到指定停止目标，无法继续相同求解。".into(),
        ));
    }
    if total <= info.iterations {
        return Err(invalid("总轮数必须大于检查点已完成的轮数".into()));
    }
    let mut request = info.request;
    // Keep the absolute target in progress reports and RRCP. The solver
    // charges only new iterations, using the verified file's own progress.
    request["iterations"] = json!(total);
    if let Some(backend) = params.backend {
        request["backend"] = json!(backend);
    }
    if let Some(target) = params.target_gap {
        request["target_gap"] = json!(target);
    }
    let id = enqueue(
        request.clone(),
        user.username,
        true,
        Some(Restore {
            data: info.data,
            iterations: info.iterations,
            origin: info.origin,
        }),
        info.held,
        None,
    )?;
    Ok((
        StatusCode::ACCEPTED,
        Json(json!({"id":id,"request":request,"resumed_from":info.iterations})),
    ))
}

// Read an exact line from portable accumulators. Neither path creates a job,
// mutates the original result nor adds training iterations.
#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub struct View {
    runout: Vec<String>,
}

pub(super) fn validate_line(runout: &[String]) -> Result<(), Failure> {
    if runout.len() > 2
        || runout.iter().any(|s| {
            s.len() != 2
                || !b"23456789TJQKA".contains(&s.as_bytes()[0])
                || !b"cdhs".contains(&s.as_bytes()[1])
        })
    {
        return Err(err(
            StatusCode::UNPROCESSABLE_ENTITY,
            "只能选择最多两张后续公共牌",
        ));
    }
    Ok(())
}

async fn project(
    svc: &Directory,
    session: &str,
    archive: Archive,
    runout: Vec<String>,
    report: Option<sweep::Report>,
) -> Reply {
    let Archive {
        data,
        view,
        mut request,
        iterations,
        held,
        ..
    } = archive;
    let bad = |s: String| err(StatusCode::UNPROCESSABLE_ENTITY, &s);
    svc.auth.recheck(session)?;
    validate_line(&runout)?;
    if let Some(report) = &report {
        if view.is_none() {
            return Err(err(StatusCode::GONE, "该任务没有可用的换牌索引"));
        }
        report.validate_prefix(&request, &runout)?;
    }
    let busy = || {
        err(
            StatusCode::TOO_MANY_REQUESTS,
            "求解队列繁忙，请稍后重新查看",
        )
    };
    let resident = RESIDENT.try_acquire().map_err(|_| busy())?;
    let work = WORKERS.try_acquire().map_err(|_| busy())?;
    let view = tokio::task::spawn_blocking(move || {
        let _guards = (resident, work);
        // Uploaded files were checked against their canonical request in
        // validate(). Local jobs keep their original display configuration.
        // Only the immutable bytes of the original can use its index.
        let mut input = request.clone();
        let suits = canonical(&mut input);
        let _exclusive = match held {
            Some(permit) => Some(permit),
            None => acquire_tree(input["large_tree"] == true)?,
        };
        let line = suits.to_internal(&runout);
        let indexed = view.filter(|(v, _)| v.viewer.matches(&data));
        let mut result = match (&report, &indexed) {
            (Some(report), Some((v, _))) => v
                .viewer
                .sweep(&line, &report.path)
                .map_err(sweep::read_error)?,
            (Some(_), None) => return Err(sweep::damaged()),
            (None, Some((v, _))) => v.viewer.project(&line).map_err(bad)?,
            (None, None) => {
                postflop_solver::leg_with_profile(&data, &line, profile()).map_err(bad)?
            }
        };
        suits.restore(&mut result);
        if let (Some(report), Some((_, original))) = (&report, &indexed) {
            report.finish(original, &request, &runout, &mut result)?;
        }
        request["iterations"] = json!(iterations);
        request["root_only"] = json!(false);
        request["export_runout"] = json!(runout);
        let mut doc = json!({"request":request});
        doc["result"] = result;
        Ok::<_, Failure>(doc)
    })
    .await
    .map_err(|_| unavailable())??;
    svc.auth.recheck(session)?;
    Ok(Json(view))
}

fn selected_line(query: &HashMap<String, String>) -> Result<Vec<String>, Failure> {
    match query.get("runout").filter(|_| query.len() == 1) {
        Some(s) if !s.is_empty() => Ok(s.split(',').map(String::from).collect()),
        _ if query.is_empty() || (query.len() == 1 && query.contains_key("runout")) => Ok(vec![]),
        _ => Err(invalid("只接受 runout 参数".into())),
    }
}

pub async fn open_checkpoint(
    State(svc): State<Directory>,
    Extension(user): Extension<User>,
    Query(query): Query<HashMap<String, String>>,
    req: Request,
) -> Result<(StatusCode, Json<Value>), Failure> {
    // Restoring the actual tree in the worker checks each node. This job
    // cannot publish any checkpoint or view until that operation succeeds.
    let info = read_upload(req, &svc, checkpoint::open_metadata).await?;
    let mut request = info.request.clone();
    let runout = if query.is_empty() {
        request
            .get("export_runout")
            .map(|v| serde_json::from_value(v.clone()))
            .transpose()
            .map_err(|_| invalid("检查点的发牌路径无效".into()))?
            .unwrap_or_default()
    } else {
        selected_line(&query)?
    };
    validate_line(&runout)?;
    request["iterations"] = json!(info.iterations);
    request["root_only"] = json!(false);
    request["export_runout"] = json!(runout);
    let id = enqueue(
        info.request,
        user.username,
        true,
        Some(Restore {
            data: info.data,
            iterations: info.iterations,
            origin: info.origin,
        }),
        info.held,
        Some(runout),
    )?;
    Ok((
        StatusCode::ACCEPTED,
        Json(
            json!({"id":id,"request":request,"opened_at":info.iterations,"goal_met":info.goal_met}),
        ),
    ))
}

pub async fn view_checkpoint(
    State(svc): State<Directory>,
    Query(query): Query<HashMap<String, String>>,
    req: Request,
) -> Reply {
    let session = auth::session(req.headers()).to_owned();
    let archive = validate(req, &svc).await?;
    let runout = selected_line(&query)?;
    project(&svc, &session, archive, runout, None).await
}

pub async fn view_job(
    State(svc): State<Directory>,
    Path(id): Path<String>,
    headers: HeaderMap,
    Input(view): Input<View>,
) -> Reply {
    project(
        &svc,
        auth::session(&headers),
        completed(&id)?,
        view.runout,
        None,
    )
    .await
}

pub async fn sweep_job(
    State(svc): State<Directory>,
    Path(id): Path<String>,
    headers: HeaderMap,
    Input(input): Input<sweep::Sweep>,
) -> Reply {
    let report = sweep::Report::admit(&input.runout, input.path)?;
    project(
        &svc,
        auth::session(&headers),
        completed(&id)?,
        input.runout,
        Some(report),
    )
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn checkpoint_resume_selectors_are_strict_in_query_and_json() {
        let query = |q: &str| {
            Query::<Resume>::try_from_uri(&format!("/resume?{q}").parse().unwrap()).map(|q| q.0)
        };
        let body = |s: &str| serde_json::from_str::<Resume>(s);
        assert!(query("iterations=51").unwrap().backend.is_none());
        assert!(body(r#"{"iterations":51}"#).unwrap().backend.is_none());
        for backend in ["cpu", "cuda", "auto"] {
            let upload = query(&format!("iterations=51&backend={backend}")).unwrap();
            let posted = json!({"iterations":51,"backend":backend}).to_string();
            for params in [upload, body(&posted).unwrap()] {
                assert_eq!(params.iterations, 51);
                assert_eq!(json!(params.backend), backend);
            }
        }
        for invalid in [
            "backend=cpu",
            "iterations=51&backend=",
            "iterations=51&backend=CPU",
            "iterations=51&backend=cuda&backend=auto",
            "iterations=51&iterations=55",
            "iterations=51&backend=cpu&threads=2",
        ] {
            assert!(query(invalid).is_err(), "{invalid}");
        }
        for invalid in [
            r#"{"backend":"cpu"}"#,
            r#"{"iterations":51,"backend":null}"#,
            r#"{"iterations":51,"backend":{"cuda":null}}"#,
            r#"{"iterations":51,"backend":"Cuda"}"#,
            r#"{"iterations":51,"backend":"auto","backend":"cpu"}"#,
            r#"{"iterations":51,"backend":"cpu","threads":2}"#,
            r#"[51,"cuda"]"#,
        ] {
            assert!(body(invalid).is_err(), "{invalid}");
        }
    }
}
