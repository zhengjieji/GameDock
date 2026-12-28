//! A stateless preflop question, answer, or explicit range inspection.
use super::{prepare, read_present, Move, Prepared, Request};
use arena_core::{Hand, Stakes, StudyAction};
use serde::Deserialize;
use serde_json::{json, Map, Value};

#[derive(Deserialize)]
struct Drill {
    // Pass every remaining field through the same strict parser as /book.
    #[serde(flatten)]
    book: Map<String, Value>,
    #[serde(default, deserialize_with = "read_present")]
    answer: Option<Move>,
    #[serde(default, deserialize_with = "read_present")]
    include_to: Option<u64>,
    #[serde(default, deserialize_with = "read_present")]
    second_to: Option<u64>,
    #[serde(default)]
    inspect: bool,
    #[serde(default, deserialize_with = "read_present")]
    deal_seed: Option<u64>,
    #[serde(default, deserialize_with = "read_present")]
    seed: Option<u64>,
    #[serde(default, deserialize_with = "read_present")]
    training_seed: Option<u64>,
    #[serde(default, deserialize_with = "read_present")]
    max_samples: Option<usize>,
    #[serde(default, deserialize_with = "read_present")]
    range_samples: Option<usize>,
    #[serde(default, deserialize_with = "read_present")]
    precision_samples: Option<usize>,
    #[serde(default)]
    robust: bool,
    #[serde(default)]
    branch_check: bool,
    #[serde(default, deserialize_with = "read_present")]
    budget_ms: Option<u64>,
    #[serde(default)]
    stress: bool,
    #[serde(default)]
    adaptive: bool,
}

pub(crate) fn run(input: &Value) -> Result<Value, String> {
    // Serde structs may otherwise accept positional JSON arrays as moves.
    if input.get("answer").is_some_and(|a| !a.is_object())
        || input["history"]
            .as_array()
            .is_some_and(|h| h.iter().any(|m| !m.is_object()))
    {
        return Err("答案和每步历史必须为行动对象".into());
    }
    let drill = Drill::deserialize(input).map_err(|e| e.to_string())?;
    if drill.branch_check && !drill.robust {
        return Err("换应对模型需要同时开启 robust".into());
    }
    if drill.robust || drill.precision_samples.is_some() {
        if drill.robust && drill.precision_samples.is_some() {
            return Err("换策略比较与单手精算不能同时指定".into());
        }
        if drill
            .precision_samples
            .is_some_and(|n| !matches!(n, 32_768 | 131_072))
            || !drill.inspect
            || !drill.adaptive
            || drill.stress
            || drill.range_samples.is_some()
            || drill.max_samples.is_some()
            || drill.budget_ms.is_some()
            || drill.book.get("table") == Some(&Value::Bool(true))
        {
            return Err("精算或换策略比较须启用 inspect、adaptive。单手精算取 32768 或 131072 组。不能附加范围、常规估值或复核选项".into());
        }
    }
    if let Some(n) = drill.range_samples {
        if !matches!(n, 256 | 1024 | 4096)
            || !drill.inspect
            || !drill.adaptive
            || drill.stress
            || drill.max_samples.is_some()
            || drill.budget_ms.is_some()
            || drill.book.get("table") == Some(&Value::Bool(true))
        {
            return Err("范围估值须启用 inspect、adaptive，每类取 256、1024 或 4096 组，不支持组合估值或附加复核选项".into());
        }
    }
    let seed = drill.seed.unwrap_or(42);
    if drill
        .training_seed
        .is_some_and(|s| !drill.adaptive || s >= 1 << 53)
    {
        return Err("训练种子须为非负安全整数并启用 adaptive".into());
    }
    let samples = drill.max_samples.unwrap_or(2000);
    let budget = drill.budget_ms.unwrap_or(1800);
    if seed >= 1 << 53 || !(1..=10000).contains(&samples) || !(1..=2000).contains(&budget) {
        return Err("种子必须是非负安全整数，样本上限为 1–10000，时限为 1–2000 毫秒".into());
    }
    let mut book = drill.book;
    if let Some(s) = drill.deal_seed {
        if s >= 1 << 53 || drill.inspect || drill.answer.is_some() || book.contains_key("hero") {
            return Err("发牌种子须为非负安全整数，仅限未指定 hero 的出题请求".into());
        }
        // Reuse /book's strict input parser. No card is fixed until after
        // replaying the public line and sampling all seats together.
        book.insert("hero".into(), Value::String(String::new()));
    }
    let mut q: Request = serde_json::from_value(Value::Object(book)).map_err(|e| e.to_string())?;
    if let Some(s) = drill.deal_seed {
        let (hand, _) = super::replay(
            q.players,
            q.sb,
            q.bb,
            q.ante,
            q.buy_in,
            q.stacks.clone(),
            &q.history,
        )?;
        q.hero = super::response::deal_actor(&hand, s)?
            .map(super::ranges::card)
            .concat();
    }
    let p = prepare(&q)?;
    if drill.inspect && drill.answer.is_some() {
        return Err("查看组合收益时不能同时提交答案".into());
    }
    let book = p.book((drill.answer.is_some() || drill.inspect) && q.table)?;
    // The book emits its entire legal menu in fixed order, including zero
    // frequency actions. Never sort or filter it by the actor's hand strength.
    let mut choices: Vec<_> = book["actions"]
        .as_array()
        .ok_or("缺少翻前行动")?
        .iter()
        .map(|a| json!({"action":a["action"],"to":a["to"]}))
        .collect();
    // A second attempt keeps the previous custom size even when the
    // player chooses a different action. This keeps the training tree fixed.
    let built_in = choices.len();
    if drill.second_to.is_some() && drill.include_to.is_none() {
        return Err("第二个自选金额须与第一个金额一起提交".into());
    }
    for to in [drill.include_to, drill.second_to].into_iter().flatten() {
        let extra = normalize(
            Move {
                action: "raise_to".into(),
                to,
            },
            &p,
        )?;
        if !choices.contains(&extra) {
            choices.push(extra);
        }
    }
    let seats: Vec<_> = p.view["seats"]
        .as_array()
        .ok_or("缺少座位")?
        .iter()
        .map(|s| json!({"state":s["state"],"stack":s["stack"],"paid":s["paid"],"bet":s["bet"]}))
        .collect();
    let mut out = json!({
        "position":{"actor":p.actor,"pot":p.view["pot"],"seats":seats,"legal":p.view["legal"],
            "board":[],"street":"preflop"},
        "actors":p.actors,"hero":q.hero
    });
    if let Some(answer) = drill.answer {
        let answer = normalize(answer, &p)?;
        if !choices.contains(&answer) {
            if answer["action"] != "raise_to" {
                return Err("该局面不能执行所选行动".into());
            }
            if choices.len() >= built_in + 2 {
                return Err("每题最多添加两个自选加注总额，请替换其中一项后再作答".into());
            }
            choices.push(answer.clone());
        }
        out["answer"] = answer;
    }
    if drill.inspect || out.get("answer").is_some() {
        if drill.inspect {
            out["inspected"] = Value::Bool(true);
        }
        if drill.robust {
            let hand = study_hand(q, &p)?;
            let (ordinary, branch) = super::response::adaptive::compare_responses(
                &hand,
                p.actor,
                seed,
                drill.training_seed.unwrap_or(seed),
                &choices,
                drill.branch_check,
            )?;
            out["robust"] = ordinary;
            if let Some(check) = branch {
                out["branch_check"] = check;
            }
            out["choices"] = Value::Array(choices);
            return Ok(out);
        }
        if let Some(n) = drill.precision_samples {
            let hand = study_hand(q, &p)?;
            out["precision"] = super::response::adaptive::precision_evaluation(
                &hand,
                p.actor,
                seed,
                drill.training_seed.unwrap_or(seed),
                n,
                &choices,
            )?;
            out["choices"] = Value::Array(choices);
            return Ok(out);
        }
        if let Some(n) = drill.range_samples {
            let hand = study_hand(q, &p)?;
            out["range_eval"] = super::response::adaptive::range_evaluation(
                &hand,
                p.actor,
                seed,
                drill.training_seed.unwrap_or(seed),
                n,
                &choices,
            )?;
            out["choices"] = Value::Array(choices);
            return Ok(out);
        }
        let totals: Vec<_> = choices
            .iter()
            .filter(|a| a["action"] == "raise_to")
            .map(|a| a["to"].as_u64().ok_or("缺少加注总额"))
            .collect::<Result<_, _>>()?;
        let hand = study_hand(q, &p)?;
        let stress = drill.stress && choices.iter().any(|m| m["action"] == "all_in");
        let compare = if stress {
            arena_bots::explain_actions
        } else {
            arena_bots::review_actions
        };
        let result = compare(&hand, p.actor, seed, budget, samples, &totals)?;
        out["evaluation"] = evaluation(&result, &choices)?;
        if out["evaluation"]["review_ready"] == true {
            let checks = preflop_checks(
                &hand,
                p.actor,
                seed,
                samples,
                &choices,
                drill
                    .adaptive
                    .then_some(drill.training_seed.unwrap_or(seed)),
                stress.then_some(&result),
            );
            if let Some(check) = checks.shove {
                out["jam_check"] = check?;
            }
            match checks.adaptive {
                Some(Ok(report)) => out["adaptive"] = report,
                Some(Err(e)) => out["adaptive_error"] = Value::String(e),
                None => {}
            }
        }
        out["book"] = book;
    }
    out["choices"] = Value::Array(choices);
    Ok(out)
}

/// Independent models after a completed baseline review. Each uses
/// its original seed, sample budget and private scratch state. A missing
/// training seed disables self play. Only a requested shove check needs
/// the baseline explanation.
#[derive(Default)]
pub struct PreflopChecks {
    pub adaptive: Option<Result<Value, String>>,
    pub shove: Option<Result<Value, String>>,
}

pub fn preflop_checks(
    hand: &Hand,
    actor: usize,
    seed: u64,
    samples: usize,
    choices: &[Value],
    training_seed: Option<u64>,
    explanation: Option<&Value>,
) -> PreflopChecks {
    let train = || {
        training_seed.map(|fit| {
            crate::adaptive_preflop_with_training_seed(hand, actor, seed, fit, samples, choices)
        })
    };
    let check = || explanation.map(|base| jam_check(hand, actor, seed, samples, base));
    if training_seed.is_some()
        && explanation.is_some()
        && std::thread::available_parallelism().is_ok_and(|n| n.get() > 2)
    {
        return std::thread::scope(|scope| {
            let worker = std::thread::Builder::new().spawn_scoped(scope, check);
            let adaptive = train();
            let shove = match worker {
                Ok(job) => job
                    .join()
                    .unwrap_or_else(|_| Some(Err("全压复核线程异常".into()))),
                Err(_) => check(),
            };
            PreflopChecks { adaptive, shove }
        });
    }
    PreflopChecks {
        adaptive: train(),
        shove: check(),
    }
}

/// Compare a completed, explained preflop rollout with independent shove
/// responses on the identical hand. No later cards or private opponent hands
/// are used from a replay. The sample limit applies to the independent run.
pub fn jam_check(
    hand: &Hand,
    actor: usize,
    seed: u64,
    samples: usize,
    result: &Value,
) -> Result<Value, String> {
    // "fold" takes precedence over "check" and excludes calls and
    // raises. After a shove it means every pending opponent declined.
    let id = result["actions"]
        .as_array()
        .and_then(|rows| rows.iter().position(|r| r["action"] == "all_in"))
        .ok_or("缺少全压选项")?;
    let count = result["explanation"]["responses"][id]["branches"]
        .as_array()
        .and_then(|rows| rows.iter().find(|r| r["response"] == "fold"))
        .and_then(|r| r["count"].as_u64())
        .ok_or("缺少全压后弃牌样本")?;
    let total = result["samples"]
        .as_u64()
        .filter(|n| *n > 0)
        .ok_or("缺少完整模拟")?;
    let mut check = super::response::study(hand, actor, seed, samples)?;
    check["base_all_fold_frequency"] = json!(count as f64 / total as f64);
    Ok(check)
}

fn normalize(m: Move, p: &Prepared) -> Result<Value, String> {
    let seat = &p.view["seats"][p.actor];
    let legal = &p.view["legal"];
    let stack = seat["stack"].as_u64().ok_or("缺少筹码")?;
    let cap = stack + seat["bet"].as_u64().ok_or("缺少本街投入")?;
    let call = legal["call_add"].as_u64().ok_or("缺少跟注金额")?;
    if m.action == "raise_to" {
        if legal["all_in"] == true && stack > call && m.to == cap {
            return Ok(json!({"action":"all_in","to":0}));
        }
        if !legal["min_raise_to"]
            .as_u64()
            .is_some_and(|lo| (lo..cap).contains(&m.to))
        {
            return Err("输入的本街加注总额不合法".into());
        }
    } else if m.to != 0 {
        return Err("仅 raise_to 可指定目标总额".into());
    } else if m.action == "all_in" && stack == call {
        return Ok(json!({"action":"call","to":0}));
    }
    Ok(json!({"action":m.action,"to":m.to}))
}

pub(super) fn study_hand(q: Request, p: &Prepared) -> Result<Hand, String> {
    // Never sample from the synthetic deal used to discover the acting seat.
    // Reconstruct with the student's actual holding and the public prefix.
    let history: Vec<_> = p
        .actors
        .iter()
        .zip(q.history)
        .map(|(&seat, m)| StudyAction {
            seat,
            action: m.action,
            to: m.to,
        })
        .collect();
    let stacks = q
        .stacks
        .or_else(|| q.buy_in.map(|amount| vec![amount; q.players]))
        .ok_or("缺少起始筹码")?;
    Hand::from_study(
        stacks,
        q.players.saturating_sub(3),
        Stakes {
            sb: q.sb,
            bb: q.bb,
            ante: q.ante,
            ..Default::default()
        },
        p.actor,
        p.hole,
        &[],
        &history,
    )
}

fn evaluation(raw: &Value, choices: &[Value]) -> Result<Value, String> {
    let mut actions = Vec::new();
    if raw["review_ready"] == true {
        // The rollout engine adds its own sizes. Project both axes of the
        // comparison matrices back to the exact options shown in this drill.
        let rows = raw["actions"].as_array().ok_or("缺少模拟结果")?;
        let indices: Vec<_> = choices
            .iter()
            .map(|a| {
                rows.iter()
                    .position(|r| r["action"] == a["action"] && r["to"] == a["to"])
                    .ok_or("模拟结果缺少所选行动")
            })
            .collect::<Result<_, _>>()?;
        for &i in &indices {
            let r = &rows[i];
            let mut row = json!({"action":r["action"],"to":r["to"],"ev":r["ev"],"se":r["se"]});
            for key in ["difference_se", "difference_loo"] {
                let values = r[key]
                    .as_array()
                    .filter(|v| v.len() == rows.len())
                    .ok_or("配对数据不完整")?;
                row[key] = Value::Array(indices.iter().map(|&j| values[j].clone()).collect());
            }
            actions.push(row);
        }
    }
    Ok(json!({
        "method":"paired_rollout","review_ready":raw["review_ready"],"review_status":raw["review_status"],
        "range_model":raw["range_model"],"range_basis":raw["range_basis"],"samples":raw["samples"],
        "seed":raw["seed"],"elapsed_ms":raw["elapsed_ms"],"stop_reason":raw["stop_reason"],
        "actions":actions
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn precision_never_leaks_answers_or_ignores_incompatible_requests() {
        let base = json!({"players":2,"sb":1,"bb":2,"buy_in":100,"history":[],"hero":"AsKs",
            "seed":91,"training_seed":42,"inspect":true,"adaptive":true,"precision_samples":32768});
        for (field, value) in [
            ("second_to", json!(13)),
            ("precision_samples", Value::Null),
            ("precision_samples", json!(10000)),
            ("precision_samples", json!(65536)),
            ("precision_samples", json!(131073)),
            ("inspect", json!(false)),
            ("adaptive", json!(false)),
            ("table", json!(true)),
            ("max_samples", json!(1)),
            ("range_samples", json!(256)),
            ("stress", json!(true)),
            ("deal_seed", json!(1)),
            ("answer", json!({"action":"fold","to":0})),
            ("budget_ms", json!(2000)),
            ("seed", json!(1u64 << 53)),
            ("training_seed", json!(1u64 << 53)),
        ] {
            let mut q = base.clone();
            q[field] = value;
            assert!(run(&q).is_err(), "{field}");
        }
    }

    #[test]
    fn joint_deal_exposes_only_the_standard_question_and_replays_as_an_explicit_hand() {
        for players in 2..=9 {
            let mut history = vec![json!({"action":"raise_to","to":21})];
            history.extend((2..players).map(|_| json!({"action":"fold"})));
            let stacks: Vec<_> = (0..players).map(|i| 100 + 9 * i).collect();
            let mut q = json!({
                "players":players,"sb":3,"bb":7,"ante":2,"stacks":stacks,
                "history":history,"include_to":43,"deal_seed":(1u64 << 53) - 1,
                "table":true,"stress":true,"adaptive":true,"training_seed":0
            });
            let question = crate::study("preflop_drill", &q).unwrap();
            assert_eq!(question["position"]["actor"], players - 1);
            assert_eq!(question.as_object().unwrap().len(), 4);
            assert!(question["position"]["seats"]
                .as_array()
                .unwrap()
                .iter()
                .all(|seat| seat.get("cards").is_none()));
            assert!(question["choices"].as_array().unwrap().iter().all(|a| a
                .as_object()
                .unwrap()
                .len()
                == 2));
            q["seed"] = json!(9);
            q["training_seed"] = json!(88);
            assert_eq!(run(&q).unwrap(), question);
            q.as_object_mut().unwrap().remove("deal_seed");
            q["hero"] = question["hero"].clone();
            assert_eq!(run(&q).unwrap(), question);
            // The revealed cards can be submitted as an ordinary answer.
            q["adaptive"] = json!(false);
            q.as_object_mut().unwrap().remove("training_seed");
            q["stress"] = json!(false);
            q["max_samples"] = json!(16);
            q["answer"] = json!({"action":"call"});
            let answered = run(&q).unwrap();
            for field in ["hero", "actors", "position", "choices"] {
                assert_eq!(answered[field], question[field]);
            }
        }
    }

    #[test]
    fn three_bet_question_matches_exact_joint_reach_including_heroes_open() {
        use arena_bots::book::{class, embedded};
        let mut q = json!({"players":2,"sb":1,"bb":2,"buy_in":200,
            "history":[{"action":"raise_to","to":6},{"action":"raise_to","to":18}]});
        let history: Vec<Move> = serde_json::from_value(q["history"].clone()).unwrap();
        let (hand, actors) = super::super::replay(2, 1, 2, 0, Some(200), None, &history).unwrap();
        assert_eq!(actors, [0, 1]);
        assert_eq!(hand.actor(), Some(0));
        let line = hand.observations().unwrap();
        let book = embedded().unwrap();
        let [open, reraise] = [0, 1].map(|i| {
            let p = book.preflop_likelihoods(&line[i]);
            let peak = p.iter().copied().fold(0., f64::max);
            p.map(|x| (x / peak).powf(0.93).max(0.002))
        });
        // Independently enumerate all 1,624,350 compatible SB/BB pairs.
        // Track two broadway cards (including pairs), both with and without
        // the SB's earlier raise. Conditioning only on the BB must fail.
        let broadway = |cards: [u8; 2]| cards.iter().all(|c| *c >= 32);
        let pairs: Vec<_> = (0..52).flat_map(|b| (0..b).map(move |a| [a, b])).collect();
        let mut mass = [0., 0.];
        let mut no_open = [0., 0.];
        for &hero in &pairs {
            let compatible: f64 = pairs
                .iter()
                .filter(|[a, b]| !hero.contains(a) && !hero.contains(b))
                .map(|&cards| reraise[class(cards)])
                .sum();
            let bucket = usize::from(broadway(hero));
            mass[bucket] += open[class(hero)] * compatible;
            no_open[bucket] += compatible;
        }
        let expected = mass[1] / (mass[0] + mass[1]);
        let unconditioned = no_open[1] / (no_open[0] + no_open[1]);
        const N: usize = 2048;
        let mut hits = 0;
        for seed in 0..N {
            q["deal_seed"] = json!(seed);
            let question = run(&q).unwrap();
            let s = question["hero"].as_str().unwrap().as_bytes();
            let cards = [
                crate::parse(&s[..2]).unwrap(),
                crate::parse(&s[2..]).unwrap(),
            ];
            assert_ne!(cards[0], cards[1]);
            hits += usize::from(broadway(cards));
        }
        let observed = hits as f64 / N as f64;
        let tolerance = 5. * (expected * (1. - expected) / N as f64).sqrt();
        assert!(expected - unconditioned > tolerance);
        assert!(
            (observed - expected).abs() < tolerance,
            "observed {observed}, exact {expected}, ignoring opener {unconditioned}"
        );
    }

    #[test]
    fn deal_seed_is_strictly_question_only() {
        let base = json!({"players":2,"sb":1,"bb":2,"buy_in":100,"deal_seed":0});
        assert!(run(&base).is_ok());
        assert!(run(&json!({"players":2,"sb":1,"bb":2,"buy_in":100})).is_err());
        for extra in [
            json!({"deal_seed":null}),
            json!({"deal_seed":true}),
            json!({"deal_seed":"0"}),
            json!({"deal_seed":1u64 << 53}),
            json!({"deal_seed":-1}),
            json!({"deal_seed":0.5}),
            json!({"hero":"AsKd"}),
            json!({"hero":null}),
            json!({"inspect":true}),
            json!({"answer":{"action":"fold"}}),
            json!({"answer":null}),
            json!({"history":[{"action":"call"},{"action":"check"}]}),
            json!({"history":[{"action":"fold"}]}),
            json!({"opponents":["AsAd"]}),
            json!({"board":["5h","Ad","Tc"]}),
        ] {
            let mut q = base.clone();
            q.as_object_mut()
                .unwrap()
                .extend(extra.as_object().unwrap().clone());
            assert!(run(&q).is_err(), "{extra}");
        }
    }

    #[test]
    fn blind_question_uses_real_posts_and_a_hand_independent_menu() {
        for n in 2usize..=9 {
            let mut q = json!({"players":n,"sb":3,"bb":7,"ante":2,"buy_in":91,
                "hero":"7c2d","table":true});
            let mut question = crate::study("preflop_drill", &q).unwrap();
            let seats: Vec<_> = (0..n)
                .map(|i| {
                    let bet = if i == n - 2 {
                        3
                    } else if i == n - 1 {
                        7
                    } else {
                        0
                    };
                    json!({"state":"active","bet":bet,"paid":2+bet,"stack":89-bet})
                })
                .collect();
            assert_eq!(
                question,
                json!({
                    "actors":[], "hero":"7c2d",
                    "position":{"actor":0, "board":[], "street":"preflop", "pot":10+2*n, "seats":seats,
                        "legal":{"call_add":if n==2 {4}else{7},"check":false,"all_in":true,
                            "min_raise_to":14,"max_raise_to":89}},
                    "choices":[{"action":"fold","to":0},{"action":"call","to":0},
                        {"action":"raise_to","to":16},{"action":"raise_to","to":23},{"action":"all_in","to":0}]
                })
            );
            q["hero"] = json!("AhAd");
            question["hero"] = q["hero"].clone();
            assert_eq!(run(&q).unwrap(), question);
        }
    }

    #[test]
    fn custom_total_and_pair_errors_match_a_direct_deal_with_the_specified_cards() {
        let stacks = vec![77, 180, 240, 125, 170, 200];
        let mut q = json!({"players":6,"sb":3,"bb":7,"ante":2,"stacks":stacks,"hero":"AsKd",
            "table":true,"history":[{"action":"fold"},{"action":"raise_to","to":17},{"action":"call"}]});
        let book = super::super::lookup(&q).unwrap();
        let question = run(&q).unwrap();
        assert_eq!(question["actors"], json!([0, 1, 2]));
        assert_eq!(question["position"]["actor"], 3);
        assert_eq!(question["position"]["pot"], 56);
        assert_eq!(
            question["position"]["seats"][0],
            json!({"bet":0,"paid":2,"stack":75,"state":"folded"})
        );
        assert_eq!(question["position"]["legal"]["min_raise_to"], 27);
        q["answer"] = json!({"action":"raise_to","to":41});
        q["max_samples"] = json!(24);
        let result = run(&q).unwrap();
        assert_eq!(result["book"], book);
        assert_eq!(result["position"], question["position"]);
        assert_eq!(result["answer"], q["answer"]);
        let choices = result["choices"].as_array().unwrap();
        assert_eq!(
            &choices[..choices.len() - 1],
            question["choices"].as_array().unwrap()
        );
        assert_eq!(choices.last().unwrap(), &q["answer"]);
        let report = &result["evaluation"];
        assert_eq!(report["seed"], 42);
        assert_eq!(report["samples"], 24);
        assert_eq!(report["review_ready"], true);
        assert_eq!(report["range_basis"], "public_actions");
        let moves =
            [(0, "fold", 0), (1, "raise_to", 17), (2, "call", 0)].map(|(seat, action, to)| {
                StudyAction {
                    seat,
                    action: action.into(),
                    to,
                }
            });
        let hand = Hand::from_study(
            stacks,
            3,
            Stakes {
                sb: 3,
                bb: 7,
                ante: 2,
                ..Default::default()
            },
            3,
            [51, 45],
            &[],
            &moves,
        )
        .unwrap(); // As Kd
        let amounts: Vec<_> = choices
            .iter()
            .filter(|a| a["action"] == "raise_to")
            .map(|a| a["to"].as_u64().unwrap())
            .collect();
        let direct = arena_bots::review_actions(&hand, 3, 42, 1800, 24, &amounts).unwrap();
        let all = direct["actions"].as_array().unwrap();
        let index = |choice: &Value| {
            all.iter()
                .position(|a| a["action"] == choice["action"] && a["to"] == choice["to"])
                .unwrap()
        };
        let rows = report["actions"].as_array().unwrap();
        assert_eq!(rows.len(), choices.len());
        for (row, choice) in rows.iter().zip(choices) {
            let raw = &all[index(choice)];
            assert!(row.get("frequency").is_none());
            for key in ["action", "to", "ev", "se"] {
                assert_eq!(row[key], raw[key]);
            }
            for key in ["difference_se", "difference_loo"] {
                assert_eq!(row[key].as_array().unwrap().len(), choices.len());
                for (j, other) in choices.iter().enumerate() {
                    assert_eq!(row[key][j], raw[key][index(other)]);
                }
            }
        }
    }

    #[test]
    fn short_jam_does_not_reopen_betting_and_short_call_is_not_a_raise() {
        let mut q = json!({"players":3,"sb":1,"bb":2,"stacks":[100,9,100],"hero":"QcQh",
            "history":[{"action":"raise_to","to":6}],"seed":5,"max_samples":16,"answer":{"action":"raise_to","to":9}});
        let short = run(&q).unwrap();
        assert!(short["position"]["legal"]["min_raise_to"].is_null());
        assert_eq!(short["answer"], json!({"action":"all_in","to":0}));
        assert_eq!(
            short["choices"],
            json!([{"action":"fold","to":0},{"action":"call","to":0},{"action":"all_in","to":0}])
        );
        q["answer"] = json!({"action":"all_in"});
        assert_eq!(
            run(&q).unwrap()["evaluation"]["actions"],
            short["evaluation"]["actions"]
        );
        q["history"] = json!([{"action":"raise_to","to":6},{"action":"all_in"},{"action":"call"}]);
        assert!(run(&q).is_err());
        q["answer"] = json!({"action":"call"});
        let closed = run(&q).unwrap();
        assert_eq!(closed["position"]["actor"], 0);
        assert_eq!(closed["position"]["legal"]["call_add"], 3);
        assert_eq!(
            closed["choices"],
            json!([{"action":"fold","to":0},{"action":"call","to":0}])
        );

        let mut hu = json!({"players":2,"sb":1,"bb":2,"stacks":[100,9],"hero":"Jd7s",
            "history":[{"action":"all_in"}],"max_samples":16,"answer":{"action":"all_in"}});
        let call = run(&hu).unwrap();
        assert_eq!(call["answer"], json!({"action":"call","to":0}));
        assert_eq!(call["choices"], closed["choices"]);
        assert_eq!(call["position"]["legal"]["call_add"], 7);
        hu["answer"] = json!({"action":"raise_to","to":9});
        assert!(run(&hu).is_err());
    }

    #[test]
    fn big_blind_option_and_low_sample_retry() {
        let mut q = json!({"players":2,"sb":1,"bb":2,"buy_in":100,"hero":"AdQh",
            "history":[{"action":"call"}],"answer":{"action":"check"},"max_samples":1,"seed":0});
        let partial = run(&q).unwrap();
        assert_eq!(partial["choices"][0], json!({"action":"check","to":0}));
        assert_eq!(partial["answer"], partial["choices"][0]);
        assert_eq!(partial["evaluation"]["review_ready"], false);
        assert_eq!(
            partial["evaluation"]["review_status"],
            "insufficient_samples"
        );
        assert_eq!(partial["evaluation"]["actions"], json!([]));
        assert!(partial["book"].get("table").is_none());
        q["max_samples"] = json!(16);
        let retried = run(&q).unwrap();
        assert_eq!(retried["evaluation"]["review_ready"], true);
        assert_eq!(retried["choices"], partial["choices"]);
        q["answer"] = json!({"action":"raise_to","to":100});
        let jam = run(&q).unwrap();
        assert_eq!(jam["answer"], json!({"action":"all_in","to":0}));
        assert_eq!(jam["choices"], partial["choices"]);
        for action in ["fold", "call"] {
            q["answer"] = json!({"action":action});
            assert!(run(&q).is_err());
        }
    }

    #[test]
    fn rejects_invalid_spots_parameters_and_answers() {
        let base = json!({"players":2,"sb":1,"bb":2,"buy_in":100,"hero":"8c8d"});
        for extra in [
            json!({"players":1}),
            json!({"players":10}),
            json!({"sb":3}),
            json!({"ante":98}),
            json!({"stacks":[20,20]}),
            json!({"hero":"AsAs"}),
            json!({"hero":"AS🐟"}),
            json!({"hero":null}),
            json!({"token":"private"}),
            json!({"board":["Ah","Qs","9s"]}),
            json!({"max_samples":0}),
            json!({"max_samples":10001}),
            json!({"max_samples":null}),
            json!({"stress":null}),
            json!({"stress":1}),
            json!({"budget_ms":0}),
            json!({"budget_ms":2001}),
            json!({"seed":-1}),
            json!({"seed":1u64<<53}),
            json!({"seed":null}),
            json!({"table":1}),
            json!({"history":[{"action":"check"}]}),
            json!({"history":[{"action":"fold"}]}),
            json!({"history":[{"action":"call"},{"action":"check"}]}),
            json!({"history":[["call"]]}),
            json!({"history":[{"action":"call","to":1}]}),
            json!({"answer":null}),
            json!({"answer":["call",0]}),
            json!({"answer":{"action":"muck"}}),
            json!({"answer":{"action":"call","seat":1}}),
            json!({"answer":{"action":"check"}}),
            json!({"answer":{"action":"call","to":2}}),
            json!({"answer":{"action":"raise_to"}}),
            json!({"answer":{"action":"raise_to","to":3}}),
            json!({"answer":{"action":"raise_to","to":101}}),
        ] {
            let mut q = base.clone();
            q.as_object_mut()
                .unwrap()
                .extend(extra.as_object().unwrap().clone());
            assert!(run(&q).is_err(), "{extra}");
        }
    }
}
