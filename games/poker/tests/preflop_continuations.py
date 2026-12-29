"""Compare postflop interventions holding the entire preflop game fixed.

cargo test --locked --release -p strategy-engine paired_continuations -- --ignored --nocapture --test-threads=1
Use --raw on the captured output, or give a previous JSON report to --report.
"""
import argparse
from hashlib import sha256
import json
from math import isclose, sqrt
from pathlib import Path
from statistics import fmean, stdev

ROOT = Path(__file__).resolve().parents[1]
EXPECTED = "943e88cb527056b6fd8548adf007e74e5abb138786d12c44977b86f8ce6f62f9"
ARMS = ["baseline", "check_fold_after_first_action", "check_fold_from_flop",
        "hero_conditions", "opponents_condition", "everyone_conditions"]


def verify(row, entry):
    arms = row["arms"]
    assert [a["arm"] for a in arms] == ARMS
    hero = entry["hero"]
    assert len(hero) == 4
    assert arms[1]["ev_bb"] >= -row["price_bb"] - 1e-8
    assert arms[2]["postflop_loss_ge_50bb"] == 0
    assert row["postflop_with_stack"] <= row["postflop_group"] <= row["samples"]
    bb, outcomes = entry["bb"], row["baseline_breakdown_chips"]["outcomes"]
    assert row["postflop_group"] == outcomes[3]["count"]
    assert isclose(row["postflop_contribution_bb"], outcomes[3]["contribution"]/bb, abs_tol=1e-8)
    assert isclose(arms[0]["ev_bb"], sum(o["contribution"]/bb for o in outcomes), abs_tol=1e-8)
    for a in arms:
        assert isclose(a["ev_bb"]-arms[0]["ev_bb"], a["delta_bb"], abs_tol=1e-8)
    for test, (i, j) in zip(row["unilateral"], [(3, 0), (5, 4)], strict=True):
        assert isclose(test["mean_bb"], arms[i]["ev_bb"]-arms[j]["ev_bb"], abs_tol=1e-8)
        low, high = test["leave_one_out_bb"]
        assert low - 1e-8 <= test["mean_bb"] <= high + 1e-8
    if entry["answer"]["action"] == "all_in":
        assert all(isclose(arms[i]["ev_bb"], arms[j]["ev_bb"], abs_tol=1e-8)
                   for i, j in [(1, 0), (2, 0), (3, 0), (5, 4)])


def summarize(rows):
    def side(i):
        stats = [r["unilateral"][i] for r in rows]
        return dict(mean_bb=fmean(x["mean_bb"] for x in stats),
                    conditional_se_bb=sqrt(sum(x["paired_se_bb"]**2 for x in stats))/len(stats),
                    seed_range=[min(x["mean_bb"] for x in stats), max(x["mean_bb"] for x in stats)])
    arms = {}
    for j, name in enumerate(ARMS):
        v = [r["arms"][j] for r in rows]
        arms[name] = dict(mean_bb=fmean(a["ev_bb"] for a in v),
                          loss_ge_50bb=sum(a["postflop_loss_ge_50bb"] for a in v) if j != 1 else None,
                          time_ms=sum(a["postflop_ns"] for a in v)/1e6 if j != 1 else None)
    return dict(samples=sum(r["samples"] for r in rows), arms=arms,
                against_original=side(0), against_responsive=side(1))


def recompute(rows):
    directory = ROOT/"docs"/"examples"
    raw = (directory/"continuation-panel.json").read_bytes().replace(b"\r\n", b"\n")
    assert sha256(raw).hexdigest() == EXPECTED
    cases = dict(D10=json.loads((directory/"preflop-depth.json").read_bytes())[9])
    cases.update({f"C{i:02d}": q for i, q in enumerate(json.loads(raw), 1)})
    groups = {}
    assert len(cases) == 9 and len(rows) == 27
    for tag, entry in cases.items():
        group = [r for r in rows if r["case"] == tag]
        assert len(group) == 3
        for i, r in enumerate(group):
            offset = 104729*(i+(0 if tag == "D10" else 5))
            assert (r["seed"], r["training_seed"]) == (58001+offset, 159853+offset)
            assert r["samples"] == (10000 if tag == "D10" else 4000)
            verify(r, entry)
        groups[tag] = summarize(group)
    panel = [r for r in rows if r["case"].startswith("C")]
    metrics = summarize(panel)
    for side in ["against_original", "against_responsive"]:
        values = [v[side]["mean_bb"] for k, v in groups.items() if k.startswith("C")]
        metrics[side]["across_positions_se_bb"] = stdev(values)/sqrt(len(values))
        metrics[side]["worst_bb"] = min(values)
        metrics[side]["positive_positions"] = sum(x > 1e-8 for x in values)
    return dict(panel_sha256=EXPECTED, cases=groups, independent=metrics,
                limits=["D10 was the diagnostic, excluded from the separate eight-position average.",
                        "The opening action and preflop responses are fixed. Only continuations vary.",
                        "Paired SE conditions on three fitted profiles. Across-position SE is descriptive.",
                        "The exposure count uses the flop stack minus ending chips, not gross bets.",
                        "Times are only for replay from the flop. No training or HTTP work is timed."], trials=rows)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--raw", type=Path)
    mode.add_argument("--report", type=Path)
    parser.add_argument("--output", type=Path)
    args = parser.parse_args()
    if args.raw:
        text = args.raw.read_text(encoding="utf-8-sig")
        rows = [json.loads(line.split("DEVIATION ", 1)[1]) for line in text.splitlines() if "DEVIATION " in line]
    else:
        rows = json.loads(args.report.read_bytes())["trials"]
    result = recompute(rows)
    if args.report:
        assert result == json.loads(args.report.read_bytes())
    if args.output:
        with args.output.open("x", encoding="utf-8") as f:
            json.dump(result, f, allow_nan=False, separators=(",", ":"))
            f.write("\n")
    for k, agg in result["cases"].items():
        print(k, *(f"{a['mean_bb']:+.3f}" for a in agg["arms"].values()),
              "unilateral", *(f"{agg[name]['mean_bb']:+.3f}" for name in ["against_original","against_responsive"]))
    print(json.dumps(result["independent"], allow_nan=False))


if __name__ == "__main__":
    main()
