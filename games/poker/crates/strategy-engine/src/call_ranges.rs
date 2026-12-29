//! Weighted range notation for independent seats. A class weight applies
//! to each legal suit combination, not to the hand class as a whole.

type Combo = ([u8; 2], f64);

#[derive(Clone, Copy)]
struct Class {
    high: u8,
    low: u8,
    suited: Option<bool>,
}

impl Class {
    fn parse(text: &str) -> Result<Self, String> {
        let rank = |c: u8| {
            b"23456789TJQKA"
                .iter()
                .position(|&r| r == c)
                .map(|i| i as u8)
                .ok_or("点数须用 2 至 9、T、J、Q、K 或 A")
        };
        let [a, b, rest @ ..] = text.as_bytes() else {
            return Err("缺少牌类，例如 AA、AKs 或 AKo".into());
        };
        let (high, low) = (rank(*a)?, rank(*b)?);
        if high < low {
            return Err("牌类请把高点数写在前面，例如 AKs".into());
        }
        let suited = match rest {
            [] => None,
            [b's'] if high != low => Some(true),
            [b'o'] if high != low => Some(false),
            _ => return Err("对子不能带后缀，非对子可用 s 表示同花或 o 表示不同花".into()),
        };
        Ok(Self { high, low, suited })
    }

    fn pair(self) -> bool {
        self.high == self.low
    }

    fn expand(self, end: Self, weight: f64, out: &mut Vec<Combo>) -> Result<(), String> {
        if self.pair() != end.pair()
            || self.suited != end.suited
            || (!self.pair() && self.high != end.high)
        {
            return Err(
                "连续范围请用两个对子，或相同高张和相同花色类型，例如 TT-66、A5s-A2s".into(),
            );
        }
        for low in self.low.min(end.low)..=self.low.max(end.low) {
            let high = if self.pair() { low } else { self.high };
            for a in 0..4 {
                for b in 0..4 {
                    if self.pair() && a >= b || self.suited.is_some_and(|same| same != (a == b)) {
                        continue;
                    }
                    out.push(([low * 4 + a, high * 4 + b], weight));
                }
            }
        }
        Ok(())
    }
}

fn parse_weight(text: &str) -> Result<f64, String> {
    const INVALID: &str = "权重须大于 0 且不超过 1，最多六位小数，例如 AKs:0.5";
    if text != "1" {
        let (whole, fraction) = text.split_once('.').ok_or(INVALID)?;
        if !matches!(whole, "" | "0" | "1")
            || !(1..=6).contains(&fraction.len())
            || !fraction.bytes().all(|c| c.is_ascii_digit())
        {
            return Err(INVALID.into());
        }
    }
    let value = text.parse::<f64>().map_err(|_| INVALID)?;
    if value > 0. && value <= 1. {
        Ok(value)
    } else {
        Err(INVALID.into())
    }
}

fn term(text: &str, out: &mut Vec<Combo>) -> Result<(), String> {
    let (name, weight) = match text.split_once(':') {
        Some((name, w)) => (name, parse_weight(w)?),
        None => (text, 1.),
    };
    if name.contains('*') {
        return Err("全范围 * 请单独使用，不能附加权重或其他牌类".into());
    }
    if let Some((first, last)) = name.split_once('-') {
        return Class::parse(first)?.expand(Class::parse(last)?, weight, out);
    }
    if let Some(first) = name.strip_suffix('+') {
        let start = Class::parse(first)?;
        let end = if start.pair() {
            Class {
                high: 12,
                low: 12,
                suited: None,
            }
        } else {
            Class {
                low: start.high - 1,
                ..start
            }
        };
        return start.expand(end, weight, out);
    }
    if name.len() == 4 {
        let (a, b) = name.as_bytes().split_at(2);
        let (a, b) = (super::parse(a)?, super::parse(b)?);
        if a == b {
            return Err("同一手牌不能重复使用一张牌".into());
        }
        out.push(([a.min(b), a.max(b)], weight));
        return Ok(());
    }
    let class = Class::parse(name)?;
    class.expand(class, weight, out)
}

/// Expand and order unique, unblocked holdings. Check for overlaps before
/// card removal so the validity of the notation does not depend on the board.
pub(super) fn parse_range(text: &str, blocked: u64) -> Result<Vec<Combo>, String> {
    let text = text.trim();
    if text.is_empty() {
        return Err("请输入手牌范围，全部手牌可填 *".into());
    }
    let mut out = Vec::new();
    if text == "*" {
        out.reserve(1326);
        for a in 0..52 {
            for b in a + 1..52 {
                out.push(([a, b], 1.));
            }
        }
    } else {
        const OVERLAP: &str = "范围中有重复或重叠的手牌组合";
        for chunk in text.split(',') {
            if chunk.trim().is_empty() {
                return Err("逗号分隔的范围不能有空项".into());
            }
            for entry in chunk.split_whitespace() {
                term(entry, &mut out)?;
                if out.len() > 1326 {
                    return Err(OVERLAP.into());
                }
            }
        }
        out.sort_unstable_by_key(|&(cards, _)| cards);
        if out.windows(2).any(|pair| pair[0].0 == pair[1].0) {
            return Err(OVERLAP.into());
        }
    }
    out.retain(|&([a, b], _)| blocked & ((1_u64 << a) | (1_u64 << b)) == 0);
    if out.is_empty() {
        return Err("已知牌阻断了范围中的所有组合，请调整手牌范围".into());
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn range(text: &str) -> Vec<Combo> {
        parse_range(text, 0).unwrap()
    }

    #[test]
    fn full_matrix_partitions_the_deck_before_and_after_blocking() {
        let mut classes = Vec::new();
        let ranks: Vec<_> = "23456789TJQKA".chars().collect();
        for (i, &high) in ranks.iter().enumerate() {
            classes.push(format!("{high}{high}"));
            for low in &ranks[..i] {
                classes.push(format!("{high}{low}s"));
                classes.push(format!("{high}{low}o"));
            }
        }
        assert_eq!(classes.len(), 169);
        let text = classes.join(", ");
        for n in [0, 2, 5, 7, 50] {
            let blocked = (1u64 << n) - 1;
            let uniform = parse_range(" * ", blocked).unwrap();
            assert_eq!(uniform.len(), (52 - n) * (51 - n) / 2);
            assert_eq!(uniform, parse_range(&text, blocked).unwrap());
            assert!(uniform.iter().all(|&([a, b], w)| a < b && w == 1.));
            assert!(uniform.windows(2).all(|rows| rows[0].0 < rows[1].0));
        }
    }

    #[test]
    fn exact_classes_weights_and_suit_removal() {
        assert_eq!(range("AA").len(), 6);
        assert_eq!(range("AKs").len(), 4);
        assert_eq!(range("AKo").len(), 12);
        assert_eq!(range("AK"), range("AKs AKo"));
        assert_eq!(range("2cAs:0.000001"), vec![([0, 51], 1e-6)]);
        assert_eq!(range("As2c:1.000000"), vec![([0, 51], 1.)]);
        let examples = range("Th9d:.5,AcJc:0.25\nKsKd:1");
        assert_eq!(
            examples,
            vec![([29, 34], 0.5), ([36, 48], 0.25), ([45, 47], 1.)]
        );
        let blocked = (1u64 << 51) | (1u64 << 44);
        let legal = parse_range("AA, AKs:0.375 AKo:1, AsQs", blocked).unwrap();
        assert_eq!(legal.len(), 3 + 2 + 7);
        assert!(legal.contains(&([45, 49], 0.375)));
        assert!(legal.contains(&([46, 50], 0.375)));
        assert!(legal.contains(&([47, 50], 1.)));
        assert_eq!(legal.iter().map(|x| x.1).sum::<f64>(), 10.75);
    }

    #[test]
    fn fixed_high_ladders_and_pairs_are_unambiguous() {
        for (short, long) in [
            ("TT+", "AA KK QQ JJ TT"),
            ("AJs+", "AJs AQs AKs"),
            ("KTo+:0.1", "KTo:0.1 KJo:.1 KQo:0.100000"),
            ("TT-66", "66 77 88 99 TT"),
            ("22-AA", "22+"),
            ("A5s-A2s", "A2s A3s A4s A5s"),
            ("A2o-A4o", "A2o A3o A4o"),
            ("AK-AJ", "AJ AQ AK"),
            ("98s+", "98s"),
            ("32+", "32"),
        ] {
            assert_eq!(range(short), range(long), "{short}");
        }
    }

    #[test]
    fn invalid_ranges_reject_ambiguities_even_if_the_overlap_is_blocked() {
        for invalid in [
            " ",
            ", AA",
            "AK,",
            "JJ, ,AA",
            "* AA",
            "*:1",
            "AA AA",
            "AK AKs",
            "AsKs KsAs",
            "AKs AsKs:.5",
            "TT+ KK:1",
            "AJs+ AQs-ATs",
            "QQs",
            "AAo",
            "AsAs",
            "KAs",
            "98s-65s",
            "AJ-AKs",
            "ATs-AKo",
            "AA-KQ",
            "AAs+",
            "A2o-K2o",
            "AsKs+",
            "AcKs-KcTs",
            "+",
            "K",
            "0s",
            "AX",
            "99++",
            "AcQcQd",
            "QQ-",
            "AKQJ",
            "K♥",
            "♠A",
            "ＴＴ",
            "A5S",
        ] {
            assert!(parse_range(invalid, 1_u64 << 51).is_err(), "{invalid}");
        }
        for w in [
            "",
            "0",
            "0.000000",
            "1.01",
            "0.1234567",
            "1e0",
            "+1",
            "-.5",
            "NaN",
            "inf",
            "1.",
            "0.5:0.5",
            "00.1",
            ".",
            "1.0000000",
        ] {
            assert!(parse_range(&format!("AA:{w}"), 0).is_err(), "{w}");
        }
        assert!(parse_range("AsAd", 1_u64 << 51).is_err());
        assert!(parse_range("*", (1_u64 << 51) - 1).is_err());
    }
}
