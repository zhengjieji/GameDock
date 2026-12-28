//! Request-local clocks. The published JSON, including server_ms, stays
//! immutable on an idempotent retry. Only HTTP headers describe this request.
use super::*;
use axum::http::HeaderValue;
use std::time::Instant;

#[derive(Clone, Copy)]
pub(super) struct Clock {
    start: Instant,
    since: Instant,
    stages: [Option<Duration>; 5],
    next: usize,
    work: Option<Search>,
}
#[derive(Clone, Copy)]
struct Search {
    active: usize,
    allowance_us: u128,
    measured: Option<(&'static str, u64, u64)>,
}
const NAMES: [&str; 5] = ["acquire", "queue", "search", "validate", "commit"];

impl Clock {
    pub fn start() -> Self {
        let now = Instant::now();
        Self {
            start: now,
            since: now,
            stages: [None; 5],
            next: 0,
            work: None,
        }
    }
    pub fn elapsed(&self) -> Duration {
        self.start.elapsed()
    }
    pub fn deadline(&self, budget: Duration) -> Instant {
        self.start + budget
    }
    pub fn begin_search(&mut self, active: usize, allowance: Duration) {
        self.work = Some(Search {
            active,
            allowance_us: allowance.as_micros(),
            measured: None,
        });
    }
    pub fn observed(&mut self, value: &Value, prefix: bool) {
        if let Some(work) = &mut self.work {
            let kind = if prefix {
                "prefix"
            } else if value["stop_reason"] == "samples" {
                "complete"
            } else {
                "deadline"
            };
            if let (Some(elapsed), Some(samples)) =
                (value["elapsed_ms"].as_f64(), value["samples"].as_u64())
            {
                work.measured = Some((kind, (elapsed * 1000.0).round() as u64, samples));
            }
        }
    }
    pub fn mark(&mut self) {
        let now = Instant::now();
        self.stages[self.next] = Some(now.duration_since(self.since));
        self.since = now;
        self.next += 1;
    }
    pub fn finish(mut self, result: Reply) -> Response {
        let stage = self.next;
        if stage < NAMES.len() {
            self.mark();
        }
        let total = self.since.duration_since(self.start);
        let mut res = result.into_response();
        // Never disclose a lock or scheduling observation on auth errors.
        if res.status() != StatusCode::REQUEST_TIMEOUT && !res.status().is_success() {
            return res;
        }
        let mut timings = Vec::with_capacity(6);
        for (key, time) in NAMES.iter().zip(self.stages) {
            if let Some(d) = time {
                timings.push(format!("{key};dur={:.3}", d.as_secs_f64() * 1000.));
            }
        }
        timings.push(format!("total;dur={:.3}", total.as_secs_f64() * 1000.));
        if res.status() == StatusCode::REQUEST_TIMEOUT {
            res.headers_mut().insert(
                "x-pokerlab-timeout-stage",
                HeaderValue::from_static(NAMES[stage.min(4)]),
            );
        }
        // Separate these measurements from Server-Timing (whose stages
        // partition the request). No private cards, decisions or seat IDs.
        if let Some(s) = self.work {
            let outcome = if res.status() == StatusCode::REQUEST_TIMEOUT {
                Some("timeout")
            } else {
                s.measured.map(|(kind, _, _)| kind)
            };
            if let Some(outcome) = outcome {
                let mut fields = format!(
                    "outcome={outcome};allowance_us={};active={}",
                    s.allowance_us, s.active
                );
                if let Some((_, us, samples)) = s.measured {
                    fields.push_str(&format!(";elapsed_us={us};samples={samples}"));
                }
                res.headers_mut()
                    .insert("x-pokerlab-search", HeaderValue::from_str(&fields).unwrap());
            }
        }
        res.headers_mut().insert(
            "server-timing",
            HeaderValue::from_str(&timings.join(", ")).unwrap(),
        );
        res
    }
}
