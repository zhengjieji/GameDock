//! Offline preflop value calibration. Input is limited to the actor's information and
//! completed simulations. The regression never sees the evaluation deal.
use arena_core::Hand;
use serde_json::Value;

pub struct Calibration {
    pub strength: [[f64; 2]; 169],
    pub coefficients: Vec<f64>,
}
#[derive(Debug, PartialEq)]
pub struct Row {
    pub terms: Vec<f64>,
    pub scale: f64,
    pub raw: f64,
    low: f64,
    high: f64,
}

impl Calibration {
    pub fn load(data: &Value) -> Result<Self, String> {
        let strength: Vec<[f64; 2]> =
            serde_json::from_value(data["equity"].clone()).map_err(|e| e.to_string())?;
        let coefficients: Vec<f64> =
            serde_json::from_value(data["coefficients"].clone()).map_err(|e| e.to_string())?;
        if data["version"] != 1
            || coefficients.len() != 112
            || strength.iter().flatten().any(|p| !(0.0..=1.0).contains(p))
        {
            return Err("Unsupported calibration parameters".into());
        }
        Ok(Self {
            strength: strength.try_into().map_err(|_| "Expected 169 classes")?,
            coefficients,
        })
    }
    // Compare to the lower envelope of three models. This is a stress
    // scenario only. It cannot bound utility against arbitrary opponents.
    pub fn robust_pick(&self, rows: &[Row], primary: &[f64]) -> usize {
        let mut chosen = 0;
        let mut top = f64::NEG_INFINITY;
        for (i, (row, &center)) in rows.iter().zip(primary).enumerate() {
            let low = center.min(row.raw).min(self.estimate(row));
            if low > top {
                top = low;
                chosen = i;
            }
        }
        chosen
    }
    /// Public wager features, in big blinds. Stack sizes cap how much of a
    /// wager can actually be lost when an opponent cannot cover the bet.
    pub fn rows(&self, hand: &Hand, seat: usize, report: &Value) -> Option<Vec<Row>> {
        let d = hand.decision(seat)?;
        if !d.board.is_empty() || d.call == 0 || d.bet + d.call <= d.bb {
            return None;
        }
        let line = hand.observations()?;
        let last = line.last()?;
        let bb = d.bb as f64;
        let call = d.call as f64 / bb;
        let pot = d.pot as f64 / bb;
        let price = (d.call + d.bet) as f64 / bb;
        let odds = call / (pot + call);
        let active = last.seats.iter().enumerate().filter(|(i, s)| {
            *i != seat && !s.folded && !(*i == last.seat && last.action == "fold")
        });
        let cap = active
            .clone()
            .map(|(_, s)| s.stack + s.bet)
            .max()?
            .saturating_sub(d.bet)
            .min(d.stack);
        let covered = cap as f64 / bb;
        let upside = active
            .map(|(i, s)| {
                let before = (d.bet + d.stack).saturating_sub(s.bet).min(s.stack);
                // The observation starts immediately before the most recent
                // action. Its payment has already been added to the current pot.
                if i == last.seat {
                    before.saturating_sub(last.to.saturating_sub(s.bet))
                } else {
                    before
                }
            })
            .sum::<u64>() as f64
            / bb
            + pot;
        let raises = line.iter().filter(|o| o.action == "raise_to").count() as f64;
        let [x, y] = d.hole.map(|c| usize::from(c / 4));
        let suited = d.hole[0] % 4 == d.hole[1] % 4;
        let class = if suited {
            x.min(y) * 13 + x.max(y)
        } else {
            x.max(y) * 13 + x.min(y)
        };
        let [heads_up, four_way] = self.strength[class];
        let eq = (heads_up - 0.5) * 5.;
        let tail = (four_way - 0.35).max(0.) * 6.;
        let reps = report["samples"].as_f64()?;
        report["actions"]
            .as_array()?
            .iter()
            .map(|a| {
                let raw = a["ev"].as_f64()? / bb;
                let name = a["action"].as_str()?;
                let risk = match name {
                    "fold" => {
                        return Some(Row {
                            terms: Vec::new(),
                            raw,
                            scale: 1.,
                            low: 0.,
                            high: 0.,
                        })
                    }
                    "call" => call,
                    "all_in" => covered,
                    "raise_to" => ((a["to"].as_u64()? - d.bet) as f64 / bb).min(covered),
                    _ => return None,
                };
                let scale = pot + risk;
                let signal = raw / scale;
                let scatter = a["se"].as_f64()? / bb * reps.sqrt() / scale;
                let exposure = risk / scale;
                let leverage = (risk - call) / (pot + risk);
                let fraction = risk / covered;
                let attack = if risk > call { 1. } else { 0. };
                let jam = if risk == covered { 1. } else { 0. };
                let crowd = (d.opponents as f64 - 2.) / 4.;
                let sunk = d.bet as f64 / bb / (pot + call);
                let pressure = price.ln() - 1.;
                let spr = (covered / (pot + call)).ln();
                let three_bet = raises - 1.;
                let mut terms = vec![
                    signal * scatter,
                    signal * exposure,
                    signal * attack,
                    signal * fraction,
                    signal * crowd,
                    signal * spr,
                    scatter * attack,
                    scatter * exposure,
                    scatter * fraction,
                    exposure * exposure,
                    leverage * leverage,
                    leverage * fraction,
                    attack * pressure,
                    attack * spr,
                    attack * odds,
                    attack * crowd,
                    leverage * pressure,
                    leverage * spr,
                    leverage * crowd,
                    fraction * pressure,
                    fraction * crowd,
                    fraction * spr,
                ];
                // A pocket pair, a suited connector and offsuit high cards can
                // have similar heads-up equity but different multiway prospects.
                for value in [
                    1.,
                    eq,
                    tail,
                    eq * eq,
                    if x == y { 1. } else { 0. },
                    if suited { 1. } else { 0. },
                ] {
                    for z in [
                        1.,
                        signal,
                        scatter,
                        attack,
                        jam,
                        leverage,
                        exposure,
                        fraction,
                        crowd,
                        three_bet,
                        pressure,
                        spr,
                        odds,
                        sunk,
                        if d.on_button { 1. } else { 0. },
                    ] {
                        terms.push(value * z);
                    }
                }
                Some(Row {
                    terms,
                    raw,
                    scale,
                    low: -covered,
                    high: upside.min(pot + covered * d.opponents as f64),
                })
            })
            .collect()
    }
    pub fn estimate(&self, row: &Row) -> f64 {
        if row.terms.is_empty() {
            return 0.;
        }
        assert_eq!(self.coefficients.len(), row.terms.len());
        let adjustment = self
            .coefficients
            .iter()
            .zip(&row.terms)
            .map(|(w, x)| w * x)
            .sum::<f64>();
        (row.raw + adjustment * row.scale).clamp(row.low, row.high)
    }
}
