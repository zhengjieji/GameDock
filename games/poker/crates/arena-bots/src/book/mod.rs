//! Compact, immutable 169-class preflop strategy tables. Chip amounts and
//! action permissions always come from the current hand, not the stored grid.
mod condition;
mod reach;
mod responses;
mod schema;
pub use condition::{PreflopLikelihood, ResponseChart};
pub use reach::BookReach;
pub use schema::class;
#[cfg(test)]
mod tests;
use rand::Rng;
use schema::*;
use serde_json::{json, Value};
use std::sync::OnceLock;

const BYTES: &[u8] = include_bytes!("../../models/preflop-v1.rrb");
static BOOK: OnceLock<Result<Book<'static>, String>> = OnceLock::new();

pub struct Book<'a> {
    percentile: &'a [u8],
    dictionary: &'a [u8],
    offsets: &'a [u8],
    stream: &'a [u8],
    version: String,
    unique_blocks: usize,
}

fn word(data: &[u8], i: usize) -> usize {
    u32::from_le_bytes(data[i..i + 4].try_into().unwrap()) as usize
}
fn code(stream: &[u8]) -> usize {
    usize::from(u16::from_le_bytes([stream[1], stream[2]]))
}

impl<'a> Book<'a> {
    /// Validate every referenced block before exposing any lookups. The raw
    /// compressed bytes are borrowed, with no file IO during a decision.
    pub fn load(bytes: &'a [u8]) -> Result<Self, String> {
        if bytes.len() < HEADER
            || bytes.len() > 32_000_000
            || &bytes[..8] != MAGIC
            || word(bytes, 8) != BLOCKS
            || word(bytes, 16) != SAMPLES
        {
            return Err("策略库版本或尺寸不兼容".into());
        }
        let count = word(bytes, 12);
        if !(1..=65535).contains(&count) || bytes.len() < HEADER + CLASSES + count * 5 + 4 * BLOCKS
        {
            return Err("策略库文件不完整".into());
        }
        let sum = checksum(&bytes[HEADER..]);
        if sum.to_le_bytes() != bytes[20..HEADER] {
            return Err("策略库校验失败".into());
        }
        let (percentile, rest) = bytes[HEADER..].split_at(CLASSES);
        let (dictionary, rest) = rest.split_at(count * 5);
        let (offsets, stream) = rest.split_at(BLOCKS * 4);
        if dictionary
            .chunks_exact(5)
            .any(|r| r.iter().map(|&v| usize::from(v)).sum::<usize>() != usize::from(UNITS))
        {
            return Err("策略库含无效概率".into());
        }
        let mut starts = (0..BLOCKS)
            .map(|b| word(offsets, b * 4))
            .collect::<Vec<_>>();
        starts.sort_unstable();
        starts.dedup();
        let mut cursor = 0;
        for &start in &starts {
            if start != cursor {
                return Err("策略库区块不连续".into());
            }
            let mut rows = 0;
            let mut data = stream.get(start..).ok_or("策略库索引越界")?;
            while rows < CLASSES {
                if data.len() < 3 || data[0] == 0 || code(data) >= count {
                    return Err("策略库含无效行".into());
                }
                rows += usize::from(data[0]);
                data = &data[3..];
                cursor += 3;
            }
            if rows != CLASSES {
                return Err("策略库组合数不符".into());
            }
        }
        if cursor != stream.len() {
            return Err("策略库尾部长度不符".into());
        }
        Ok(Self {
            percentile,
            dictionary,
            offsets,
            stream,
            version: format!("rrbook-1-{sum:016x}"),
            unique_blocks: starts.len(),
        })
    }

    fn mix(&self, b: usize, mut hand: usize) -> Mix {
        let mut data = &self.stream[word(self.offsets, b * 4)..];
        while hand >= usize::from(data[0]) {
            hand -= usize::from(data[0]);
            data = &data[3..];
        }
        let offset = 5 * code(data);
        self.dictionary[offset..offset + 5].try_into().unwrap()
    }
    pub fn version(&self) -> &str {
        &self.version
    }
    pub fn metadata(&self) -> Value {
        json!({"version":self.version,"bytes":HEADER+CLASSES+self.dictionary.len()+self.offsets.len()+self.stream.len(),
          "codewords":self.dictionary.len()/5,"samples_per_equity_cell":SAMPLES,
          "unique_blocks":self.unique_blocks,
          "coverage":{"players":[2,3,4,5,6,7,8,9],"positions":44,"rows":BLOCKS*CLASSES,
            "blocks":BLOCKS,"classes":CLASSES,"depths_bb":DEPTHS,"sb_ratios":RATIOS,
            "antes_bb":ANTES,"contexts":CONTEXTS,"frequency_units":UNITS}})
    }
    pub fn lookup(&self, view: &Value, table: bool) -> Result<Value, String> {
        let s = Spot::from_view(view).ok_or("需要当前翻前行动者的可见状态")?;
        let b = s.block();
        let row = |k| {
            s.action_weights(self.mix(b,k)).into_iter().map(|(a,t,w)|{
              json!({"action":a,"to":t,"frequency":f64::from(w)/f64::from(UNITS)})
            }).collect::<Vec<_>>()
        };
        let mut out = self.metadata();
        out["position"] = json!(s.p);
        out["players"] = json!(s.n);
        out["class"] = json!(label(s.h));
        out["top_percentile"] = json!(f64::from(self.percentile[s.h]) / 255.);
        out["context"] = json!(CONTEXTS[s.context]);
        out["projection"] = s.projection();
        out["actions"] = Value::Array(row(s.h));
        if table {
            out["table"] = Value::Array(
                (0..CLASSES)
                    .map(|k| json!({"class":label(k),"actions":row(k)}))
                    .collect(),
            );
        }
        Ok(out)
    }
}

/// The embedded version is validated once per process. Each binary carries its
/// model version and payload checksum, so caches need not rely on mutable paths.
pub fn embedded() -> Result<&'static Book<'static>, String> {
    BOOK.get_or_init(|| Book::load(BYTES))
        .as_ref()
        .map_err(Clone::clone)
}

fn label(id: usize) -> String {
    let (a, b) = (id / 13, id % 13);
    let rank = |i: usize| b"AKQJT98765432"[i] as char;
    let suffix = if a == b {
        ""
    } else if a < b {
        "s"
    } else {
        "o"
    };
    format!("{}{}{}", rank(a.min(b)), rank(a.max(b)), suffix)
}

fn nearest(values: &[f64], actual: f64) -> usize {
    (0..values.len())
        .min_by(|&i, &j| {
            (values[i] - actual)
                .abs()
                .total_cmp(&(values[j] - actual).abs())
        })
        .unwrap()
}

#[derive(Debug)]
struct Spot {
    n: usize,
    p: usize,
    h: usize,
    context: usize,
    depth: usize,
    ratio: usize,
    ante: usize,
    exact: bool,
    actual_depth: f64,
    bb: u64,
    call: u64,
    price: u64,
    pot: u64,
    limpers: usize,
    min: u64,
    max: u64,
    can_jam: bool,
}

struct Market {
    call: u64,
    stack: u64,
    jam: bool,
    high: u64,
    bb: u64,
    equal: usize,
    limpers: usize,
    raises: usize,
    bet: u64,
}
impl Market {
    fn context(self) -> usize {
        let Self {
            call,
            stack,
            jam,
            high,
            bb,
            equal,
            limpers,
            raises,
            bet,
        } = self;
        if call > 0 && (call == stack || jam && high > bb) {
            if equal >= 2 {
                9
            } else {
                8
            }
        } else if high <= bb {
            limpers.min(2)
        } else if raises >= 3 || high >= bb * 16 {
            7
        } else if raises >= 2 || bet > bb || high >= bb * 6 {
            6
        } else if equal > 1 {
            5
        } else if high * 2 <= bb * 5 {
            3
        } else {
            4
        }
    }
}

impl Spot {
    fn projection(&self) -> Value {
        json!({"depth_bb":DEPTHS[self.depth],"sb_ratio":RATIOS[self.ratio],
            "ante_bb":ANTES[self.ante],"exact":self.exact,"actual_depth_bb":self.actual_depth})
    }

    fn block(&self) -> usize {
        index(
            self.n,
            self.p,
            self.depth,
            self.ratio,
            self.ante,
            self.context,
        )
    }
    fn from_view(v: &Value) -> Option<Self> {
        if v["street"] != "preflop" {
            return None;
        }
        let seats = v["seats"].as_array()?;
        let n = seats.len();
        let i = usize::try_from(v["actor"].as_u64()?).ok()?;
        let button = usize::try_from(v["button"].as_u64()?).ok()?;
        if !(2..=9).contains(&n) || button >= n || i >= n {
            return None;
        }
        let p = (i + n - (button + if n == 2 { 0 } else { 3 }) % n) % n;
        let s = &seats[i];
        let legal = &v["legal"];
        let cards = [
            super::parse_card(&s["cards"][0])?,
            super::parse_card(&s["cards"][1])?,
        ];
        if cards[0] == cards[1] {
            return None;
        }
        let h = class(cards);
        let bb = v["bb"].as_u64()?;
        let sb = v["sb"].as_u64()?;
        let forced = v["ante"].as_u64()?;
        let pot = v["pot"].as_u64()?;
        if bb == 0 || sb == 0 || sb > bb || [bb, pot, forced].iter().any(|v| *v >= 1 << 53) {
            return None;
        }
        let bet = s["bet"].as_u64()?;
        let stack = s["stack"].as_u64()?;
        let call = legal["call_add"].as_u64()?;
        if call > stack || stack == 0 || bet.checked_add(stack)? >= 1 << 53 {
            return None;
        }
        let price = bet + call;
        let min = legal["min_raise_to"].as_u64().unwrap_or(0);
        let max = legal["max_raise_to"].as_u64().unwrap_or(0);
        if min > max || max > stack + bet {
            return None;
        }
        let can_jam = legal["all_in"] == true && stack > call;
        let others = || {
            seats
                .iter()
                .enumerate()
                .filter(|(j, t)| *j != i && t["state"] != "folded")
                .map(|(_, s)| s)
        };
        let effective = others()
            .map(|o| o["stack"].as_u64()?.checked_add(o["bet"].as_u64()?))
            .collect::<Option<Vec<_>>>()?
            .into_iter()
            .max()?
            .min(bet + stack);
        let actual_depth = (effective + forced) as f64 / bb as f64;
        let sb_ratio = sb as f64 / bb as f64;
        let ante_bb = forced as f64 / bb as f64;
        let depth = nearest(&DEPTHS, actual_depth);
        let ratio = nearest(&RATIOS, sb_ratio);
        let ante = nearest(&ANTES, ante_bb);
        let exact =
            actual_depth == DEPTHS[depth] && sb_ratio == RATIOS[ratio] && ante_bb == ANTES[ante];
        let mut raises = v["log"]
            .as_array()?
            .iter()
            .filter_map(Value::as_str)
            .filter(|s| s.contains(" raises to "))
            .count();
        // A sampled room hand deliberately drops its text log. Distinct
        // public contributions above the BB still bound raises from below.
        if raises == 0 {
            let mut levels = [0; 9];
            for seat in seats {
                let paid = seat["bet"].as_u64()?;
                if paid > bb && !levels[..raises].contains(&paid) {
                    levels[raises] = paid;
                    raises += 1;
                }
            }
        }
        let high = others().filter_map(|o| o["bet"].as_u64()).max()?;
        let equal = others().filter(|o| o["bet"] == high).count();
        let bb_seat = (button + if n == 2 { 1 } else { 2 }) % n;
        let limpers = seats
            .iter()
            .enumerate()
            .filter(|(j, t)| *j != i && *j != bb_seat && t["state"] != "folded" && t["bet"] == bb)
            .count();
        let jam = others().any(|o| o["state"] == "all_in" && o["bet"] == high);
        let context = Market {
            call,
            stack,
            jam,
            high,
            bb,
            equal,
            limpers,
            raises,
            bet,
        }
        .context();
        Some(Self {
            n,
            p,
            h,
            context,
            depth,
            ratio,
            ante,
            exact,
            actual_depth,
            bb,
            call,
            price,
            pot,
            limpers,
            min,
            max,
            can_jam,
        })
    }

    fn action_weights(&self, mix: Mix) -> Vec<(&'static str, u64, u8)> {
        let mut out: Vec<(&'static str, u64, u8)> = Vec::with_capacity(5);
        self.distribute(mix, |name, to, w| {
            if let Some(a) = out.iter_mut().find(|(n, t, _)| *n == name && *t == to) {
                a.2 += w;
            } else {
                out.push((name, to, w));
            }
        });
        out
    }

    // Shared legal projection for exact sizes and allocation-free priors.
    fn distribute(&self, mix: Mix, mut add: impl FnMut(&'static str, u64, u8)) {
        if self.call > 0 {
            add("fold", 0, mix[0]);
        }
        let passive = if self.call == 0 { "check" } else { "call" };
        add(passive, 0, mix[1] + if self.call == 0 { mix[0] } else { 0 });
        let targets = if self.context < 3 {
            let count = self.limpers as u64;
            [
                (self.bb * (9 + 3 * count) + 2) / 4,
                (self.bb * (13 + 5 * count) + 2) / 4,
            ]
        } else {
            [65, 110].map(|pct| self.price + ((self.pot + self.call) * pct + 50) / 100)
        };
        for (target, weight) in targets.into_iter().zip([mix[2], mix[3]]) {
            let target = target.max(self.min);
            if self.min > 0 && target < self.max {
                add("raise_to", target, weight);
            } else if self.can_jam {
                add("all_in", 0, weight);
            } else {
                add(passive, 0, weight);
            }
        }
        if self.can_jam {
            add("all_in", 0, mix[4]);
        } else {
            add(passive, 0, mix[4]);
        }
    }
}

pub(super) fn choose(view: &Value, rng: &mut impl Rng) -> Option<(String, u64)> {
    let model = embedded().ok()?;
    if view["street"] != "preflop" {
        return responses::postflop(view, model.percentile, rng);
    }
    let s = Spot::from_view(view)?;
    let mut draw = rng.gen_range(0..UNITS);
    for (name, to, w) in s.action_weights(model.mix(s.block(), s.h)) {
        if draw < w {
            return Some((name.into(), to));
        }
        draw -= w;
    }
    None
}
