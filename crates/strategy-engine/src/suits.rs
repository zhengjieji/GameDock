//! Global suit permutation only. Preserve order, ranks, weights and every tree parameter.
use serde_json::Value;
const SUITS: &[u8; 4] = b"cdhs";
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Suits([u8; 4]);

fn map_card(text: &mut Value, mut suit: impl FnMut(usize) -> u8) {
    let Some(s) = text.as_str() else { return };
    if !s.is_ascii() || !matches!(s.len(), 2 | 4) {
        return;
    }
    let mut bytes = s.as_bytes().to_vec();
    for b in bytes.iter_mut().skip(1).step_by(2) {
        if let Some(i) = SUITS.iter().position(|x| *x == *b) {
            *b = suit(i)
        }
    }
    *text = Value::String(String::from_utf8(bytes).expect("ASCII suits"));
}
pub fn canonical(input: &mut Value) -> Suits {
    let mut order = Vec::new();
    for key in ["board", "oop", "ip", "locks"] {
        if let Some(hands) = input.get_mut(key).and_then(Value::as_array_mut) {
            for hand in hands {
                let c = if hand.is_object() {
                    hand.get_mut("combo")
                } else {
                    Some(hand)
                };
                if let Some(s) = c {
                    map_card(s, |i| {
                        if !order.contains(&i) {
                            order.push(i)
                        }
                        SUITS[order.iter().position(|x| *x == i).unwrap()]
                    });
                }
            }
        }
    }
    for i in 0..4 {
        if !order.contains(&i) {
            order.push(i)
        }
    }
    // Output selection must never choose the tree's suit order. Otherwise
    // changing paths on a checkpoint could also change the meaning of locks.
    let permutation = Suits(std::array::from_fn(|i| SUITS[order[i]]));
    if let Some(cards) = input.get_mut("export_runout").and_then(Value::as_array_mut) {
        for card in cards {
            permutation.map_internal(card);
        }
    }
    permutation
}
impl Suits {
    fn map_internal(&self, v: &mut Value) {
        map_card(v, |i| {
            SUITS[self.0.iter().position(|&s| s == SUITS[i]).unwrap()]
        });
    }
    /// Convert a display runout to the solver's fixed, canonical suit order.
    pub fn to_internal(&self, cards: &[String]) -> Vec<String> {
        cards
            .iter()
            .map(|c| {
                let mut v = Value::String(c.clone());
                self.map_internal(&mut v);
                v.as_str().unwrap().to_owned()
            })
            .collect()
    }
    pub fn restore(&self, v: &mut Value) {
        match v {
            Value::Array(a) => {
                for s in a {
                    self.restore(s)
                }
            }
            Value::Object(a) => {
                for (k, s) in a {
                    // Both the single-board and sweep projections put a
                    // combo in the first slot of each live response row.
                    if k == "rows" {
                        if let Some(rows) = s.as_array_mut() {
                            for row in rows {
                                if let Some(label) = row.get_mut(0).filter(|v| v.is_string()) {
                                    map_card(label, |i| self.0[i]);
                                }
                            }
                        }
                    }
                    if k == "card" || k == "combo" {
                        map_card(s, |i| self.0[i])
                    } else if k == "board" || k == "export_runout" {
                        if let Some(cards) = s.as_array_mut() {
                            for c in cards {
                                map_card(c, |i| self.0[i])
                            }
                        }
                    } else {
                        self.restore(s)
                    }
                }
            }
            _ => {}
        }
    }
}
#[test]
fn roundtrip() {
    let mut a = serde_json::json!({"board":["Ah","Js","Qc"],"ip":["As2d"],"oop":[{"combo":"AhAd","weight":0.2}]});
    let mut b = serde_json::json!({"board":["As","Jc","Qd"],"ip":["Ac2h"],"oop":[{"combo":"AsAh","weight":0.2}]});
    let restore = canonical(&mut a);
    canonical(&mut b);
    assert_eq!(a, b);
    let mut r = serde_json::json!({"board":["Ac","Jd"],"actions":[{"card":"4h"}],"combos":[{"combo":"Ad2s"}]});
    restore.restore(&mut r);
    assert_eq!(r["board"][0], "Ah");
    assert_eq!(r["combos"][0]["combo"], "As2d");
    assert_eq!(r["actions"][0]["card"], "4c");
}

#[test]
fn lock_key_follows_the_same_permutation() {
    let mut q = serde_json::json!({"board":["Jh","Kd","2s"],"oop":["AcAh"],"ip":["KsQc"],
                                  "locks":[{"node":0,"combo":"AcAh","strategy":[1,0]}]});
    let expected = q.clone();
    let permutation = canonical(&mut q);
    assert_eq!(q["locks"][0]["combo"], q["oop"][0]);
    assert_ne!(q["locks"][0]["combo"], expected["oop"][0]);
    permutation.restore(&mut q["locks"]);
    assert_eq!(q["locks"], expected["locks"]);
}

#[test]
fn projection_uses_the_existing_suit_order() {
    let mut q = serde_json::json!({"board":["Ah","Jh","Qh"],"oop":["3h4h"],"ip":["7h6h"]});
    let mut selected = q.clone();
    let cards = vec!["9s".to_string(), "2c".to_string()];
    selected["export_runout"] = serde_json::json!(cards);
    let original = canonical(&mut q);
    assert_eq!(canonical(&mut selected), original);
    assert_eq!(
        selected["export_runout"],
        serde_json::json!(original.to_internal(&cards))
    );
    original.restore(&mut selected);
    assert_eq!(selected["export_runout"], serde_json::json!(cards));
}
