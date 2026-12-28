//! Guaranteed shares of a board that no legal hole cards can improve.
use super::{hand_rank, parse_card};
use serde_json::Value;

pub(super) fn locked(board: &[u8]) -> bool {
    if board.len() != 5 {
        return false;
    }
    match hand_rank(board) {
        Some([8, 14, ..]) => true,
        // The highest possible kicker can be a king if all aces are on board.
        Some([7, rank, kicker, ..]) => kicker == if rank == 14 { 13 } else { 14 },
        Some([4, 14, ..]) => {
            let mut suits = [0; 4];
            for card in board {
                suits[(card % 4) as usize] += 1;
            }
            suits.into_iter().all(|n| n < 3)
        }
        _ => false,
    }
}

// When the call closes our action we are guaranteed at least our own
// contribution in every eligible layer before rake. Even if all capped
// rake and odd-chip rounding went against us, we can lose at most the
// whole fee in chips. Require a strict gain over folding. Other spots use
// the regular policy. A free check, raise, or future call is never forced.
pub(super) fn safe_call(view: &Value) -> bool {
    let Some(i) = view["actor"].as_u64() else {
        return false;
    };
    let seat = &view["seats"][i as usize];
    let call = view["legal"]["call_add"].as_u64().unwrap_or(0);
    if call == 0 || seat["stack"].as_u64() != Some(call) || view["street"] != "river" {
        return false;
    }
    let bound = match (view["rake_bps"].as_u64(), view["rake_cap"].as_u64()) {
        (Some(0), _) => 0,
        (Some(_), Some(cap)) => cap,
        _ => return false,
    };
    if seat["paid"].as_u64().unwrap_or(0) <= bound {
        return false;
    }
    let Some(cards) = view["board"].as_array() else {
        return false;
    };
    if cards.len() != 5 {
        return false;
    }
    let mut board = [0; 5];
    for (slot, text) in board.iter_mut().zip(cards) {
        let Some(card) = parse_card(text) else {
            return false;
        };
        *slot = card;
    }
    locked(&board)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn locked_board_classification_matches_enumerated_two_card_improvements() {
        for board in [
            [35, 39, 43, 47, 51],
            [31, 35, 39, 43, 47],
            [32, 37, 41, 46, 51],
            [32, 36, 40, 46, 51],
            [48, 49, 50, 51, 44],
            [48, 49, 50, 51, 40],
            [4, 5, 6, 7, 49],
            [4, 5, 6, 7, 44],
            [48, 49, 50, 44, 45],
            [4, 9, 13, 17, 21],
        ] {
            let reference = hand_rank(&board).unwrap();
            let mut cards = [0; 7];
            cards[..5].copy_from_slice(&board);
            let mut improved = false;
            for a in 0..52 {
                for b in 0..a {
                    cards[5..].copy_from_slice(&[a, b]);
                    if let Some(rank) = hand_rank(&cards) {
                        improved |= rank > reference;
                    }
                }
            }
            assert_eq!(locked(&board), !improved, "{board:?}");
        }
    }

    #[test]
    fn never_assume_a_future_call_or_unbounded_fee_is_free() {
        let mut v = serde_json::json!({
            "board":["As","Ks","Qs","Js","Ts"], "street":"river",
            "actor":0,"seats":[{"stack":25,"paid":5}],
            "legal":{"call_add":25},"rake_bps":500,"rake_cap":4
        });
        assert!(safe_call(&v));
        v["rake_cap"] = 5.into();
        assert!(!safe_call(&v));
        v["rake_bps"] = 0.into();
        v["seats"][0]["stack"] = 26.into();
        assert!(!safe_call(&v));
        v["seats"][0]["stack"] = 25.into();
        v["board"][0] = "9s".into();
        assert!(!safe_call(&v));
    }
}
