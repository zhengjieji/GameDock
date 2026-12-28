//! Cooperative, absolute-deadline play with transferable complete prefixes.
use super::*;
use std::sync::Arc;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum PlayModel {
    Legacy,
    ConditionedV1,
    ConditionedV2,
    ConditionedV3,
}

/// The caller owns the deadline. Time spent waiting for a worker is never
/// restored as additional search time. Use at most 10,000 outer deals.
#[derive(Clone, Copy, Debug)]
pub struct TimedSearch {
    pub seed: u64,
    pub deadline: Instant,
    pub max_samples: usize,
    pub model: PlayModel,
    pub use_book: bool,
    pub include_to: Option<u64>,
}

/// A complete comparison that can be scored on a separate thread. Contains
/// neither the game nor hypothetical cards. The caller chooses which prefix
/// to materialize. No JSON or policy draw is needed to publish a new one.
pub struct PlaySnapshot {
    score: Arc<Scorecard>,
    samples: usize,
    elapsed: Duration,
    rng: StdRng,
    // One allocation. Means and second central sums for each candidate,
    // then just the second central sums of the strict lower triangle.
    numbers: Vec<f64>,
}

impl PlaySnapshot {
    fn capture(score: &Arc<Scorecard>, batch: &Batch, rng: &StdRng, elapsed: Duration) -> Self {
        let stats = &batch.stats;
        let n = stats.results.len();
        let mut numbers = Vec::with_capacity(n * 2 + n * (n - 1) / 2);
        for row in &stats.results {
            numbers.extend([row.mean, row.m2]);
        }
        for (i, row) in stats.paired.iter().enumerate() {
            numbers.extend(row[..i].iter().map(|s| s.m2));
        }
        Self {
            score: Arc::clone(score),
            samples: batch.samples,
            elapsed,
            rng: rng.clone(),
            numbers,
        }
    }

    pub fn samples(&self) -> usize {
        self.samples
    }

    /// Uses the exact scoring formula and random draw that stopping on this
    /// sample would have used. Waiting for a consumer adds no elapsed time.
    pub fn into_value(mut self) -> Value {
        let mut stats = Moments::new(self.score.actions.len(), false);
        let mut values = self.numbers.into_iter();
        for row in &mut stats.results {
            row.mean = values.next().unwrap();
            row.m2 = values.next().unwrap();
        }
        for (i, row) in stats.paired.iter_mut().enumerate() {
            for pair in &mut row[..i] {
                pair.m2 = values.next().unwrap();
            }
        }
        let mut out = self.score.value(&stats, self.samples, &mut self.rng);
        out["elapsed_ms"] = json!(self.elapsed.as_secs_f64() * 1000.);
        out
    }
}

/// Publish the eighth complete comparison, then the latest after another
/// 128 deals or four milliseconds, and the fully completed run. No partial
/// observation is published. A callback runs synchronously on the search
/// worker and should hand off the snapshot without blocking.
pub fn search_until(
    hand: &Hand,
    viewer: usize,
    options: TimedSearch,
    mut publish: impl FnMut(PlaySnapshot),
) -> Result<Value, String> {
    let start = Instant::now();
    if start >= options.deadline {
        return Err("搜索截止时间已到".into());
    }
    if !(1..=10_000).contains(&options.max_samples) {
        return Err("搜索样本上限为 1–10000".into());
    }
    let window = Window {
        start,
        deadline: options.deadline,
        seed: options.seed,
        max_samples: options.max_samples,
    };
    let model = Model {
        use_book: options.use_book,
        include_to: options.include_to.as_slice(),
        conditioned: match options.model {
            PlayModel::Legacy => Method::Off,
            PlayModel::ConditionedV1 => Method::Original,
            PlayModel::ConditionedV2 => Method::Integrated,
            PlayModel::ConditionedV3 => Method::Coordinated,
        },
    };
    evaluate(hand, viewer, window, model, Some(&mut publish))
}

pub(super) fn play(
    game: &Evaluation<'_>,
    rng: &mut StdRng,
    score: Scorecard,
    window: Window,
    publish: &mut dyn FnMut(PlaySnapshot),
) -> Result<Value, String> {
    let score = Arc::new(score);
    let mut previous = window.start;
    let mut last = 0;
    let batch = game.timed_batch(&score.actions, rng, &window, |batch, stream, now| {
        if last == 0
            || batch.samples == window.max_samples
            || batch.samples - last >= 128
            || now.duration_since(previous) >= Duration::from_millis(4)
        {
            let snapshot = PlaySnapshot::capture(&score, batch, stream, now - window.start);
            if Instant::now() < window.deadline {
                previous = now;
                last = batch.samples;
                publish(snapshot);
            }
        }
    })?;
    let mut result = score.value(&batch.stats, batch.samples, rng);
    result["elapsed_ms"] = json!(window.start.elapsed().as_secs_f64() * 1000.);
    Ok(result)
}
