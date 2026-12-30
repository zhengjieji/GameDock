//! One deck, physical card IDs. 0..51 are 2 through ace, in ♠ ♥ ♣ ♦ order.
//! 52 and 53 are the low and high jokers (Dou Dizhu only).
pub mod doudizhu;
pub mod shisanshui;

use rand::{seq::SliceRandom, Rng};
use serde::{Deserialize, Serialize};
use serde_json::Value;

#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub enum Game {
    Landlord,
    Thirteen,
}
impl Game {
    pub fn id(self) -> &'static str {
        match self {
            Self::Landlord => "ddz",
            Self::Thirteen => "sss",
        }
    }
    pub fn seats(self, n: usize) -> bool {
        match self {
            Self::Landlord => n == 3,
            Self::Thirteen => (2..=4).contains(&n),
        }
    }
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct Rules {
    pub special: bool,
    pub shooting: bool,
}
impl Default for Rules {
    fn default() -> Self {
        Self {
            special: true,
            shooting: true,
        }
    }
}

#[derive(Clone, Serialize, Deserialize)]
pub enum Round {
    Landlord(doudizhu::Deal),
    Thirteen(shisanshui::Deal),
}

pub type Result<T> = std::result::Result<T, &'static str>;
pub(crate) fn selected(hand: &[u8], cards: &[u8]) -> Result<()> {
    if cards.is_empty()
        || cards.len() > hand.len()
        || cards
            .iter()
            .enumerate()
            .any(|(i, c)| !hand.contains(c) || cards[..i].contains(c))
    {
        return Err("请重新选牌");
    }
    Ok(())
}
impl Round {
    pub fn deal(game: Game, seats: usize, rules: Rules, rng: &mut impl Rng) -> Result<Self> {
        if !game.seats(seats) {
            return Err("人数不符合规则");
        }
        let mut deck: Vec<u8> = (0..if game == Game::Landlord { 54 } else { 52 }).collect();
        deck.shuffle(rng);
        Ok(match game {
            Game::Landlord => Self::Landlord(doudizhu::Deal::new(&deck, rng.gen_range(0..3))),
            Game::Thirteen => Self::Thirteen(shisanshui::Deal::new(&deck, seats, rules)),
        })
    }
    pub fn pending(&self, seat: usize) -> bool {
        match self {
            Self::Landlord(d) => d.pending(seat),
            Self::Thirteen(d) => d.pending(seat),
        }
    }
    pub fn play(&mut self, seat: usize, action: &Value, rng: &mut impl Rng) -> Result<()> {
        if !self.pending(seat) {
            return Err("当前不能操作");
        }
        match self {
            Self::Landlord(d) => d.play(action, rng),
            Self::Thirteen(d) => d.play(seat, action),
        }
    }
    pub fn automatic(&self, seat: usize) -> Value {
        // Suggestions are private. A stale client must never receive the
        // next player's physical cards after its turn has advanced.
        if !self.pending(seat) {
            return Value::Null;
        }
        match self {
            Self::Landlord(d) => d.action(),
            Self::Thirteen(d) => d.action(seat),
        }
    }
    pub fn view(&self, seat: usize) -> Value {
        match self {
            Self::Landlord(d) => d.view(seat),
            Self::Thirteen(d) => d.view(seat),
        }
    }
    pub fn scores(&self) -> Option<Vec<i32>> {
        match self {
            Self::Landlord(d) => d.scores(),
            Self::Thirteen(d) => d.scores(),
        }
    }
    pub fn finished_view(&self) -> Option<Value> {
        self.scores().map(|_| {
            let mut v = self.view(0);
            v.as_object_mut().unwrap().remove("hand");
            v
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use rand::{rngs::StdRng, SeedableRng};
    #[test]
    fn automatic_is_private_and_only_available_while_pending() {
        let mut rng = StdRng::seed_from_u64(2027);
        for game in [Game::Landlord, Game::Thirteen] {
            let mut round = Round::deal(game, 3, Rules::default(), &mut rng).unwrap();
            assert_eq!(round.automatic(usize::MAX), Value::Null);
            assert_eq!(round.view(usize::MAX), Value::Null);
            for _ in 0..200 {
                let Some(i) = (0..3).find(|&s| round.pending(s)) else {
                    break;
                };
                let action = round.automatic(i);
                assert!(!action.is_null());
                round.play(i, &action, &mut rng).unwrap();
                for s in (0..3).filter(|&s| !round.pending(s)) {
                    assert_eq!(round.automatic(s), Value::Null);
                }
            }
            assert!(round.scores().is_some());
            assert!((0..3).all(|s| round.automatic(s).is_null()));
        }
    }
}
