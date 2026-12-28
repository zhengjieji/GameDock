"""Check the frozen-v0.25 paired replay and summarize all twelve positions.

cargo test --release --locked --offline -p strategy-engine --lib paired_preflop_reach -- --ignored --nocapture --test-threads=1 --format terse > .build-tools/reach26.log
python -B tests/preflop_reach.py --raw .build-tools/reach26.log --output docs/benchmarks/preflop-reach-0260.json
python -B tests/preflop_reach.py --report docs/benchmarks/preflop-reach-0260.json
"""
import argparse
import hashlib
import json
import math
from pathlib import Path

from preflop_defense import (DOCS, LAYER_ARMS as ARMS, NOTES, PAIRS, ROOT,
                             check_breakdown, distinct, near, paired, require, summary)


def fixture(name, digest):
    data = (DOCS / "examples" / name).read_bytes().replace(b"\r\n", b"\n")
    require(hashlib.sha256(data).hexdigest() == digest, f"changed fixture {name}")
    return json.loads(data)


def questions():
    openings = fixture("preflop-all-classes.json",
                       "73be1586511921c49feb6f395f01ed02c594d6e58ba65906a65c002d3396f08f")
    held = fixture("preflop-holdout.json",
                   "be55a6050b0bb13a344a6b96375cf2cbfbf7e1f38af5a657af6d56caaa8021a7")
    cases = {f"P{q['players']:02d}": q for q in openings}
    call = dict(action="call", to=0)
    for label, first in [("A", call), ("B", dict(action="raise_to", to=40))]:
        cases[label] = dict(players=2, sb=10, bb=20, ante=0, buy_in=373, hero="8c8h",
                            history=[first, dict(action="raise_to", to=160)], answer=call)
    cases.update(H04=held[3], H05=held[4])
    return cases


def read_log(path):
    data = path.read_bytes()
    text = data.decode("utf-16" if data.startswith((b"\xff\xfe", b"\xfe\xff")) else "utf-8-sig")
    lines = text.splitlines()
    results = [line for line in lines if line.startswith("test result:")]
    require(len(results) == 1 and results[0].startswith("test result: ok. 1 passed; 0 failed;"),
            "expected a single successful test")
    return [json.loads(line[6:], object_pairs_hook=distinct) for line in lines if line.startswith("REACH ")]


def counts(values, size, cap):
    require(len(values) == size and all(type(v) is int and 0 <= v <= cap for v in values),
            "invalid count vector")


def verify(row, i):
    q, n, flops = row["input"], row["samples"], row["flops"]
    require(n == 16384 and row["train_samples"] == 65536 and row["preflop_rules"] == "v0.25",
            "unexpected budget or training profile")
    require(row["actor"] == len(q["history"]) % q["players"] and row["arms"] == ARMS,
            "wrong actor or arm order")
    require(row["training_seed"] == 3038927 + i * 173021 and row["deal_seed"] == 50913881 + i * 101111,
            "unexpected seed")
    check_breakdown(row)
    initial, reached = row["class_counts"], row["flop_class_counts"]
    counts(initial, 169, n)
    counts(reached, 169, flops)
    require(sum(initial) == n and sum(reached) == flops and
            all(a >= b for a, b in zip(initial, reached)) and 0 < row["flops_with_hero_stack"] <= flops,
            "inconsistent class or flop counts")
    layers, changed = row["flop_count_by_initial_layers"], row["any_stack_changed_vs_baseline"]
    counts(layers, 10, flops)
    counts(changed, 4, flops)
    require(sum(layers) == flops and layers[0] == changed[0] == 0, "invalid layers or baseline")
    if row["case"] in {"A", "B", "H04"}:
        require(layers[1] == flops == n, "closing call must reach the flop")
    if row["case"] == "H05":
        require(layers[3] == flops, "missing short all-in layers")
    ev, se = row["ev_bb"], row["se_bb"]
    require(len(ev) == len(se) == 4 and all(s >= 0 for s in se), "missing arm statistics")
    require(len(row["contrasts"]) == len(PAIRS), "missing contrast")
    for (l, r), c in zip(PAIRS, row["contrasts"]):
        require((c["left"], c["right"]) == (ARMS[l], ARMS[r]), "contrast order")
        high, low, same = c["higher"], c["lower"], c["equal"]
        counts([high, low, same], 3, n)
        require(high + low + same == n and high + low <= min(flops, changed[l] + changed[r]),
                "invalid sign counts")
        mean, err, loo = c["delta_bb"], c["paired_se_bb"], c["leave_one_out_bb"]
        near(mean, ev[l] - ev[r])
        paired(mean, err, loo, n)
        require(abs(se[l] - se[r]) - 1e-9 <= err <= se[l] + se[r] + 1e-9, "paired SE bounds")
        # Removing the most positive/negative deal recovers the two
        # extreme *integer chip* changes without a second Monte Carlo run.
        best, worst = [(n * mean - (n - 1) * v) * q["bb"] for v in loo]
        for value in (best, worst, n * mean * q["bb"]):
            require(abs(value - round(value)) < 1e-6, "non-integral chip change")
        require((round(best) > 0) == (high > 0) and (round(worst) < 0) == (low > 0),
                "leave-one-out extrema contradict sign counts")


def pool(rows):
    contrasts = {}
    for i, (l, r) in enumerate(PAIRS):
        pairs = [row["contrasts"][i] for row in rows]
        result = summary([(c["delta_bb"], c["paired_se_bb"]) for c in pairs])
        result.update({k: sum(c[k] for c in pairs) for k in ("higher", "lower", "equal")})
        contrasts[f"{ARMS[l]}_minus_{ARMS[r]}"] = result
    return dict(cases=[r["case"] for r in rows], contrasts=contrasts,
                samples=sum(r["samples"] for r in rows), flops=sum(r["flops"] for r in rows))


def report(rows):
    inputs = questions()
    require([r["case"] for r in rows] == list(inputs), "missing, repeated or reordered cases")
    for i, row in enumerate(rows):
        require(row["input"] == inputs[row["case"]], "public input or forced action changed")
        verify(row, i)
    groups = dict(all_cases=rows, opening_panel=rows[:8], heads_up_lines=rows[8:10], side_pots=rows[10:])
    return dict(
        experiment="paired_preflop_reach",
        comparison="Hero EV difference in BB per initial deal. Freeze v0.25 preflop play and force "
                   "the indicated answer. On the same flop vary which seats use preflop evidence.",
        masks=dict(baseline="no seats", hero="hero only", others="everyone but hero", all="all seats"),
        sampling="Redraw all private cards jointly under the public prefix, including folders. "
                 "The fixture hero cards are placeholders. A and B use random boards. "
                 "Non-flop outcomes contribute zero paired change. Only flop decisions count as flops.",
        classes="Rows and columns run from A to 2, suited above the diagonal. Counts are observed "
                "before the forced action and again at the first flop decision, without reweighting.",
        statistics=NOTES, summary={name: pool(group) for name, group in groups.items()},
        records={"REACH": rows})


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    source = parser.add_mutually_exclusive_group()
    source.add_argument("--raw", type=Path, default=ROOT / ".build-tools/reach26.log")
    source.add_argument("--report", type=Path)
    parser.add_argument("--output", type=Path)
    args = parser.parse_args()
    if args.report:
        if args.output:
            parser.error("--report verifies an existing file and takes no --output")
        saved = json.loads(args.report.read_bytes(), object_pairs_hook=distinct)
        result = report(saved["records"]["REACH"])
        require(result == saved, "stored report differs from the verified records")
    else:
        result = report(read_log(args.raw))
    text = json.dumps(result, indent=2, ensure_ascii=False, allow_nan=False)
    if not args.report:
        output = args.output or DOCS / "benchmarks/preflop-reach-0260.json"
        output.write_text(text + "\n", encoding="utf-8")
    for name, group in result["summary"].items():
        print(name, group["samples"], group["flops"])
        for key, row in group["contrasts"].items():
            print(f"  {key} {row['mean_bb']:+.5f} BB SE {row['conditional_se_bb']:.5f}")


if __name__ == "__main__":
    main()
