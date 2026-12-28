//! Use fresh paired deals for each refinement round. Do not reuse the
//! deal on which an amount was selected to estimate its reported EV.
use super::{
    requested_raise,
    sizing::{Search, Selection},
    Action, Evaluation, JAM,
};
use rand::{rngs::StdRng, SeedableRng};
use serde_json::{json, Value};
use std::time::Instant;

pub(super) struct Plan {
    bounds: Option<(u64, u64)>,
    effective_to: Option<u64>,
    fixed: Vec<u64>,
    rounds: Vec<Value>,
    frozen: Option<Selection>,
    status: &'static str,
}

impl Plan {
    pub(super) fn discover(
        sim: &Evaluation<'_>,
        fixed_menu: &[Action],
        custom: &[u64],
        seed: u64,
        limit: usize,
        deadline: Instant,
    ) -> Result<Self, String> {
        let d = sim.root.decision(sim.viewer).ok_or("Missing decision")?;
        let mut plan = Self {
            bounds: d.full_raise,
            effective_to: None,
            fixed: vec![],
            rounds: vec![],
            frozen: None,
            status: "no_choice",
        };
        let Some((lo, hi)) = d.full_raise else {
            return Ok(plan);
        };
        for a in fixed_menu {
            if a.0 == "raise_to" {
                plan.fixed.push(a.1)
            } else if *a == JAM {
                plan.fixed.push(hi)
            }
        }
        plan.fixed.sort_unstable();
        plan.fixed.dedup();
        let view = sim.root.view(sim.viewer);
        let mut caps = Vec::new();
        for (i, s) in view["seats"]
            .as_array()
            .ok_or("Missing seats")?
            .iter()
            .enumerate()
        {
            if i != sim.viewer && s["state"] == "active" {
                caps.push(
                    s["bet"].as_u64().ok_or("Missing bet")?
                        + s["stack"].as_u64().ok_or("Missing stack")?,
                );
            }
        }
        // An earlier all-in can already be above every remaining live stack.
        // Covering the last caller exhausts all new action at any higher price.
        let effective = caps
            .iter()
            .copied()
            .max()
            .unwrap_or(0)
            .max(d.bet + d.call)
            .min(hi);
        plan.effective_to = Some(effective);
        if effective <= lo {
            return Ok(plan);
        }
        if !sim.integrated {
            plan.status = "unavailable";
            return Ok(plan);
        }
        plan.status = "insufficient_samples";
        let n = (limit / 4).min(384);
        if n < 32 {
            return Ok(plan);
        }
        let Some(mut search) = Search::new(d, &caps, &plan.fixed, custom) else {
            plan.status = "no_choice";
            return Ok(plan);
        };
        // A pilot needs pair differences, but no leave-one-out matrix,
        // range explanation or per-class response accounting. The fit was
        // checked above. Keep all ordinary V2 gameplay and settlement rules.
        let pilot = Evaluation {
            purpose: super::Purpose::Pilot,
            ..*sim
        };
        for salt in [
            0x9853_b9a6_f21c_ec04,
            0xcd47_231b_91e2_49ac,
            0xa1db_5670_4ce2_17e8,
        ] {
            if Instant::now() >= deadline {
                return Ok(plan);
            }
            let points = search.points();
            let actions = points
                .iter()
                .map(|&to| requested_raise(d, to))
                .collect::<Result<Vec<_>, _>>()?;
            let key = seed ^ salt;
            let mut rng = StdRng::seed_from_u64(key);
            let batch = pilot.batch(&actions, key, &mut rng, n, deadline, false)?;
            // A partly completed batch is never used to decide which amount
            // to publish. This also avoids favoring branches that settle fast.
            if batch.samples != n {
                return Ok(plan);
            }
            plan.rounds.push(json!({"amounts":points,"samples":n}));
            let means = batch
                .stats
                .results
                .iter()
                .map(|r| r.mean)
                .collect::<Vec<_>>();
            let mut errors = vec![vec![0.; points.len()]; points.len()];
            for (i, row) in batch.stats.paired.iter().enumerate() {
                for (j, stat) in row[..i].iter().enumerate() {
                    let se = stat.se(n).expect("at least 32 complete pilot deals");
                    errors[i][j] = se;
                    errors[j][i] = se;
                }
            }
            if !search.advance(&means, &errors) {
                plan.frozen = search.selection();
                break;
            }
        }
        Ok(plan)
    }
    pub(super) fn extras(&self) -> &[u64] {
        self.frozen.as_ref().map_or(&[], |p| p.extra.as_slice())
    }
    pub(super) fn describe(&self, validation_samples: usize) -> Value {
        let result = self.frozen.as_ref().filter(|_| validation_samples >= 128);
        json!({
            "status":if result.is_some(){"validated"}else{self.status},
            "min_to":self.bounds.map(|(lo,_)|lo),
            "max_to":self.bounds.map(|(_,hi)|hi),
            "effective_to":self.effective_to,
            "fixed_to":self.fixed,
            "rounds":self.rounds,
            "reference_to":result.map(|s|s.benchmark),
            "candidate_to":result.map(|s|s.candidate)
        })
    }
}
