//! Compiled numeric vectors for the immutable curriculum. Combo names,
//! action labels and input ranges live only in the original projection.
//! Never combine a different solve with a line that happens to have the
//! same board. RRSI v1 by itself has no flop response values.
use super::*;

const ASSET: &[u8] = include_bytes!("responses.bin");
const SHA: &str = "c6137a515240399a8cba69d8609dd7f363456b1eaaf7181453dfd5fd57b8e26c";

pub(super) struct Vectors {
    source: [u8; 32],
    pub archive: [u8; 32],
    body: &'static [u8],
}

pub(super) fn attach(lessons: &mut [Lesson]) -> Option<()> {
    if digest(ASSET) != SHA {
        return None;
    }
    let mut remaining = ASSET.strip_prefix(b"RRBR\x01\r\n\x1a")?;
    for row in lessons {
        let (head, rest) = remaining.split_at_checked(100)?;
        if Sha256::digest(row.data)[..] != head[..32] {
            return None;
        }
        let bytes = u32::from_le_bytes(head[96..100].try_into().ok()?) as usize;
        let (body, next) = rest.split_at_checked(bytes)?;
        row.vectors = Some(Vectors {
            source: head[32..64].try_into().ok()?,
            archive: head[64..96].try_into().ok()?,
            body,
        });
        remaining = next;
    }
    remaining.is_empty().then_some(())
}

impl Vectors {
    pub(super) fn matches_source(&self, raw: &[u8], archive: &[u8; 32]) -> bool {
        self.archive == *archive && Sha256::digest(raw)[..] == self.source
    }

    pub(super) fn decode(&self, initial: &Value) -> Option<Value> {
        let mut bytes = self.body.chunks_exact(8);
        if !bytes.remainder().is_empty() {
            return None;
        }
        let mut number = || {
            let v = f64::from_le_bytes(bytes.next()?.try_into().ok()?);
            serde_json::Number::from_f64(v).map(Value::Number)
        };
        let mut quality = serde_json::Map::new();
        for n in initial["nodes"].as_array()? {
            let k = n["actions"].as_array()?.len();
            let (oop, ip) = (number()?, number()?);
            let mut rows = Vec::new();
            for c in n["combos"].as_array()? {
                if c["reach"].as_f64()? == 0. {
                    rows.push(Value::Null);
                    continue;
                }
                let mut row = Vec::with_capacity(k + 2);
                row.push(c["combo"].clone());
                for _ in 0..=k {
                    row.push(number()?);
                }
                rows.push(Value::Array(row));
            }
            let mut info = json!({"actor":n["actor"],"board":n["board"],
                "source_id":n["source_id"],"oop_gain":oop,"ip_gain":ip});
            info["rows"] = Value::Array(rows);
            quality.insert(n["id"].as_u64()?.to_string(), info);
        }
        bytes.next().is_none().then_some(Value::Object(quality))
    }
}

// A later projection has new dense ids. Match by the stable DFS number
// after the caller has checked the entire starting policy and every EV.
pub(in crate::jobs::practice) fn restore(initial: &Value, view: &mut Value) -> Option<()> {
    let Some(saved) = initial.get("flop_quality") else {
        return Some(());
    };
    let saved = saved.as_object()?;
    let mut mapped = serde_json::Map::new();
    let new = view["nodes"]
        .as_array()?
        .iter()
        .filter(|n| n["board"].as_array().is_some_and(|b| b.len() == 3));
    for (a, b) in initial["nodes"].as_array()?.iter().zip(new) {
        let entry = saved.get(&a["id"].as_u64()?.to_string())?;
        if entry["source_id"] != b["source_id"]
            || entry["board"] != b["board"]
            || entry["actor"] != b["actor"]
        {
            return None;
        }
        mapped.insert(b["id"].as_u64()?.to_string(), entry.clone());
    }
    if saved.is_empty() || mapped.len() != saved.len() {
        return None;
    }
    if let Some(actual) = view.get("flop_quality") {
        return (actual.as_object()? == &mapped).then_some(());
    }
    view["flop_quality"] = Value::Object(mapped);
    Some(())
}
