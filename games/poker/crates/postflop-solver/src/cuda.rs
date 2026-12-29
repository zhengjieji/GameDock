use super::{cards::Deck, traverse::Pass, tree::Node, Backend};
#[cfg(all(
    target_arch = "x86_64",
    any(windows, all(target_os = "linux", target_env = "gnu"))
))]
mod compute;
#[cfg(all(
    target_arch = "x86_64",
    any(windows, all(target_os = "linux", target_env = "gnu"))
))]
mod driver;
#[cfg(all(
    target_arch = "x86_64",
    any(windows, all(target_os = "linux", target_env = "gnu"))
))]
pub(super) use compute::Compute as Trainer;
#[cfg(not(all(
    target_arch = "x86_64",
    any(windows, all(target_os = "linux", target_env = "gnu"))
)))]
pub(super) struct Trainer;
#[cfg(not(all(
    target_arch = "x86_64",
    any(windows, all(target_os = "linux", target_env = "gnu"))
)))]
impl Trainer {
    pub fn start(
        _: &Deck,
        _: &Node,
        backend: Backend,
        _: crate::Profile,
    ) -> Result<Option<Self>, String> {
        if backend == Backend::Cuda {
            return Err("CUDA backend unavailable".into());
        }
        Ok(None)
    }
    pub fn step(&mut self, _: Pass) -> Result<(), String> {
        Err("CUDA backend unavailable".into())
    }
    pub fn sync(&mut self, _: &mut Node) -> Result<(), String> {
        Err("CUDA backend unavailable".into())
    }
    pub fn info(&self) -> serde_json::Value {
        serde_json::Value::Null
    }
}
#[cfg(test)]
#[test]
#[ignore = "requires an NVIDIA driver and a compatible GPU"]
fn hardware_equivalence() {
    use serde_json::{json, Value};
    for algorithm in ["cfr_plus", "dcfr"] {
        for (street, num_iter) in [(3, 1), (4, 1), (5, 1), (3, 8), (4, 37), (5, 37)] {
            let mut cfg = json!({"board": &["2d","Tc","3c","4s","Kh"][..street],
      "pot":101,"stack":100,"bets":[50],"algorithm":algorithm,
      "oop":["AhAc","AsKd",{"combo":"4h6h","weight":0.2},"9s9c"],
      "ip":["9s9h","AsAh","KcKs","6c7c","3s4d"],
      "root_only":street==3,"iterations":num_iter,"collect_curve":true,
      "locks":[{"node":0,"combo":"AhAc","strategy":[0.3,0.7]}]});
            if street == 5 {
                cfg["stack"] = json!(700);
                cfg["raises"] = json!([60, 110]);
                cfg["max_raises"] = json!(2);
                cfg["allow_all_in"] = json!(true);
                cfg["locks"][0]["strategy"] = json!([0.3, 0.6, 0.1]);
            }
            if street == 3 {
                cfg["stack"] = json!(40);
            }
            let cpu = crate::solve(&cfg).unwrap();
            cfg["backend"] = json!("cuda");
            let gpu = crate::solve(&cfg).unwrap();
            assert_eq!(gpu["backend"], "cuda");
            let num = |v: &Value| v.as_f64().unwrap();
            let mut max = 0f64;
            for (index, node) in cpu["nodes"].as_array().unwrap().iter().enumerate() {
                for (j, row) in node["combos"].as_array().unwrap().iter().enumerate() {
                    for (a, prob) in row["strategy"].as_array().unwrap().iter().enumerate() {
                        let diff = (num(prob)
                            - num(&gpu["nodes"][index]["combos"][j]["strategy"][a]))
                        .abs();
                        max = max.max(diff);
                    }
                }
            }
            eprintln!("{algorithm} {street}, max policy difference {max:.3e}, CPU EV {}, GPU EV {}, gap {} vs {}, {}",cpu["oop_ev"],gpu["oop_ev"],cpu["gap"],gpu["gap"],gpu["gpu"]);
            for key in ["oop_ev", "ip_ev", "gap"] {
                assert!((num(&cpu[key]) - num(&gpu[key])).abs() < 1e-6);
            }
            if street == 3 {
                let a = &cpu["flop_quality"]["0"];
                let b = &gpu["flop_quality"]["0"];
                for key in ["oop_gain", "ip_gain"] {
                    assert!((num(&a[key]) - num(&b[key])).abs() < 1e-6);
                }
                for (index, row) in a["rows"].as_array().unwrap().iter().enumerate() {
                    let other = b["rows"][index].as_array().unwrap();
                    assert_eq!(row[0], other[0]);
                    for (i, ev) in row.as_array().unwrap().iter().enumerate().skip(1) {
                        assert!((num(ev) - num(&other[i])).abs() < 1e-6);
                    }
                }
            }
            assert!(max < 1e-6);
        }
    }
}
