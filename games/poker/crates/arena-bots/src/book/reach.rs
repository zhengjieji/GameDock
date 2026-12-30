//! Unsmoothed probabilities from the shipped chart, for offline range study.
//! Only the history returned by the engine feeds the projection. In particular
//! the synthetic hole cards, burns and flop identities are never predictors.
use super::{class, Book, Spot, CLASSES, UNITS};
use arena_core::Hand;
use serde_json::{json, Value};

pub struct BookReach {
    weights: Vec<[f64; CLASSES]>,
    /// First actor's depth, ante and blind grid, retained for existing clients.
    pub projection: Value,
    /// A player folding can change the effective depth of a later decision.
    pub depth_projections: Vec<Value>,
    /// One record per observed non-menu raise, in preflop action order.
    pub projections: Vec<Value>,
}

impl BookReach {
    /// Product of a seat's own preflop action probabilities, per concrete
    /// holding, before board or opponent removal. Card ids run from 2c to As.
    pub fn weight(&self, seat: usize, cards: [u8; 2]) -> Option<f64> {
        if cards[0] == cards[1] || cards.iter().any(|&v| v >= 52) {
            return None;
        }
        Some(self.weights.get(seat)?[class(cards)])
    }
}

impl Book<'_> {
    /// Exact chart reach on the public path up to a heads-up flop. A raise
    /// outside the menu uses the nearest legal non-jam size, preferring the
    /// smaller one on ties. The actual chip amounts govern *all* later states.
    pub fn flop_reach(&self, hand: &Hand) -> Result<BookReach, String> {
        let state = hand
            .actor()
            .and_then(|i| hand.decision(i))
            .ok_or("已结束的牌局没有翻牌决策")?;
        if state.opponents != 1 || state.board.len() != 3 {
            return Err("需要进入双人翻牌决策".into());
        }
        let line = hand.observations().ok_or("无法读取完整的翻前行动")?;
        let first = line.first().ok_or("缺少翻前行动")?;
        let mut weights = vec![[1.; CLASSES]; first.seats.len()];
        let mut projections = Vec::new();
        let mut depth_projections = Vec::with_capacity(line.len());
        for (index, o) in line.iter().enumerate() {
            if o.board_len != 0 {
                return Err("行动记录包含翻牌后的操作，请只提供翻前行动".into());
            }
            let spot = Spot::from_observation(o);
            let step = index + 1;
            let seat = o.seat;
            depth_projections.push(json!({"step":step,"seat":seat,"projection":spot.projection()}));
            // The legal menu is independent of the holding. The zero row
            // preserves every slot, including sizes with zero chart mass.
            let target = if o.action == "raise_to" {
                if o.to == o.seats[seat].bet + o.seats[seat].stack {
                    return Err("全压牌局无法继续双人翻牌求解".into());
                }
                let projected = spot
                    .action_weights([0; 5])
                    .into_iter()
                    .filter_map(|(name, to, _)| (name == "raise_to").then_some(to))
                    .min_by_key(|&to| (to.abs_diff(o.to), to))
                    .ok_or_else(|| format!("第 {step} 步策略库没有可用的非全压加注尺寸"))?;
                if projected != o.to {
                    projections
                        .push(json!({"step":step,"seat":seat,"to":o.to,"projected_to":projected}));
                }
                projected
            } else {
                0
            };
            let b = spot.block();
            let row = &mut weights[seat];
            for (k, weight) in row.iter_mut().enumerate() {
                if *weight == 0. {
                    continue;
                }
                let units = spot
                    .action_weights(self.mix(b, k))
                    .into_iter()
                    .find_map(|(name, to, w)| (name == o.action && to == target).then_some(w))
                    .unwrap_or(0);
                *weight *= f64::from(units) / f64::from(UNITS);
            }
            if row.iter().all(|&w| w == 0.) {
                return Err(format!(
                    "第 {step} 步位置 {seat} 的整条翻前路线在策略库中权重为零"
                ));
            }
        }
        Ok(BookReach {
            weights,
            projection: Spot::from_observation(first).projection(),
            depth_projections,
            projections,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use rand::{rngs::StdRng, SeedableRng};

    #[test]
    fn changing_all_dealt_cards_keeps_the_same_reach() {
        let book = super::super::embedded().unwrap();
        let replay = |seed| {
            let mut hand =
                Hand::with_rng(vec![200; 2], 0, 1, 2, &mut StdRng::seed_from_u64(seed)).unwrap();
            assert!(book.flop_reach(&hand).is_err());
            hand.act(0, "raise_to", 6).unwrap();
            hand.act(1, "raise_to", 18).unwrap();
            hand.act(0, "call", 0).unwrap();
            let reach = book.flop_reach(&hand).unwrap();
            let flop = hand.decision(1).unwrap().board.to_vec();
            hand.act(1, "check", 0).unwrap();
            assert!(book.flop_reach(&hand).is_err());
            (flop, reach)
        };
        let (x, a) = replay(100);
        let (y, b) = replay(101);
        assert_ne!(x, y);
        assert_eq!(a.weights, b.weights);
        assert_eq!(a.projection, b.projection);
        assert_eq!(a.projections, b.projections);
        assert!(a.weight(2, [1, 2]).is_none());
        assert!(a.weight(1, [1, 1]).is_none());
        assert!(a.weight(0, [1, 52]).is_none());
    }
}
