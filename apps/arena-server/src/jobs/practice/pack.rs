//! Read-only flop projections. Preserve the original IDs, weights and menus
//! from each solve. Only later streets require the optional public archive.
use super::*;
use sha2::{Digest, Sha256};
pub(super) mod responses;
mod streets;
pub use streets::{install_streets, pack_sweep, pack_view};

const FLOPS: &[u8] = include_bytes!("pack/flops.bin");
const MANIFEST: &[u8] = include_bytes!("pack/manifest.json");
const INDEX_SHA256: &str = "79e5a640456f4a7facc51e37cea8470878cbd1c0247573e673ac82b3d3cbf99a";
const PAIRED: &[u8] = include_bytes!("pack/pairs.bin");
const PAIR_INDEX: &[u8] = include_bytes!("pack/pairs.json");
const PAIR_SHA256: &str = "c5c29e3293bacc002c6e716bd43f260fa1721a27657668860fdc5a4587b1071f";

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct Lesson {
    info: Entry,
    spots: Vec<Spot>,
    sha256: String,
    #[serde(skip)]
    data: &'static [u8],
    #[serde(skip)]
    vectors: Option<responses::Vectors>,
}

#[derive(serde::Deserialize, serde::Serialize)]
#[serde(deny_unknown_fields)]
struct Spot {
    id: usize,
    actor: String,
    path: Vec<String>,
    combos: usize,
}

pub(super) fn damaged() -> Failure {
    err(StatusCode::INTERNAL_SERVER_ERROR, "内置翻牌题库校验失败")
}

fn digest(data: &[u8]) -> String {
    format!("{:x}", Sha256::digest(data))
}

fn load_pack(index: &[u8], hash: &str, mut bytes: &'static [u8]) -> Option<Vec<Lesson>> {
    if digest(index) != hash {
        return None;
    }
    let mut rows: Vec<Lesson> = serde_json::from_slice(index).ok()?;
    for row in &mut rows {
        let (flop, rest) = bytes.split_at_checked(row.info.bytes)?;
        if flop.is_empty() {
            return None;
        }
        row.data = flop;
        bytes = rest;
    }
    bytes.is_empty().then_some(rows)
}

fn catalog() -> Result<&'static [Lesson], Failure> {
    static INDEX: LazyLock<Option<Vec<Lesson>>> = LazyLock::new(|| {
        let mut rows = load_pack(MANIFEST, INDEX_SHA256, FLOPS)?;
        rows.extend(load_pack(PAIR_INDEX, PAIR_SHA256, PAIRED)?);
        responses::attach(&mut rows)?;
        let mut ids = std::collections::HashSet::new();
        let mut lines = std::collections::HashSet::new();
        if !rows
            .iter()
            .all(|r| ids.insert(&r.info.entry) && lines.insert(&r.info.line))
        {
            return None;
        }
        Some(rows)
    });
    INDEX.as_deref().ok_or_else(damaged)
}

pub async fn pack_list() -> Reply {
    let entries = catalog()?
        .iter()
        .map(|row| {
            let mut info = json!(row.info);
            info["source"] = json!("pack");
            info["spots"] = json!(row.spots);
            if let Some(size) = streets::bytes(&row.info.entry) {
                info["street_bytes"] = json!(size);
            }
            info
        })
        .collect::<Vec<_>>();
    Ok(Json(json!({"enabled":true,"entries":entries})))
}

// Only use the submitted ID as a lookup key. Both the offset and the length
// come from the included manifest, never from a filename or request fields.
fn select(input: Open) -> Result<(&'static Lesson, &'static [u8]), Failure> {
    let Open::Saved {
        entry,
        line,
        runout,
    } = input
    else {
        return Err(bad("内置练习只接受题目编号、路线和空发牌列表"));
    };
    for row in catalog()? {
        if row.info.entry == entry {
            if row.info.line != line {
                return Err(invalid("题库记录与练习路线不一致".into()));
            }
            if !runout.is_empty() {
                return Err(bad("内置练习只提供翻牌决策"));
            }
            return Ok((row, row.data));
        }
    }
    Err(err(StatusCode::NOT_FOUND, "找不到这条内置练习"))
}

fn projection(row: &Lesson, data: &[u8]) -> Reply {
    if digest(data) != row.sha256 {
        return Err(damaged());
    }
    let (id, mut request, mut result): (String, Value, Value) =
        serde_json::from_slice(data).map_err(|_| damaged())?;
    if id != row.info.entry || !request.is_object() || !result.is_object() {
        return Err(damaged());
    }
    request["save_checkpoint"] = json!(false);
    result["flop_quality"] = row
        .vectors
        .as_ref()
        .and_then(|v| v.decode(&result))
        .ok_or_else(damaged)?;
    Ok(Json(Value::Object(
        [("request".into(), request), ("result".into(), result)]
            .into_iter()
            .collect(),
    )))
}

// An imported library can supply the same full historical exercises as
// the public pack, or its own solves. Only reuse exact source matches.
pub(super) fn restore_source(
    id: &str,
    raw: &[u8],
    hash: &[u8; 32],
    result: &mut Value,
) -> Result<(), Failure> {
    if result.get("flop_quality").is_some() {
        return Ok(());
    }
    if let Some(v) = catalog()?
        .iter()
        .find(|r| r.info.entry == id)
        .and_then(|r| r.vectors.as_ref())
        .filter(|v| v.matches_source(raw, hash))
    {
        result["flop_quality"] = v.decode(result).ok_or_else(damaged)?;
    }
    Ok(())
}

pub async fn pack_flop(Input(input): Input<Open>) -> Reply {
    let (row, data) = select(input)?;
    // The browser checks two flops at a time. A second account or a new
    // filter after cancellation should not fail while those parses finish.
    static SLOTS: Semaphore = Semaphore::const_new(16);
    static READERS: Semaphore = Semaphore::const_new(2);
    let slot = SLOTS
        .try_acquire()
        .map_err(|_| err(StatusCode::TOO_MANY_REQUESTS, "正在读取其他练习"))?;
    let reader = READERS.acquire().await.map_err(|_| unavailable())?;
    tokio::task::spawn_blocking(move || {
        let _permits = (slot, reader);
        projection(row, data)
    })
    .await
    .map_err(|_| damaged())?
}

#[cfg(test)]
mod tests {
    use super::*;

    fn open(row: &Entry) -> Open {
        Open::Saved {
            entry: row.entry.clone(),
            line: row.line.clone(),
            runout: vec![],
        }
    }

    #[tokio::test]
    async fn all_pack_spots_address_the_original_flop_decisions() {
        let Json(list) = pack_list().await.unwrap();
        let entries = list["entries"].as_array().unwrap();
        assert_eq!(list["enabled"], true);
        assert_eq!(entries.len(), 120);
        assert_eq!(entries.len(), catalog().unwrap().len());
        let mut spots = 0;
        let mut hands = 0;
        for (k, (summary, row)) in entries.iter().zip(catalog().unwrap()).enumerate() {
            if k == 40 {
                assert_eq!((spots, hands), (238, 39686));
            }
            let info = &row.info;
            assert_eq!(summary["entry"], info.entry);
            assert_eq!(summary["source"], "pack");
            let (_, raw) = select(open(info)).unwrap();
            assert_eq!(summary["bytes"], raw.len());
            let Json(mut answer) = pack_flop(Input(open(info))).await.unwrap();
            let (_, mut original, result): (String, Value, Value) =
                serde_json::from_slice(raw).unwrap();
            original["save_checkpoint"] = json!(false);
            assert_eq!(answer["request"], original);
            let response = answer["result"]
                .as_object_mut()
                .unwrap()
                .remove("flop_quality")
                .unwrap();
            assert_eq!(response.as_object().unwrap().len(), row.spots.len());
            assert!(
                (response["0"]["oop_gain"].as_f64().unwrap()
                    + response["0"]["ip_gain"].as_f64().unwrap()
                    - result["gap"].as_f64().unwrap())
                .abs()
                    < 1e-7
            );
            assert_eq!(answer["result"], result);
            assert_eq!(original["board"], json!(info.board));
            assert_eq!(original["pot"], info.pot);
            assert_eq!(original["stack"], info.stack);
            assert_eq!(result["iterations"], info.iterations);
            assert_eq!(result["mean_gap_pct"], info.mean_gap_pct);
            let nodes = result["nodes"].as_array().unwrap();
            assert_eq!(nodes.len(), row.spots.len());
            for (id, spot) in row.spots.iter().enumerate() {
                let mut node = &nodes[0];
                for label in &spot.path {
                    let action = node["actions"]
                        .as_array()
                        .unwrap()
                        .iter()
                        .find(|a| a["label"] == *label)
                        .unwrap();
                    node = &nodes[action["child"].as_u64().unwrap() as usize];
                }
                assert_eq!(node["id"], id);
                assert_eq!(spot.id, id);
                assert_eq!(node["actor"], spot.actor);
                let live = node["combos"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .filter(|c| c["reach"].as_f64().unwrap() > 0.)
                    .count();
                assert_eq!(live, spot.combos);
                spots += 1;
                hands += live;
            }
        }
        assert_eq!((spots, hands), (798, 169238));
    }

    #[test]
    fn two_separate_full_range_solutions_for_each_new_flop() {
        assert!(load_pack(MANIFEST, PAIR_SHA256, FLOPS).is_none());
        assert!(load_pack(PAIR_INDEX, PAIR_SHA256, &PAIRED[1..]).is_none());
        assert!(load_pack(PAIR_INDEX, PAIR_SHA256, FLOPS).is_none());
        let rows = catalog().unwrap();
        let mut boards = std::collections::HashSet::new();
        for (deep, short) in rows[40..80].iter().zip(&rows[80..]) {
            assert_eq!(deep.info.board, short.info.board);
            assert!(boards.insert(&deep.info.board));
            assert!(deep.info.line.starts_with("b2-6-1-3-5-10-1000-0-25-83-"));
            assert!(short.info.line.starts_with("b2-9-4-6-10-20-400-2-40-116-"));
            assert!(deep.info.mean_gap_pct <= 0.1 && short.info.mean_gap_pct <= 0.1);
            assert_eq!(
                projection(deep, short.data).unwrap_err().0,
                StatusCode::INTERNAL_SERVER_ERROR
            );
        }
    }

    #[tokio::test]
    async fn reject_other_origins_or_corrupted_projections() {
        let row = &catalog().unwrap()[0];
        let info = &row.info;
        let mut wrong = info.clone();
        wrong.line.push('!');
        let mut missing = info.clone();
        missing.entry = "../practice.rri".into();
        let turn = Open::Saved {
            entry: info.entry.clone(),
            line: info.line.clone(),
            runout: vec!["As".into()],
        };
        let strict = Open::Strict {
            entry: info.entry.clone(),
            request: json!({"save_checkpoint":true}),
        };
        for (input, status) in [
            (open(&wrong), StatusCode::CONFLICT),
            (open(&missing), StatusCode::NOT_FOUND),
            (turn, StatusCode::UNPROCESSABLE_ENTITY),
            (strict, StatusCode::UNPROCESSABLE_ENTITY),
        ] {
            assert_eq!(pack_flop(Input(input)).await.unwrap_err().0, status);
        }
        let (_, other) = select(open(&catalog().unwrap()[1].info)).unwrap();
        for data in [&[][..], other] {
            assert_eq!(
                projection(row, data).unwrap_err().0,
                StatusCode::INTERNAL_SERVER_ERROR
            );
        }
    }
}
