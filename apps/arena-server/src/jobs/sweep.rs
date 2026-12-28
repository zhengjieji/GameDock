//! One request compares a single decision over all possible next cards.
//! Never reconstruct a missing index or run another optimization here.
use super::*;

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Sweep {
    pub runout: Vec<String>,
    pub path: Vec<usize>,
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PracticeSweep {
    pub entry: String,
    pub line: String,
    pub runout: Vec<String>,
    pub path: Vec<usize>,
}

pub(super) struct Report {
    pub path: Vec<usize>,
    _slot: TreePermit,
}

fn invalid_path() -> Failure {
    err(
        StatusCode::UNPROCESSABLE_ENTITY,
        "行动路线未到达指定牌街的决策点，或所选公共牌不可用",
    )
}

pub(super) fn damaged() -> Failure {
    err(StatusCode::INTERNAL_SERVER_ERROR, "策略索引与存档校验失败")
}

pub(super) fn read_error(reason: String) -> Failure {
    if reason.starts_with("Invalid sweep path") || reason == "Invalid or blocked export_runout card"
    {
        invalid_path()
    } else if reason.starts_with("Node output exceeds budget.") {
        err(
            StatusCode::UNPROCESSABLE_ENTITY,
            "该决策的所有牌面超过当前输出限制",
        )
    } else {
        damaged()
    }
}

pub(super) fn summary(result: &Value) -> [Value; 3] {
    ["iterations", "oop_ev", "ip_ev"].map(|key| result[key].clone())
}

impl Report {
    pub fn admit(runout: &[String], path: Vec<usize>) -> Result<Self, Failure> {
        checkpoints::validate_line(runout)?;
        // At most check, bet, eight raises and call on each street.
        // The requested decision itself has not been played yet.
        if runout.len() > 1 || !(2..=32).contains(&path.len()) || path.iter().any(|&a| a > 10) {
            return Err(invalid_path());
        }
        // In addition to each source's existing limits, serialize sweeps
        // across all sources. Move the permit into the worker so that client
        // disconnects cannot free a slot while the traversal is still running.
        static REPORTS: Semaphore = Semaphore::const_new(1);
        let slot = REPORTS.try_acquire().map_err(|_| {
            err(
                StatusCode::TOO_MANY_REQUESTS,
                "正在比较其他牌面，请稍后重试",
            )
        })?;
        Ok(Self { path, _slot: slot })
    }

    pub fn validate_prefix(&self, request: &Value, runout: &[String]) -> Result<(), Failure> {
        let board = request["board"].as_array().ok_or_else(damaged)?;
        if board.len() + runout.len() >= 5 || runout.iter().any(|c| board.iter().any(|b| b == c)) {
            return Err(invalid_path());
        }
        Ok(())
    }

    // The report doesn't export the initial street, so bind its root values
    // to the original result as well as checking the selected display cards.
    pub fn finish(
        &self,
        original: &[Value; 3],
        request: &Value,
        runout: &[String],
        result: &mut Value,
    ) -> Result<(), Failure> {
        if !original.iter().all(Value::is_number)
            || summary(result) != *original
            || result["export_runout"] != json!(runout)
            || result["path"] != json!(self.path)
        {
            return Err(damaged());
        }
        let mut prefix = request["board"].as_array().ok_or_else(damaged)?.clone();
        prefix.extend(runout.iter().cloned().map(Value::String));
        let nodes = result["nodes"].as_array().ok_or_else(damaged)?;
        // Up to four cards may be required by every compatible pair of hands.
        if !(3..=4).contains(&prefix.len())
            || !(48 - prefix.len()..=52 - prefix.len()).contains(&nodes.len())
        {
            return Err(damaged());
        }
        let mut drawn = std::collections::HashSet::new();
        for node in nodes {
            let (card, earlier) = node["board"]
                .as_array()
                .and_then(|b| b.split_last())
                .ok_or_else(damaged)?;
            if earlier != prefix
                || prefix.contains(card)
                || !drawn.insert(card.as_str().ok_or_else(damaged)?)
            {
                return Err(damaged());
            }
        }
        // Do not forward unrelated diagnostics or internal metadata from
        // a saved summary. Only the compared decisions are navigable here.
        result
            .as_object_mut()
            .ok_or_else(damaged)?
            .retain(|key, _| {
                matches!(
                    key.as_str(),
                    "iterations" | "oop_ev" | "ip_ev" | "path" | "export_runout" | "nodes"
                )
            });
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn one_sweep_at_a_time_even_with_different_cards_and_paths() {
        let first = Report::admit(&[], vec![0, 0]).unwrap();
        let other = || Report::admit(&["2d".into()], vec![0; 4]);
        assert!(matches!(other(), Err((StatusCode::TOO_MANY_REQUESTS, _))));
        drop(first);
        assert!(other().is_ok());
    }

    #[test]
    fn refuse_a_different_summary_or_card_and_strip_unrelated_fields() {
        // Use a private permit so this test can run alongside admission tests.
        static ONE: Semaphore = Semaphore::const_new(1);
        let report = Report {
            path: vec![0, 0],
            _slot: ONE.try_acquire().unwrap(),
        };
        let request = json!({"board": ["Ts", "9h", "8d"]});
        let mut nodes = vec![];
        for rank in "23456789TJQKA".chars() {
            for suit in "cdhs".chars() {
                let card = format!("{rank}{suit}");
                if !request["board"].as_array().unwrap().contains(&json!(card)) {
                    nodes.push(json!({"board": ["Ts", "9h", "8d", card]}));
                }
            }
        }
        let mut result = json!({
            "iterations": 17, "ip_ev": 3.0, "oop_ev": 7.0, "export_runout": [],
            "nodes": nodes, "path": [0, 0], "curve": [9.0]
        });
        let original = summary(&result);
        report
            .finish(&original, &request, &[], &mut result)
            .unwrap();
        assert!(result.get("curve").is_none());
        for (key, replacement) in [
            ("iterations", json!(18)),
            ("ip_ev", json!(3.5)),
            ("oop_ev", json!(6.5)),
            ("path", json!([0, 0, 0])),
            ("export_runout", json!(["2d"])),
        ] {
            let mut other = result.clone();
            other[key] = replacement;
            assert!(report.finish(&original, &request, &[], &mut other).is_err());
        }
        result["nodes"][1]["board"] = result["nodes"][0]["board"].clone();
        assert!(report
            .finish(&original, &request, &[], &mut result)
            .is_err());
    }
}
