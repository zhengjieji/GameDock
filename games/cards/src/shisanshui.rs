//! Chinese poker. All comparisons use the same value, including foul checks.
//! A front row cannot score a straight or flush in ordinary play.
use crate::{selected, Result, Rules};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::cmp::Ordering;
type Rows = [Vec<u8>; 3];
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, PartialOrd, Ord)]
struct Strength(u8, [u8; 5]);
impl Strength {
    fn label(self) -> &'static str {
        [
            "高牌",
            "一对",
            "两对",
            "三条",
            "顺子",
            "同花",
            "葫芦",
            "四条",
            "同花顺",
        ][self.0 as usize]
    }
    fn points(self, row: usize) -> i32 {
        match (row, self.0) {
            (0, 3) => 3,
            (1, 6) => 2,
            (1, 7) => 8,
            (1, 8) => 10,
            (2, 7) => 4,
            (2, 8) => 5,
            _ => 1,
        }
    }
    // Approximate showdown probabilities by row. Reward royalties, but also
    // avoid sacrificing two strong rows to concentrate all strength in one.
    fn chance(self, row: usize) -> f64 {
        let r = f64::from(self.1[0]) / 14.;
        let k = f64::from(self.1[1]) / 14.;
        match (row, self.0) {
            (0, 0) => 0.24 * r.powi(6) + 0.08 * k,
            (0, 1) => 0.28 + 0.64 * r,
            (0, 3) => 0.96 + 0.04 * r,
            (1, 0) => 0.03 * r,
            (1, 1) => 0.04 + 0.28 * r,
            (1, 2) => 0.31 + 0.28 * r + 0.06 * k,
            (1, 3) => 0.63 + 0.12 * r,
            (1, 4) => 0.74 + 0.12 * r,
            (1, 5) => 0.85 + 0.09 * r,
            (1, 6) => 0.93 + 0.055 * r,
            (1, 7) => 0.985 + 0.01 * r,
            (2, 0) => 0.005 * r,
            (2, 1) => 0.029 * r,
            (2, 2) => 0.035 + 0.095 * r,
            (2, 3) => 0.14 + 0.095 * r,
            (2, 4) => 0.24 + 0.23 * r,
            (2, 5) => 0.44 + 0.22 * r + 0.07 * k,
            (2, 6) => 0.72 + 0.19 * r,
            (2, 7) => 0.91 + 0.06 * r,
            _ => 0.98 + 0.02 * r,
        }
    }
}
#[derive(Clone, Copy, Default)]
struct Group {
    value: Strength,
    flush: bool,
    straight: bool,
}
fn group(cards: &[u8]) -> Group {
    let mut freq = [0u8; 15];
    for &card in cards {
        freq[(card / 4 + 2) as usize] += 1;
    }
    let flush = cards.iter().all(|&c| c % 4 == cards[0] % 4);
    let mut key = [0; 5];
    let mut reps = [0; 5];
    let mut len = 0;
    for n in (1..=4).rev() {
        for r in (2..=14).rev() {
            if freq[r] == n {
                key[len] = r as u8;
                reps[len] = n;
                len += 1;
            }
        }
    }
    let wheel = key[0] == 14 && key[1] == cards.len() as u8 && key[len - 1] == 2;
    let straight = len == cards.len() && (key[0] - key[len - 1] == len as u8 - 1 || wheel);
    let cat = match (reps[0], reps[1], cards.len() == 5, flush, straight) {
        (_, _, true, true, true) => 8,
        (4, _, _, _, _) => 7,
        (3, 2, _, _, _) => 6,
        (_, _, true, true, _) => 5,
        (_, _, true, _, true) => 4,
        (3, _, _, _, _) => 3,
        (2, 2, _, _, _) => 2,
        (2, _, _, _, _) => 1,
        _ => 0,
    };
    if cat == 4 || cat == 8 {
        key = [if wheel { 5 } else { key[0] }, 0, 0, 0, 0];
    }
    Group {
        value: Strength(cat, key),
        flush,
        straight,
    }
}
fn values(rows: &Rows) -> [Strength; 3] {
    rows.each_ref().map(|r| group(r).value)
}
fn validate(hand: &[u8], rows: &Rows) -> Result<()> {
    if rows.each_ref().map(Vec::len) != [3, 5, 5] {
        return Err("头墩放 3 张，中墩和尾墩各放 5 张");
    }
    selected(hand, &rows.concat())?;
    let [a, b, c] = values(rows);
    if a > b {
        return Err("倒水了，头墩不能大于中墩");
    }
    if b > c {
        return Err("倒水了，中墩不能大于尾墩");
    }
    Ok(())
}
#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Debug, Serialize, Deserialize)]
enum Special {
    ThreeStraight,
    ThreeFlush,
    SixPairs,
    FullPairs,
    FourTriples,
    Color,
    Low,
    High,
    Quads,
    StraightFlushes,
    Royals,
    Dragon,
    Pure,
}
impl Special {
    fn name(self) -> &'static str {
        [
            "三顺子",
            "三同花",
            "六对半",
            "五对三条",
            "四套三条",
            "凑一色",
            "全小",
            "全大",
            "三分天下",
            "三同花顺",
            "十二皇族",
            "一条龙",
            "至尊青龙",
        ][self as usize]
    }
    fn value(self) -> i32 {
        [3, 3, 4, 6, 8, 10, 10, 10, 20, 20, 24, 26, 52][self as usize]
    }
}
fn natural(hand: &[u8]) -> Option<Special> {
    use Special::*;
    let mut ranks = [0u8; 13];
    for &c in hand {
        ranks[(c / 4) as usize] += 1;
    }
    let n = |v| ranks.iter().filter(|&&m| m == v).count();
    Some(if n(1) == 13 {
        if hand.iter().all(|&c| c % 4 == hand[0] % 4) {
            Pure
        } else {
            Dragon
        }
    } else if hand.iter().filter(|&&c| c / 4 >= 9).count() >= 12 {
        Royals
    } else if n(4) == 3 {
        Quads
    } else if hand.iter().all(|&c| c / 4 >= 6) {
        High
    } else if hand.iter().all(|&c| c / 4 < 6) {
        Low
    } else if hand.iter().all(|&c| c % 2 == hand[0] % 2) {
        Color
    } else if n(3) + n(4) == 4 {
        FourTriples
    } else if n(3) == 1 && n(2) + 2 * n(4) == 5 {
        FullPairs
    } else if n(2) + 2 * n(4) == 6 {
        SixPairs
    } else {
        return None;
    })
}
fn rating(v: [Strength; 3], shooting: bool) -> f64 {
    let mut win = 1.;
    let mut lose = 1.;
    let mut score = 0.;
    let mut sweep = 0;
    for (r, g) in v.iter().enumerate() {
        let p = g.chance(r);
        win *= p;
        lose *= 1. - p;
        sweep += g.points(r);
        score += p * (g.points(r) + 1) as f64 - 1.;
    }
    if shooting {
        score += win * sweep as f64 - 3. * lose;
    }
    score
}
fn subset(hand: &[u8], mask: usize) -> Vec<u8> {
    hand.iter()
        .enumerate()
        .filter(|(i, _)| mask & (1 << i) != 0)
        .map(|(_, c)| *c)
        .collect()
}
#[derive(Clone, Serialize, Deserialize)]
struct Options {
    choices: Vec<Rows>,
    special: Option<Special>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    special_rows: Option<Rows>,
}
// There are C(13,5) C(8,5) = 72,072 partitions. Cache each distinct row
// and retain different strategic options rather than duplicate suit swaps.
fn analyse(hand: &[u8], rules: Rules) -> Options {
    const ALL: usize = (1 << 13) - 1;
    let mut groups = vec![Group::default(); ALL + 1];
    let mut fives = vec![];
    for (mask, g) in groups.iter_mut().enumerate() {
        let n = mask.count_ones();
        if n == 3 || n == 5 {
            *g = group(&subset(hand, mask));
        }
        if n == 5 {
            fives.push(mask);
        }
    }
    let mut frontier = Vec::<([Strength; 3], [usize; 3])>::new();
    let covers =
        |a: &[Strength; 3], b: &[Strength; 3]| a[0] >= b[0] && a[1] >= b[1] && a[2] >= b[2];
    let mut special = rules.special.then(|| natural(hand)).flatten();
    let mut witness = None;
    for &back in &fives {
        let rest = ALL ^ back;
        let mut mid = rest;
        while mid != 0 {
            mid = (mid - 1) & rest;
            if mid.count_ones() != 5 {
                continue;
            }
            let front = rest ^ mid;
            let masks = [front, mid, back];
            let g = masks.map(|i| groups[i]);
            // Keep the actual split proving each three-row declaration.
            // The highest-rated ordinary layout may use different cards.
            if rules.special && g[1].value <= g[2].value {
                let straight = g.iter().all(|r| r.straight);
                let flush = g.iter().all(|r| r.flush);
                let found = match (straight, flush) {
                    (true, true) => Some(Special::StraightFlushes),
                    (true, false) => Some(Special::ThreeStraight),
                    (false, true) => Some(Special::ThreeFlush),
                    _ => None,
                };
                if found > special {
                    special = found;
                    witness = Some(masks);
                }
            }
            let v = g.map(|r| r.value);
            if v[0] > v[1] || v[1] > v[2] {
                continue;
            }
            // Giving up a kicker is pointless unless it strengthens another row.
            // Compare exact strengths before applying the approximate model.
            if frontier.iter().any(|(other, _)| covers(other, &v)) {
                continue;
            }
            frontier.retain(|(other, _)| !covers(&v, other));
            frontier.push((v, masks));
        }
    }
    // Start with the highest overall rating. Prefer alternatives that
    // improve a different row before offering variations on the same plan.
    frontier.sort_by(|(a, _), (b, _)| {
        rating(*b, rules.shooting).total_cmp(&rating(*a, rules.shooting))
    });
    let base = frontier[0].0;
    let mut improved = [false; 3];
    let mut chosen = vec![0];
    for (i, (v, _)) in frontier.iter().enumerate().skip(1) {
        // Do not give up a whole point just to show a different shape.
        if rating(base, rules.shooting) - rating(*v, rules.shooting) > 1. {
            break;
        }
        if (0..3).any(|r| !improved[r] && v[r] > base[r]) {
            chosen.push(i);
            for r in 0..3 {
                improved[r] |= v[r] > base[r];
            }
        }
    }
    for i in 1..frontier.len() {
        if chosen.len() == 4 {
            break;
        }
        if !chosen.contains(&i) {
            chosen.push(i);
        }
    }
    chosen.sort_unstable();
    Options {
        choices: chosen
            .into_iter()
            .map(|i| frontier[i].1.map(|mask| subset(hand, mask)))
            .collect(),
        special,
        special_rows: witness.map(|m| m.map(|mask| subset(hand, mask))),
    }
}

#[derive(Clone, Serialize, Deserialize)]
struct Layout {
    rows: Rows,
    special: Option<Special>,
}
impl Layout {
    fn labels(&self) -> [&'static str; 3] {
        let mut labels = values(&self.rows).map(Strength::label);
        labels[0] = match self.special {
            Some(Special::ThreeStraight) => "顺子",
            Some(Special::ThreeFlush) => "同花",
            Some(Special::StraightFlushes) => "同花顺",
            _ => labels[0],
        };
        labels
    }
}
#[derive(Debug, Serialize, Deserialize, Clone)]
struct Match {
    a: usize,
    b: usize,
    points: [i32; 3],
    factor: i32,
    total: i32,
    special: bool,
}
fn compare(a: usize, b: usize, x: &Layout, y: &Layout, shooting: bool) -> Match {
    let mut m = Match {
        a,
        b,
        points: [0; 3],
        factor: 1,
        total: 0,
        special: false,
    };
    if x.special.is_some() || y.special.is_some() {
        m.special = true;
        m.total = match x.special.cmp(&y.special) {
            Ordering::Equal => 0,
            Ordering::Greater => x.special.unwrap().value(),
            Ordering::Less => -y.special.unwrap().value(),
        };
    } else {
        let left = values(&x.rows);
        let right = values(&y.rows);
        m.points = std::array::from_fn(|i| match left[i].cmp(&right[i]) {
            Ordering::Equal => 0,
            Ordering::Greater => left[i].points(i),
            Ordering::Less => -right[i].points(i),
        });
        if shooting && (m.points.iter().all(|&p| p > 0) || m.points.iter().all(|&p| p < 0)) {
            m.factor = 2;
        }
        m.total = m.points.iter().sum::<i32>() * m.factor;
    }
    m
}
fn settle(layouts: &[&Layout], shooting: bool) -> (Vec<i32>, Vec<Match>) {
    let mut points = vec![0; layouts.len()];
    let mut shots = vec![0; layouts.len()];
    let mut matches = vec![];
    for (a, x) in layouts.iter().enumerate() {
        for (b, y) in layouts.iter().enumerate().skip(a + 1) {
            let m = compare(a, b, x, y, shooting);
            if m.factor == 2 {
                shots[if m.total > 0 { a } else { b }] += 1;
            }
            matches.push(m);
        }
    }
    for m in &mut matches {
        if shots[m.a] == 3 || shots[m.b] == 3 {
            m.factor = 4;
            m.total *= 2;
        }
        points[m.a] += m.total;
        points[m.b] -= m.total;
    }
    (points, matches)
}
#[derive(Clone, Serialize, Deserialize)]
pub struct Deal {
    hands: Vec<Vec<u8>>,
    options: Vec<Options>,
    layouts: Vec<Option<Layout>>,
    rules: Rules,
}
impl Deal {
    pub(crate) fn new(deck: &[u8], seats: usize, rules: Rules) -> Self {
        let hands: Vec<_> = deck
            .chunks_exact(13)
            .take(seats)
            .map(|c| {
                let mut h = c.to_vec();
                h.sort_unstable_by(|a, b| b.cmp(a));
                h
            })
            .collect();
        let options = hands.iter().map(|h| analyse(h, rules)).collect();
        Self {
            hands,
            options,
            layouts: vec![None; seats],
            rules,
        }
    }
    pub(crate) fn pending(&self, s: usize) -> bool {
        matches!(self.layouts.get(s), Some(None))
    }
    pub(crate) fn play(&mut self, s: usize, action: &Value) -> Result<()> {
        let layout = if action["special"] == true {
            let special = self.options[s].special.ok_or("当前不能报特殊牌型")?;
            let rows = match special {
                Special::ThreeStraight | Special::ThreeFlush | Special::StraightFlushes => {
                    // Older snapshots contain the declaration but not its split.
                    self.options[s]
                        .special_rows
                        .clone()
                        .or_else(|| analyse(&self.hands[s], self.rules).special_rows)
                        .ok_or("这手牌无法组成所报的特殊牌型")?
                }
                _ => self.options[s].choices[0].clone(),
            };
            Layout {
                special: Some(special),
                rows,
            }
        } else {
            let rows: Rows =
                serde_json::from_value(action["rows"].clone()).map_err(|_| "请摆好三墩牌")?;
            validate(&self.hands[s], &rows)?;
            Layout {
                rows,
                special: None,
            }
        };
        self.layouts[s] = Some(layout);
        Ok(())
    }
    pub(crate) fn action(&self, s: usize) -> Value {
        let o = &self.options[s];
        let rows = &o.choices[0];
        if o.special
            .is_some_and(|v| v.value() as f64 >= rating(values(rows), self.rules.shooting))
        {
            json!({"special":true})
        } else {
            json!({"rows":rows})
        }
    }
    fn end(&self) -> Option<(Vec<i32>, Vec<Match>)> {
        let layouts: Vec<_> = self
            .layouts
            .iter()
            .map(Option::as_ref)
            .collect::<Option<_>>()?;
        Some(settle(&layouts, self.rules.shooting))
    }
    pub(crate) fn scores(&self) -> Option<Vec<i32>> {
        Some(self.end()?.0)
    }
    pub(crate) fn view(&self, s: usize) -> Value {
        if s >= self.hands.len() {
            return Value::Null;
        }
        let mut v =
            json!({"submitted":self.layouts.iter().map(Option::is_some).collect::<Vec<_>>()});
        if let Some((_, matches)) = self.end() {
            v["matches"] = json!(matches);
            v["layouts"] = Value::Array(self.layouts.iter().flatten().map(|l| {
                json!({"rows":l.rows,"labels":l.labels(),"special":l.special.map(Special::name)})
            }).collect());
        } else {
            v["hand"] = json!(self.hands[s]);
            v["choices"] = json!(self.options[s].choices);
            v["special"] = json!(self.options[s].special.map(Special::name));
            if let Some(rows) = &self.options[s].special_rows {
                v["special_rows"] = json!(rows);
            }
            v["mine"] = json!(self.layouts[s].as_ref().map(|l| &l.rows));
            if let Some(layout) = &self.layouts[s] {
                v["labels"] = json!(layout.labels());
            }
            v["declared"] = json!(self.layouts[s]
                .as_ref()
                .is_some_and(|l| l.special.is_some()));
        }
        v
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn compare_rows() {
        assert!(group(&[48, 1, 6, 11, 13]).value < group(&[0, 5, 10, 15, 16]).value);
        assert!(group(&[48, 49, 46]).value > group(&[48, 49, 40, 39, 21]).value);
        assert_eq!(group(&[48, 0, 4]).value.0, 0);
        assert_eq!(group(&[4, 8, 12, 16, 20]).value.0, 8);
        assert_eq!(group(&[4, 5, 6, 20, 21]).value.0, 6);
        assert!(group(&[8, 9, 16, 17, 48]).value > group(&[8, 9, 16, 17, 44]).value);
    }
    #[test]
    fn ordinary_suggestions_trade_off_real_strength_and_include_kickers() {
        // A kicker moved from the front to the middle can change both rows
        // even if neither category changes.
        let hand = [50, 40, 35, 31, 28, 8, 3, 1, 22, 21, 15, 14, 4];
        let options = analyse(&hand, Rules::default());
        assert_eq!(options.choices.len(), 4);
        let legal = options.choices.iter().map(values).collect::<Vec<_>>();
        for layout in &options.choices {
            validate(&hand, layout).unwrap();
        }
        for (i, a) in legal.iter().enumerate() {
            if i > 0 {
                assert!(rating(legal[i - 1], true) >= rating(*a, true));
            }
            for (j, b) in legal.iter().enumerate() {
                if i != j {
                    assert!((0..3).any(|r| a[r] > b[r]));
                }
            }
        }
    }
    #[test]
    fn declared_three_row_hands_show_the_split_that_qualifies() {
        use Special::*;
        for (special, label, hand) in [
            (
                ThreeStraight,
                "顺子",
                [4, 9, 14, 5, 10, 15, 16, 21, 18, 23, 24, 29, 34],
            ),
            (
                ThreeFlush,
                "同花",
                [0, 12, 32, 1, 5, 21, 37, 49, 2, 10, 26, 42, 50],
            ),
            (
                StraightFlushes,
                "同花顺",
                [4, 8, 12, 5, 9, 13, 17, 21, 18, 22, 26, 30, 34],
            ),
        ] {
            let mut deck = hand.to_vec();
            deck.extend((0..52).filter(|id| !hand.contains(id)));
            let mut d = Deal::new(&deck, 2, Rules::default());
            assert_eq!(d.options[0].special, Some(special));
            let rows = d.options[0].special_rows.clone().unwrap();
            validate(&hand, &rows).unwrap();
            for row in &rows {
                let g = group(row);
                assert!(g.straight || special == ThreeFlush);
                assert!(g.flush || special == ThreeStraight);
            }
            assert_eq!(d.view(0)["special_rows"], json!(rows));
            let mut old = serde_json::to_value(&d).unwrap();
            old["options"][0]
                .as_object_mut()
                .unwrap()
                .remove("special_rows");
            let mut restored: Deal = serde_json::from_value(old).unwrap();
            let declare = json!({"special":true});
            restored.play(0, &declare).unwrap();
            d.play(0, &declare).unwrap();
            assert_eq!(d.view(0)["mine"], json!(rows));
            assert_eq!(d.view(0)["labels"][0], label);
            assert_eq!(restored.view(0)["labels"], d.view(0)["labels"]);
            assert!(d.view(1).get("labels").is_none());
            assert_eq!(restored.view(0)["mine"], json!(rows));
            let opponent = d.view(1);
            assert!(opponent.get("layouts").is_none());
            assert_ne!(opponent["special_rows"], json!(rows));
            d.play(1, &d.action(1)).unwrap();
            let finished = d.view(1);
            assert_eq!(finished["layouts"][0]["rows"], json!(rows));
            assert_eq!(finished["layouts"][0]["labels"][0], label);
            assert_eq!(finished["layouts"][0]["special"], special.name());
        }
    }
    #[test]
    fn special_is_optional_and_private() {
        let deck: Vec<_> = (0..4)
            .flat_map(|i| (0..13).map(move |s| s * 4 + i))
            .collect();
        let mut d = Deal::new(&deck, 2, Rules::default());
        assert_eq!(d.options[0].special, Some(Special::Pure));
        let special = json!({"special":true});
        d.play(0, &special).unwrap();
        assert!(d.view(1).get("layouts").is_none());
        d.play(1, &json!({"rows":d.options[1].choices[0]})).unwrap();
        assert_eq!(d.scores().unwrap(), vec![52, -52]);
        let mut d = Deal::new(
            &deck,
            2,
            Rules {
                special: false,
                shooting: true,
            },
        );
        assert!(d.play(0, &special).is_err());
        let mut rows = d.options[0].choices[0].clone();
        rows[0][0] = rows[1][0];
        assert!(d.play(0, &json!({"rows":rows})).is_err());
    }
    #[test]
    fn shots_are_pairwise_and_sweeps_require_four() {
        let a = Layout {
            rows: [
                vec![48, 49, 50],
                vec![40, 41, 42, 32, 33],
                vec![4, 8, 12, 16, 20],
            ],
            special: None,
        };
        let b = Layout {
            rows: [
                vec![0, 1, 9],
                vec![2, 3, 5, 10, 17],
                vec![24, 25, 26, 29, 30],
            ],
            special: None,
        };
        for (n, shooting, total) in [(2, false, 10), (2, true, 20), (3, true, 40), (4, true, 120)] {
            let mut v = vec![&b; n];
            v[0] = &a;
            let points = settle(&v, shooting).0;
            assert_eq!(points[0], total);
            assert_eq!(points.iter().sum::<i32>(), 0);
        }
    }
}
