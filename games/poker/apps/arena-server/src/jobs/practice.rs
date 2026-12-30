//! The immutable public pack and optional single-operator exercise storage.
//! A practice key identifies a public line. It is never used as a file path
//! and never suffices to open a different tree with the same public board.
use super::*;
use std::sync::OnceLock;
mod pack;
mod storage;
pub use pack::{install_streets, pack_flop, pack_list, pack_sweep, pack_view};

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub(super) struct Entry {
    entry: String,
    line: String,
    board: Vec<String>,
    oop: usize,
    ip: usize,
    pot: u64,
    stack: u64,
    iterations: usize,
    bytes: usize,
    mean_gap_pct: f64,
}

static STORE: OnceLock<Mutex<storage::Store>> = OnceLock::new();
pub fn configure(dir: &std::path::Path) -> Result<(), String> {
    STORE
        .set(Mutex::new(storage::Store::open(dir)?))
        .map_err(|_| "Practice library configured twice".into())
}

fn enabled() -> Result<&'static Mutex<storage::Store>, Failure> {
    STORE
        .get()
        .ok_or_else(|| err(StatusCode::FORBIDDEN, "未启用本机练习题库"))
}

async fn operate<T: Send + 'static>(
    f: impl FnOnce(&mut storage::Store) -> Result<T, Failure> + Send + 'static,
) -> Result<T, Failure> {
    let store = enabled()?;
    tokio::task::spawn_blocking(move || {
        let mut guard = store.lock().map_err(|_| unavailable())?;
        f(&mut guard)
    })
    .await
    .map_err(|_| unavailable())?
}

fn bad(reason: impl AsRef<str>) -> Failure {
    err(StatusCode::UNPROCESSABLE_ENTITY, reason.as_ref())
}

fn find(store: &storage::Store, id: &str) -> Result<Entry, Failure> {
    store
        .entries()
        .into_iter()
        .find(|row| row.entry == id)
        .ok_or_else(|| err(StatusCode::NOT_FOUND, "找不到这条练习"))
}

pub async fn list() -> Reply {
    if STORE.get().is_none() {
        return Ok(Json(json!({"enabled":false,"entries":[]})));
    }
    operate(|s| Ok(Json(json!({"enabled":true,"entries":s.entries()})))).await
}
pub async fn remove(Path(id): Path<String>) -> Reply {
    operate(move |s| {
        find(s, &id)?;
        s.remove(&id).map_err(bad)?;
        Ok(Json(json!({"deleted":true})))
    })
    .await
}

fn sizes(list: &Value) -> Option<String> {
    let mut last = 0;
    let mut out = vec![];
    for size in list.as_array()? {
        let amount = size.as_u64()?;
        if amount <= last || amount > 10000 || out.len() == 8 {
            return None;
        }
        out.push(amount.to_string());
        last = amount;
    }
    Some(out.join(","))
}

fn menu_key(request: &Value) -> Option<String> {
    let mut last = 2;
    let mut keys = vec![];
    for m in request
        .get("street_menus")
        .map_or(Some(&[][..]), |v| v.as_array().map(Vec::as_slice))?
    {
        let street = match m["street"].as_str()? {
            "flop" => 3,
            "turn" => 4,
            "river" => 5,
            _ => return None,
        };
        let bets = sizes(&m["bets"])?;
        let raises = sizes(&m["raises"])?;
        let cap = m["max_raises"].as_u64()?;
        let jam = m["allow_all_in"].as_bool()?;
        if street <= last
            || cap > 8
            || (bets.is_empty() && !jam)
            || (!raises.is_empty() && cap == 0)
            || (raises.is_empty() && cap > 0 && !jam)
        {
            return None;
        }
        keys.push(format!("{street}.{bets}.{raises}.{cap}.{}", u8::from(jam)));
        last = street;
    }
    Some(if keys.is_empty() {
        String::new()
    } else {
        format!("~m1{}", keys.join("!"))
    })
}

// Recompute the blocked, weighted ranges from the embedded preflop model.
// Merely counting combinations would accept edited weights and wrong seats.
fn describe(line: &str, r: &Value) -> Result<Value, Failure> {
    if line.len() > 2048
        || !line.is_ascii()
        || r["large_tree"] != true
        || r["root_only"] == true
        || ["locks", "exact_actions"]
            .iter()
            .any(|k| r.get(*k).is_some_and(|v| v != &json!([])))
        || r["bets"] != json!([50])
        || r["raises"] != json!([])
        || r["max_raises"] != 0
        || r["allow_all_in"] != false
        || r["export_runout"] != json!([])
    {
        return Err(bad("只能保存完整范围、无锁定的翻牌练习树"));
    }
    let mut fields = line
        .strip_prefix("b2-")
        .ok_or_else(|| bad("需要完整范围练习路线"))?
        .splitn(10, '-');
    let mut values = [0u64; 9];
    for item in &mut values {
        let raw = fields.next().unwrap_or_default();
        *item = raw
            .parse::<u64>()
            .ok()
            .filter(|n| *n <= 1_000_000_000 && n.to_string() == raw)
            .ok_or_else(|| bad("练习路线参数无效"))?;
    }
    let [players, opener, defender, sb, bb, buy_in, ante, open, three] = values;
    if !(2..=9).contains(&players)
        || opener >= defender
        || defender >= players
        || sb == 0
        || sb > bb
        || open < 2 * bb
        || (three != 0 && three < 2 * open - bb)
        || open.max(three) + ante >= buy_in
        || 2 * open.max(three) + players * ante > 1_000_000_000
    {
        return Err(bad("座位、盲注、买入或加注无效"));
    }
    let mut history: Vec<_> = (0..players)
        .map(|i| {
            if i == opener {
                json!({"action":"raise_to","to":open})
            } else if i != defender {
                json!({"action":"fold"})
            } else if three > 0 {
                json!({"action":"raise_to","to":three})
            } else {
                json!({"action":"call"})
            }
        })
        .collect();
    if three > 0 {
        history.push(json!({"action":"call"}));
    }
    let full=strategy_engine::study("book_ranges",&json!({"players":players,"sb":sb,"bb":bb,"buy_in":buy_in,"ante":ante,"history":history,"board":r["board"]})).map_err(bad)?;
    let board: Vec<String> =
        serde_json::from_value(full["board"].clone()).map_err(|_| bad("无效翻牌"))?;
    let key = format!(
        "{}-{}{}",
        board.concat(),
        full["version"].as_str().ok_or_else(unavailable)?,
        menu_key(r).ok_or_else(|| bad("无效下注设置"))?
    );
    if fields.next() != Some(&key)
        || ["board", "pot", "stack", "min_bet"]
            .iter()
            .any(|k| r[*k] != full[*k])
    {
        return Err(bad("练习路线、策略库版本或底池与请求不一致"));
    }
    for side in ["oop", "ip"] {
        let rows = full[side].as_array().ok_or_else(unavailable)?;
        if !r[side].as_array().is_some_and(|a| {
            a.len() == rows.len()
                && a.iter().zip(rows).all(|(x, y)| {
                    x["combo"] == y["combo"] && x["weight"].as_f64() == y["weight"].as_f64()
                })
        }) {
            return Err(bad("双方组合和权重必须与完整翻前范围一致"));
        }
    }
    Ok(full)
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Save {
    line: String,
}

pub async fn save(Path(id): Path<String>, Input(Save { line }): Input<Save>) -> Reply {
    enabled()?;
    let held = acquire_tree(true)?;
    let job = lookup(&id)?;
    let (request, data, iterations, result, viewer, origin) = {
        let j = job.lock().map_err(|_| unavailable())?;
        if j.owner.is_some()
            || j.opened_at.is_some()
            || matches!(j.origin, Origin::Uploaded)
            || j.status != "done"
            || j.current == 0
            || j.current != j.checkpoint_iteration
        {
            return Err(bad("只能保存本机直接求解或从本机任务、题库续算完成的练习"));
        }
        (
            j.display_input
                .clone()
                .ok_or_else(|| bad("未保存原始请求"))?,
            j.checkpoint.clone().ok_or_else(|| bad("缺少完整检查点"))?,
            j.current,
            j.result.clone().ok_or_else(unavailable)?,
            j.view.clone(),
            j.origin.clone(),
        )
    };
    operate(move |s| {
        let _held = held;
        // Compare the exact version under the same library mutex as save().
        // Deleted entries cannot be resurrected by an old tab. Competing
        // continuations of a single version cannot overwrite one another.
        if let Origin::Practice(expected) = &origin {
            if !s
                .entries()
                .iter()
                .any(|row| row.entry == *expected && row.line == line)
            {
                return Err(invalid(
                    "原题已删除、更新或路线不同。请重新打开题库。".into(),
                ));
            }
            s.verify_source(expected, checkpoint_limit()).map_err(bad)?;
        }
        let full = describe(&line, &request)?;
        let row = Entry {
            entry: format!("{:032x}", OsRng.gen::<u128>()),
            line,
            board: serde_json::from_value(full["board"].clone()).map_err(|_| unavailable())?,
            oop: full["oop"].as_array().ok_or_else(unavailable)?.len(),
            ip: full["ip"].as_array().ok_or_else(unavailable)?.len(),
            pot: full["pot"].as_u64().ok_or_else(unavailable)?,
            stack: full["stack"].as_u64().ok_or_else(unavailable)?,
            iterations,
            bytes: data.len(),
            mean_gap_pct: result["mean_gap_pct"].as_f64().ok_or_else(unavailable)?,
        };
        let mut first = FlopFile(Vec::new());
        let stored =
            serde_json::to_writer(&mut first, &(&row.entry, &request, result.as_ref())).is_ok();
        let index = if let Some(view) = viewer.filter(|view| stored && view.viewer.matches(&data)) {
            let mut internal = request;
            canonical(&mut internal);
            Some(view.viewer.seek_bytes(&internal).map_err(bad)?)
        } else {
            None
        };
        s.save(
            row.clone(),
            &data,
            stored.then_some(first.0.as_slice()),
            index.as_deref(),
        )
        .map_err(bad)?;
        // Bind later resumes of this job only after durable publication.
        job.lock().map_err(|_| unavailable())?.origin = Origin::Practice(row.entry.clone());
        Ok(Json(json!(row)))
    })
    .await
}

// The front of the exercise is the solver's exact first projection. If the
// JSON would exceed the per-entry cap, keep only the portable checkpoint.
struct FlopFile(Vec<u8>);
impl Write for FlopFile {
    fn write(&mut self, data: &[u8]) -> std::io::Result<usize> {
        if self.0.len().saturating_add(data.len()) > 64 << 20 {
            return Err(std::io::Error::other("flop projection exceeds cache limit"));
        }
        self.0.extend_from_slice(data);
        Ok(data.len())
    }
    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

#[derive(serde::Deserialize)]
#[serde(untagged, deny_unknown_fields)]
pub enum Open {
    Strict {
        entry: String,
        request: Value,
    },
    Saved {
        entry: String,
        line: String,
        runout: Vec<String>,
    },
}

struct Selection {
    row: Entry,
    expected: Option<Value>,
    runout: Vec<String>,
}
impl Open {
    fn report(input: sweep::PracticeSweep) -> Result<(Self, sweep::Report), Failure> {
        let report = sweep::Report::admit(&input.runout, input.path)?;
        Ok((
            Self::Saved {
                entry: input.entry,
                line: input.line,
                runout: input.runout,
            },
            report,
        ))
    }

    fn select(self, s: &storage::Store) -> Result<Selection, Failure> {
        let (row, expected, runout) = match self {
            Self::Strict { entry, mut request } => {
                let row = find(s, &entry)?;
                if !options(&mut request)? {
                    return Err(invalid("需要原始完整范围请求和检查点选项".into()));
                }
                let runout: Vec<String> = request
                    .get("export_runout")
                    .cloned()
                    .and_then(|v| serde_json::from_value(v).ok())
                    .ok_or_else(|| bad("发牌路径无效"))?;
                request["export_runout"] = json!([]);
                (row, Some(request), runout)
            }
            Self::Saved {
                entry,
                line,
                runout,
            } => {
                let row = find(s, &entry)?;
                if row.line != line {
                    return Err(invalid("题库记录与练习路线不一致".into()));
                }
                (row, None, runout)
            }
        };
        checkpoints::validate_line(&runout)?;
        if runout
            .iter()
            .enumerate()
            .any(|(i, c)| row.board.contains(c) || runout[..i].contains(c))
        {
            return Err(bad("公共牌不能重复"));
        }
        Ok(Selection {
            row,
            expected,
            runout,
        })
    }
}

impl Selection {
    fn validate(&self, request: &Value, iterations: usize) -> Result<(), Failure> {
        if self.expected.as_ref().is_some_and(|r| r != request) {
            return Err(invalid("请求与原练习不一致".into()));
        }
        let row = &self.row;
        let full = describe(&row.line, request)?;
        if row.iterations != iterations
            || full["board"] != json!(row.board)
            || full["pot"] != row.pot
            || full["stack"] != row.stack
            || full["oop"].as_array().map(Vec::len) != Some(row.oop)
            || full["ip"].as_array().map(Vec::len) != Some(row.ip)
        {
            return Err(bad("题库索引与原练习不一致"));
        }
        Ok(())
    }
}

fn first_street(s: &storage::Store, selected: &Selection) -> Result<(Value, Value), Failure> {
    let row = &selected.row;
    let data = s
        .flop(&row.entry, checkpoint_limit())
        .map_err(bad)?
        .ok_or_else(|| err(StatusCode::GONE, "该题没有翻牌副本，可读取完整策略"))?;
    let (id, request, mut result): (String, Value, Value) =
        serde_json::from_slice(&data).map_err(|_| bad("翻牌副本格式无效"))?;
    if id != row.entry
        || result["iterations"] != row.iterations
        || result["mean_gap_pct"].as_f64() != Some(row.mean_gap_pct)
        || result["nodes"][0]["board"] != json!(row.board)
        || result["nodes"][0]["pot"] != row.pot
    {
        return Err(bad("翻牌副本与题库记录不一致"));
    }
    selected.validate(&request, row.iterations)?;
    pack::restore_source(
        &id,
        &data,
        &s.archive_hash(&id, checkpoint_limit()).map_err(bad)?,
        &mut result,
    )?;
    Ok((request, result))
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Upgrade {
    entry: String,
    line: String,
}

pub async fn index(Path(id): Path<String>, Input(input): Input<Upgrade>) -> Reply {
    enabled()?;
    let held = acquire_tree(true)?;
    let (data, request, viewer, iterations) = {
        let job = lookup(&id)?;
        let j = job.lock().map_err(|_| unavailable())?;
        if j.status != "done"
            || j.owner.is_some()
            || j.current == 0
            || j.opened_at != Some(j.current)
            || j.current != j.checkpoint_iteration
        {
            return Err(bad("请先打开原存档并等待完整读取结束"));
        }
        (
            j.checkpoint.clone().ok_or_else(|| bad("缺少完整检查点"))?,
            j.display_input.clone().ok_or_else(|| bad("缺少原始请求"))?,
            j.view
                .clone()
                .ok_or_else(|| bad("当前策略不支持按需读取"))?,
            j.current,
        )
    };
    operate(move |s| {
        let _held = held;
        let row = find(s, &input.entry)?;
        if row.line != input.line
            || !viewer.viewer.matches(&data)
            || iterations != row.iterations
            || data.len() != row.bytes
        {
            return Err(bad("检查点与原存档不一致"));
        }
        let selected = Selection {
            row,
            expected: Some(request),
            runout: vec![],
        };
        let (mut internal, _) =
            first_street(s, &selected).map_err(|_| bad("索引升级需要匹配原题的翻牌副本"))?;
        canonical(&mut internal);
        let bytes = viewer.viewer.seek_bytes(&internal).map_err(bad)?;
        s.install_seek(&input.entry, &data, &bytes).map_err(bad)?;
        Ok(Json(json!({"indexed":true,"bytes":bytes.len()})))
    })
    .await
}

// Later projections assign new dense node ids. Match the original DFS ids
// and validate every initial decision, including ranges and action values.
// Never let the selected future card condition an earlier street's EV.
fn preserves_flop(original: &Value, view: &Value) -> bool {
    if [
        "node_count",
        "iterations",
        "oop_ev",
        "ip_ev",
        "gap",
        "mean_gap_pct",
    ]
    .iter()
    .any(|k| original[*k] != view[*k])
    {
        return false;
    }
    let (Some(old), Some(new)) = (original["nodes"].as_array(), view["nodes"].as_array()) else {
        return false;
    };
    let mut flop = new
        .iter()
        .filter(|n| n["board"].as_array().is_some_and(|c| c.len() == 3));
    for a in old {
        let Some(b) = flop.next() else { return false };
        if ["source_id", "actor", "board", "pot", "combos"]
            .iter()
            .any(|k| a[*k] != b[*k])
        {
            return false;
        }
        let (Some(x), Some(y)) = (a["actions"].as_array(), b["actions"].as_array()) else {
            return false;
        };
        if x.len() != y.len()
            || x.iter()
                .zip(y)
                .any(|(l, r)| l["label"] != r["label"] || l["to"] != r["to"])
        {
            return false;
        }
    }
    !old.is_empty() && flop.next().is_none()
}

enum Source {
    Pack,
    Library,
}

struct Indexed {
    source: Source,
    index: Vec<u8>,
    bytes: u64,
    report: Option<sweep::Report>,
}

impl Indexed {
    fn read(
        self,
        mut file: impl std::io::Read + std::io::Seek,
        mut request: Value,
        initial: &Value,
        runout: Vec<String>,
    ) -> Reply {
        // Only an operator-installed, matched exercise may use the larger
        // profile on a standard server. The HTTP body supplies no settings.
        let limits = match self.source {
            Source::Pack => Profile::Workstation,
            Source::Library => profile(),
        };
        let mut internal = request.clone();
        let suits = canonical(&mut internal);
        let cards = suits.to_internal(&runout);
        let read = if let Some(report) = self.report {
            report.validate_prefix(&request, &runout)?;
            let mut read = postflop_solver::sweep_seek(
                &mut file,
                &self.index,
                &internal,
                limits,
                &cards,
                &report.path,
            )
            .map_err(sweep::read_error)?;
            suits.restore(&mut read.result);
            report.finish(
                &sweep::summary(initial),
                &request,
                &runout,
                &mut read.result,
            )?;
            read
        } else {
            let invalid = |reason: String| match self.source {
                Source::Pack => pack::damaged(),
                Source::Library => bad(reason),
            };
            let mut read =
                postflop_solver::project_seek(&mut file, &self.index, &internal, limits, &cards)
                    .map_err(invalid)?;
            suits.restore(&mut read.result);
            if !preserves_flop(initial, &read.result)
                || pack::responses::restore(initial, &mut read.result).is_none()
            {
                return Err(invalid("分支与原题的翻牌策略或 EV 不一致".into()));
            }
            read
        };
        request["save_checkpoint"] = json!(matches!(self.source, Source::Library));
        request["export_runout"] = json!(runout);
        let io = json!({
            "archive_bytes": self.bytes,
            "read_bytes": read.read_bytes,
            "spans": read.spans
        });
        Ok(Json(Value::Object(
            [
                ("request".into(), request),
                ("result".into(), read.result),
                ("io".into(), io),
            ]
            .into_iter()
            .collect(),
        )))
    }
}

pub async fn view(Input(input): Input<Open>) -> Reply {
    library_read(input, None).await
}

pub async fn sweep(
    State(svc): State<Directory>,
    headers: HeaderMap,
    Input(input): Input<sweep::PracticeSweep>,
) -> Reply {
    enabled()?;
    let (input, report) = Open::report(input)?;
    let response = library_read(input, Some(report)).await?;
    svc.auth.recheck(auth::session(&headers))?;
    Ok(response)
}

async fn library_read(input: Open, report: Option<sweep::Report>) -> Reply {
    enabled()?;
    let held = acquire_tree(true)?;
    let (held, runout, request, initial, indexed, file) = operate(move |s| {
        let selected = input.select(s)?;
        if report.is_none() && selected.runout.is_empty() {
            return Err(bad("按需读取时，请选择转牌，或同时选择转牌和河牌"));
        }
        let (index, file) = s
            .seek(&selected.row.entry, checkpoint_limit())
            .map_err(|e| {
                if report.is_some() {
                    sweep::damaged()
                } else {
                    bad(e)
                }
            })?
            .ok_or_else(|| err(StatusCode::GONE, "该题尚无分支索引，可打开完整策略"))?;
        let (request, initial) = first_street(s, &selected).map_err(|e| {
            if report.is_some() {
                sweep::damaged()
            } else if e.0 == StatusCode::GONE {
                bad("分支索引缺少配套的翻牌副本")
            } else {
                e
            }
        })?;
        let indexed = Indexed {
            source: Source::Library,
            index,
            bytes: selected.row.bytes as u64,
            report,
        };
        Ok((held, selected.runout, request, initial, indexed, file))
    })
    .await?;
    // Release the library mutex before doing any expensive traversal. File
    // handles still identify the exact immutable version selected above.
    tokio::task::spawn_blocking(move || {
        let _held = held;
        indexed.read(file, request, &initial, runout)
    })
    .await
    .map_err(|_| unavailable())?
}

pub async fn flop(Input(input): Input<Open>) -> Reply {
    enabled()?;
    static READERS: Semaphore = Semaphore::const_new(2);
    let permit = READERS
        .try_acquire()
        .map_err(|_| err(StatusCode::TOO_MANY_REQUESTS, "正在读取其他练习"))?;
    operate(move |s| {
        let _permit = permit;
        let selected = input.select(s)?;
        if !selected.runout.is_empty() {
            return Err(bad("快速开题只支持翻牌"));
        }
        let (mut request, result) = first_street(s, &selected)?;
        request["save_checkpoint"] = json!(true);
        Ok(Json(Value::Object(
            [("request".into(), request), ("result".into(), result)]
                .into_iter()
                .collect(),
        )))
    })
    .await
}

pub async fn open(Input(input): Input<Open>) -> Result<(StatusCode, Json<Value>), Failure> {
    enabled()?;
    let held = acquire_tree(true)?;
    let (held, data, info, runout, entry) = operate(move |s| {
        let selected = input.select(s)?;
        // A full registry should fail before a multi-GiB read. A damaged
        // archive must not evict existing jobs. Recheck at enqueue while
        // holding the registry lock before publishing the new job.
        {
            let mut plan = REGISTRY.lock().map_err(|_| unavailable())?.clone();
            admit(&mut plan, checkpoint_limit())?;
        }
        let data = s
            .load(&selected.row.entry, checkpoint_limit())
            .map_err(bad)?;
        let info = postflop_solver::checkpoint::open_metadata(&data, profile()).map_err(bad)?;
        selected.validate(&info.request, info.iterations)?;
        let mut internal = info.request.clone();
        canonical(&mut internal);
        if internal != info.input {
            return Err(bad("检查点中的原始请求与规范化输入不匹配"));
        }
        Ok((
            held,
            Bytes::from(data),
            info,
            selected.runout,
            selected.row.entry,
        ))
    })
    .await?;
    let mut request = info.request.clone();
    request["export_runout"] = json!(runout);
    request["save_checkpoint"] = json!(true);
    let id = enqueue(
        info.request,
        None,
        true,
        Some(Restore {
            data,
            iterations: info.iterations,
            origin: Origin::Practice(entry),
        }),
        held,
        Some(runout),
    )?;
    Ok((
        StatusCode::ACCEPTED,
        Json(json!({"id":id,"opened_at":info.iterations,"request":request})),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn spot_identity_includes_cards_money_weights_and_menu() {
        let full = strategy_engine::study(
            "book_ranges",
            &json!({
                "players":6,"sb":1,"bb":2,"ante":0,"buy_in":200,"board":["2c","5d","8s"],
                "history":[{"action":"fold"},{"action":"fold"},{"action":"fold"},
                           {"action":"raise_to","to":5},{"action":"fold"},{"action":"call"}]
            }),
        )
        .unwrap();
        let mut req = json!({
            "large_tree":true,"allow_all_in":false,"max_raises":0,"bets":[50],"raises":[],"export_runout":[],
            "street_menus":[{"street":"flop","bets":[33,75],"raises":[70],"max_raises":1,"allow_all_in":false},
                            {"street":"river","bets":[],"raises":[],"max_raises":0,"allow_all_in":true}]
        });
        for key in ["ip", "oop", "board", "pot", "stack", "min_bet"] {
            req[key] = full[key].clone();
        }
        let line = format!(
            "b2-6-3-5-1-2-200-0-5-0-2c5d8s-{}~m13.33,75.70.1.0!5...0.1",
            full["version"].as_str().unwrap()
        );
        assert_eq!(describe(&line, &req).unwrap(), full);
        for bad_line in [
            "b1-",
            "b2-",
            "b2-9-3-5-",
            "b2--",
            "b2-9999999999999999999999999-",
        ] {
            assert!(describe(bad_line, &req).is_err());
        }
        for changed in [
            line.replace("b2-", "b1-"),
            line.replace("8s", "8c"),
            line.replace("200", "201"),
            line.replace("75", "76"),
            line.replace("3-5", "5-3"),
            line.replace("5-0-2c", "05-0-2c"),
        ] {
            assert!(describe(&changed, &req).is_err());
        }
        for (pointer, replacement) in [
            ("/ip/1/weight", json!(0)),
            ("/oop/0/combo", json!("2c8s")),
            ("/pot", json!(999)),
            ("/street_menus/0/bets", json!([75, 33])),
            ("/street_menus/1/street", json!("flop")),
            ("/export_runout", json!(["7h"])),
        ] {
            let mut edited = req.clone();
            *edited.pointer_mut(pointer).unwrap() = replacement;
            assert!(describe(&line, &edited).is_err());
        }
        for key in ["locks", "exact_actions"] {
            let mut altered = req.clone();
            altered[key] = json!([{}]);
            assert!(describe(&line, &altered).is_err());
        }
        req["ip"].as_array_mut().unwrap().pop();
        assert!(describe(&line, &req).is_err());
    }

    #[test]
    fn mutually_exclusive_open_modes() {
        for value in [
            json!({"entry":"x","request":{},"line":"b2","runout":[]}),
            json!({"entry":"x","line":"b2"}),
            json!({"entry":"x","request":{},"runout":[]}),
        ] {
            assert!(serde_json::from_value::<Open>(value).is_err());
        }
    }
}
