"""Verify and summarize the two paired studies, using only Python's standard library.

Run from the repository root after capturing the two Rust tests separately.
  cargo test --release --locked --offline -p strategy-engine --lib defender_transfer -- --ignored --nocapture > .build-tools/defense25.log
  cargo test --release --locked --offline -p strategy-engine --lib paired_layer_fairness -- --ignored --nocapture > .build-tools/layer25.log
  python -B tests/preflop_defense.py

The original JSON payloads are retained. Only the paired effects are pooled.
"""
import argparse
import json
import math
from pathlib import Path
from statistics import fmean, stdev


ROOT = Path(__file__).resolve().parents[1]
DOCS = ROOT / "docs"
ARMS = ["v24", "price", "split", "both"]
REFERENCES = ["v24", "both", "equal_reference_mix"]
LAYER_ARMS = ["baseline", "hero", "others", "all"]
PAIRS = [(1, 0), (3, 2), (2, 0), (3, 1), (3, 0)]
NOTES = {
    "mean_bb": "Each listed case has equal weight, including zeros. Values are per initial deal.",
    "conditional_se_bb": "sqrt(sum(case paired SE squared)) / cases. Independent deal streams across "
                         "cases, conditional on fitted policies. Excludes training uncertainty.",
    "across_case_se_bb": "Sample standard deviation of case means / sqrt(cases). Descriptive only. "
                         "Cases are fixed, not a random sample of online games.",
    "leave_one_case_out_bb": "Minimum and maximum equal-weight means after dropping one entire case. "
                             "Within each raw record the omission instead drops a single deal.",
    "scope": "One training seed per fit and case. Contrasts on the same case share deals. "
             "No claim of equilibrium, general win rate or improvement of a full release.",
}


def require(ok, message):
    if not ok:
        raise ValueError(message)


def near(x, y):
    require(math.isclose(x, y, abs_tol=1e-9, rel_tol=1e-10), f"{x} differs from {y}")


def distinct(pairs):
    obj = dict(pairs)
    require(len(obj) == len(pairs), "duplicate field")
    return obj


def parse(path, expected):
    data = path.read_bytes()
    text = data.decode("utf-16" if data.startswith((b"\xff\xfe", b"\xfe\xff")) else "utf-8-sig")
    lines = text.splitlines()
    records = {name: [] for name in expected}
    for line in lines:
        name, _, payload = line.strip().partition(" ")
        if name in {"DIAGNOSTIC", "DEFENSE", "LAYER"}:
            require(name in expected, f"{path} contains unrelated records")
            row = json.loads(payload, object_pairs_hook=distinct)
            json.dumps(row, allow_nan=False)
            records[name].append(row)
    require({k: len(v) for k, v in records.items()} == expected, f"{path} has incomplete or duplicate rows")
    results = [s for s in lines if s.startswith("test result:")]
    require(len(results) == 1 and results[0].startswith("test result: ok. 1 passed; 0 failed;"),
            f"{path} needs one successfully completed test")
    return records


def summary(effects):
    means, errors = zip(*effects)
    n, total = len(means), math.fsum(means)
    return dict(cases=n, mean_bb=fmean(means), conditional_se_bb=math.hypot(*errors) / n,
                across_case_se_bb=stdev(means) / math.sqrt(n) if n > 1 else None,
                leave_one_case_out_bb=[(total - x) / (n - 1) for x in (max(means), min(means))]
                if n > 1 else None,
                positive_cases=sum(x > 0 for x in means), negative_cases=sum(x < 0 for x in means))


def paired(mean, error, loo, n):
    low, high = loo
    require(error >= 0 and low <= mean + 1e-10 and mean <= high + 1e-10, "invalid paired estimate")
    # Deleting one observation changes the mean by at most one sample SE.
    require(max(mean - low, high - mean) <= error + 1e-10, "impossible deletion range")
    # Bound the variance by the extremes recovered from the two omitted means.
    require(error**2 <= (n - 1) * (mean - low) * (high - mean) + 1e-9, "impossible paired SE")


def probability(row):
    require(len(row) == 4 and all(0 <= p <= 1 for p in row), "invalid action distribution")
    near(math.fsum(row), 1.)


def diagnostics(rows):
    require([r["arm"] for r in rows] == ARMS, "missing diagnostic arm")
    before = {}
    for row in rows:
        require(row["train"] == 12786339 and row["deal_seed"] == (36010399 ^ 0x9243), "diagnostic seed")
        actions = row["result"]["actions_84o"]
        require([(a[0], a[1]) for a in actions] == [
            ("fold", 0), ("call", 0), ("raise_to", 64), ("raise_to", 91),
            ("all_in", 0), ("raise_to", 85), ("raise_to", 38)], "diagnostic menu")
        near(math.fsum(a[2] for a in actions), 1.)
        for name, _, freq, ev, se, folds in actions:
            require(0 <= freq <= 1 and 0 <= folds <= 1 and se >= 0, "diagnostic action")
            if name == "fold":
                require(ev == se == folds == 0, "fold must cost zero from here")
        branches = row["result"]["button_after_bb_fold"]
        require([size for size, _ in branches] == [38, 85], "missing diagnostic price")
        for size, hands in branches:
            require([h[0] for h in hands] == ["AA", "KQo", "44", "76s", "QJs"], "diagnostic hands")
            for label, prior, fitted in hands:
                probability(prior)
                if fitted is not None:
                    probability(fitted)
                key = (row["arm"] in ("price", "both"), size, label)
                require(before.setdefault(key, prior) == prior, "split changed the cold prior")
    require(before[False, 38, "KQo"] == before[False, 85, "KQo"] and
            before[True, 38, "KQo"][1] > before[True, 85, "KQo"][1], "unverified price contrast")


def defense(path):
    raw = parse(path, {"DIAGNOSTIC": 4, "DEFENSE": 30})
    diagnostics(raw["DIAGNOSTIC"])
    panel = json.loads((DOCS / "examples/preflop-defenders.json").read_text("utf-8"))
    require(len(panel) == 10, "defense panel must contain 10 questions")
    grouped = {arm: [] for arm in ARMS[1:]}
    for i, q in enumerate(panel):
        rows = raw["DEFENSE"][3*i:3*i+3]
        require([r["arm"] for r in rows] == ARMS[1:], "incomplete treatment set")
        actor = len(q["history"]) % q["players"]
        folded = {j for j, m in enumerate(q["history"]) if m["action"] == "fold"}
        defenders = [j for j in range(q["players"]) if j != actor and j not in folded]
        for row in rows:
            n = row["n"]
            require(row["question"] == i+1 and row["defenders"] == defenders and n == 32768,
                    f"question {i+1} sample or seat mismatch")
            require([row[k] for k in ("source", "reference", "deals")] ==
                    [12786339+i, 719220921+i, 36010399+i], "defense seed")
            live = row["root_nonfold"]
            require(live == rows[0]["root_nonfold"] and len(live) == 2 and
                    all(type(x) is int and 0 <= x <= n for x in live), "changed reference opening")
            a, b, mix = scores = row["scores"]
            for score in scores:
                paired(score["gain_bb"], score["se_bb"], score["loo_bb"], n)
            near(mix["gain_bb"], (a["gain_bb"] + b["gain_bb"]) / 2)
            require(abs(a["se_bb"] - b["se_bb"]) - 1e-10 <= 2 * mix["se_bb"] <=
                    a["se_bb"] + b["se_bb"] + 1e-10, "unpaired reference mix")
            grouped[row["arm"]].append(scores)
    pooled = {arm: {ref: summary([(r[j]["gain_bb"], r[j]["se_bb"]) for r in cases])
                    for j, ref in enumerate(REFERENCES)} for arm, cases in grouped.items()}
    return dict(
        experiment="defender_transfer", summary=pooled, statistics=NOTES,
        comparison="One defender at a time substitutes its fitted preflop responses for the v24 "
                   "source policy. Average each defender's own gain over all eligible seats before "
                   "averaging deals. The independent reference plays the opening and other seats. "
                   "Root folds contribute zero. All postflop play uses v24.",
        arms=dict(v24="v0.24 policy", price="price-sensitive preflop response prior only",
                  split="separate learning scales for nested response choices only", both="price and split"),
        score_order=REFERENCES,
        reference_mix="The last score pairs both references within each deal before computing its SE.",
        questions=panel, extra_raise_question_1=38, training_deals_per_fit=65536,
        scope="DEFENSE redraws all hands from the public prefix, including the opening player. "
              "Only DIAGNOSTIC fixes 8d4c in question 1. It uses 8192 evaluation deals per arm.",
        actions_84o_columns=["action", "to", "frequency", "ev_chips", "se_chips", "all_fold_frequency"],
        button_after_bb_fold="Each amount contains [class, prior, fitted or null]. The four probabilities "
                             "are fold, call, ordinary raise and jam.",
        records=raw)


def check_breakdown(row):
    b = row["baseline_breakdown_chips"]
    outcomes = b["outcomes"]
    require([o["kind"] for o in outcomes] == ["fold", "uncontested", "runout", "postflop"], "stop kinds")
    require(0 <= b["untrained"] <= b["decisions"] and 0 <= b["opponent_jams"] <= row["samples"],
            "invalid decision counts")
    require(sum(o["count"] for o in outcomes) == row["samples"] and
            outcomes[-1]["count"] == row["flops"], "inconsistent payoff counts")
    for o in outcomes:
        require(type(o["count"]) is int and o["count"] >= 0 and
                (o["ev"] is None) == (o["count"] == 0), "missing conditional EV")
        near(o["contribution"], (o["ev"] or 0) * o["count"] / row["samples"])
    near(sum(o["contribution"] for o in outcomes), row["input"]["bb"] * row["ev_bb"][0])


def layers(path):
    raw = parse(path, {"LAYER": 9})
    rows = raw["LAYER"]
    held = json.loads((DOCS / "examples/preflop-holdout.json").read_text("utf-8"))
    names = ["H04", "H05", "small_main", "one_short", "two_short", "three_deep",
             "short_hero", "single_hu", "single_three"]
    require([r["case"] for r in rows] == names, "incomplete layer panel")
    require([r["input"] for r in rows[:2]] == held[3:5], "H04/H05 inputs differ")
    for i, row in enumerate(rows):
        n, flops = row["samples"], row["flops"]
        require(n == 16384 and row["train_samples"] == 65536 and row["preflop_rules"] == "v0.24",
                "invalid preflop policy or sample count")
        require(row["training_seed"] == 3038927 + i*173021 and row["deal_seed"] == 50913881 + i*101111,
                "layer seed")
        q = row["input"]
        require(row["actor"] == len(q["history"]) % q["players"] and
                q["hero"] == ("KcJh", "AcAd", "JdTd", "TsTh", "AdQd", "8h8c", "AcKs", "QsJs", "QsJs")[i],
                "wrong player or cards")
        require(row["arms"] == LAYER_ARMS and len(row["ev_bb"]) == len(row["se_bb"]) == 4 and
                all(se >= 0 for se in row["se_bb"]), "layer arms")
        hist, changed = row["flop_count_by_initial_layers"], row["any_stack_changed_vs_baseline"]
        require(len(hist) == 10 and sum(hist) == flops and 0 < flops <= n and
                all(type(x) is int and 0 <= x <= flops for x in hist + changed) and
                hist[(1, 3, 2, 2, 3, 2, 2, 1, 1)[i]] == flops, "invalid flop layer counts")
        require(len(changed) == 4 and changed[0] == 0 and
                row["flops_with_hero_stack"] == (0 if i == 6 else flops), "invalid controls")
        if i == 6:
            require(changed[1] == 0 and changed[2] == changed[3], "all-in player changed actions")
        if i >= 7:
            require(sum(changed) == 0 and flops == n, "single-pot control changed")
        check_breakdown(row)
        for (l, r), c in zip(PAIRS, row["contrasts"], strict=True):
            require([c["left"], c["right"]] == [LAYER_ARMS[l], LAYER_ARMS[r]], "wrong comparison")
            near(c["delta_bb"], row["ev_bb"][l] - row["ev_bb"][r])
            se, left, right = c["paired_se_bb"], row["se_bb"][l], row["se_bb"][r]
            require(abs(left-right)-1e-9 <= se <= left+right+1e-9, "invalid paired error")
            paired(c["delta_bb"], se, c["leave_one_out_bb"], n)
            counts = [c[k] for k in ("higher", "lower", "equal")]
            require(sum(counts) == n and all(type(x) is int and x >= 0 for x in counts), "payoff counts")
            if i >= 7 or (i == 6 and (l, r) in PAIRS[:2]):
                require(c["equal"] == n and c["delta_bb"] == se == 0, "control effect")
    groups = dict(all_cases=rows, active_hero_side_pot_cases=rows[:6], all_in_hero=rows[6:7],
                  single_pot_controls=rows[7:])
    pooled = {}
    for label, cases in groups.items():
        pooled[label] = dict(cases=[r["case"] for r in cases], contrasts={
            f"{LAYER_ARMS[l]}_minus_{LAYER_ARMS[r]}": summary(
                [(q["contrasts"][j]["delta_bb"], q["contrasts"][j]["paired_se_bb"]) for q in cases])
            for j, (l, r) in enumerate(PAIRS)})
    return dict(
        experiment="paired_layer_fairness", summary=pooled, statistics=NOTES,
        comparison="Hero EV in BB, left minus right, for the stated cards and action. "
                   "Keep preflop v0.24 fixed and replay the same flop and random draws. "
                   "The treatment changes the equal-share benchmark for postflop decisions "
                   "and for interpreting wagers by the treated seats.",
        masks=dict(baseline="no seats", hero="hero only", others="everyone but hero", all="all seats"),
        scope="All initial deals are counted. Cases without postflop decisions contribute zero difference. "
              "H04 can split after the flop. short_hero cannot act postflop. The two single-pot controls "
              "must reproduce the baseline stacks for every seat.", records=raw)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--defense-log", type=Path, default=ROOT / ".build-tools/defense25.log")
    parser.add_argument("--layers-log", type=Path, default=ROOT / ".build-tools/layer25.log")
    parser.add_argument("--defense-output", type=Path, default=DOCS / "benchmarks/preflop-defense-0250.json")
    parser.add_argument("--layers-output", type=Path, default=DOCS / "benchmarks/layers-0250.json")
    args = parser.parse_args()
    reports = [(args.defense_output, defense(args.defense_log)), (args.layers_output, layers(args.layers_log))]
    for path, report in reports:
        path.write_text(json.dumps(report, indent=2, ensure_ascii=False, allow_nan=False) + "\n", encoding="utf-8")
        print(path.name, {k: len(v) for k, v in report["records"].items()})


if __name__ == "__main__":
    main()
