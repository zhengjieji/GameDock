"""Verify the fixed AKo diagnostic against the eight archived 0.32.1 fits.

cargo test --release --offline --locked -p strategy-engine --lib paired_pin_jam -- --ignored --nocapture --test-threads=1 --format terse > .build-tools/jam-pin33.log
python -B tests/jam_pin.py --raw .build-tools/jam-pin33.log --output docs/benchmarks/jam-pin-0330.json
python -B tests/jam_pin.py --verify docs/benchmarks/jam-pin-0330.json
python -B tests/jam_pin.py --verify docs/benchmarks/jam-pin-0330.json --raw .build-tools/jam-pin33.log

Use a fresh log for a replay. Only train_ms and precision_ms may differ.
The original row digest allows verification even without a local dist/ folder.
"""
import argparse
import hashlib
import json
import math
from collections import Counter
from pathlib import Path
from statistics import fmean, median, stdev

from preflop_defense import DOCS, ROOT, distinct, near, require
from preflop_exploration import PANEL, count, load_log


TEST = "paired_pin_jam"
OLD = "dist/spot-check-0321.json"
OLD_ROWS = "ec2c4f12e4a83d5f7b045756343e05d399f1b10f07b8806f9dbf3d0c23cedb32"
N, BB, JAM = 131_072, 10, 4
ARMS = ("v27", "integrated")
SEEDS = range(42, 50)
LABELS = ["fold", "call", "raise_64", "raise_91", "jam", "raise_85"]
PAIRS = {"jam_minus_64": 2, "jam_minus_85": 5}
CLOCKS = ("train_ms", "precision_ms")


def digest(data):
    return hashlib.sha256(json.dumps(data, sort_keys=True, separators=(",", ":"),
                                     allow_nan=False).encode()).hexdigest()


def check_source(header, rows):
    panel = (DOCS / "examples/preflop-defenders.json").read_bytes().replace(b"\r\n", b"\n")
    require(hashlib.sha256(panel).hexdigest() == PANEL, "defenders panel changed")
    q = dict(json.loads(panel, object_pairs_hook=distinct)[0], hero="AsKd")
    require(header["input"] == q and header["actor"] == 1 and header["class"] == "AKo"
            and header["seed"] == 967123435 and header["samples"] == N, "wrong exercise")
    choices = header["choices"]
    # Recreate the original export exactly, including its six-place rounding
    # *before* subtracting. All new comparisons use the unrounded chip EVs.
    original = []
    for r in rows:
        ev = [round(v / BB, 6) for v in r["ev"]]
        original.append(dict(training_seed=r["training_seed"], choices=choices, ev_bb=ev,
            frequency=r["frequency"], best=choices[ev.index(max(ev))],
            jam_minus_85_bb=ev[JAM]-ev[5], paired_se_bb=r["jam_difference_se"][5]/BB,
            halves=[dict(delta_bb=(h["ev"][JAM]-h["ev"][5])/BB,
                         se_bb=h["jam_difference_se"][5]/BB) for h in r["halves"]]))
    require(digest(original) == OLD_ROWS, "V27 did not reproduce the eight original rows")
    if (ROOT / OLD).is_file():
        old = json.loads((ROOT / OLD).read_bytes(), object_pairs_hook=distinct)
        question = dict(q, include_to=q["answer"]["to"], seed=header["seed"])
        del question["answer"]
        require(old["rows"] == original and old["question"] == question and old["samples"] == N,
                "historical spot-check mismatch")


def check_estimates(row):
    halves = row["halves"]
    require(len(halves) == 2, "need both halves")
    for r in [row, *halves]:
        for key in ("se", "jam_difference_se", "ev"):
            require(len(r[key]) == len(LABELS) and all(math.isfinite(x) for x in r[key]),
                    "incomplete precision vector")
        require(r["ev"][0] == r["se"][0] == r["jam_difference_se"][JAM] == 0, "identity")
        for se, paired in zip(r["se"], r["jam_difference_se"]):
            require(min(se, paired) >= 0 and abs(se-r["se"][JAM])-1e-9 <= paired
                    <= se+r["se"][JAM]+1e-9, "invalid covariance")
    # Recover the full paired variance with the between-half term.
    half = N // 2
    for i, lo_hi in enumerate(row["jam_difference_loo"]):
        delta = row["ev"][JAM]-row["ev"][i]
        for key in ("se", "jam_difference_se"):
            def mean(r):
                return r["ev"][i] if key == "se" else r["ev"][JAM]-r["ev"][i]
            a, b = map(mean, halves)
            near((a+b)/2, mean(row))
            ss = sum(h[key][i]**2 for h in halves)*half*(half-1) + (a-b)**2*half/2
            near(math.sqrt(ss/(N*(N-1))), row[key][i])
        require(lo_hi[0]-1e-9 <= delta <= lo_hi[1]+1e-9, "bad omission interval")
    require(len(row["jam_difference_loo"]) == len(LABELS), "missing omission bounds")


def check_row(r):
    require(r["train_samples"] == 65536 and r["adjustment_per_class"] == 256
            and count(r["visits"], 65536) and r["visits"] > 0, "training budget")
    require(all(0 < r[k] < math.inf for k in CLOCKS), "invalid timing")
    require(len(r["frequency"]) == 6 and all(0 <= x <= 1 for x in r["frequency"]), "frequency")
    near(sum(r["frequency"]), 1)
    check_estimates(r)
    classes = r["jam_classes"]
    require(len(classes) == 3 and all(count(n, 169) for n in classes), "invalid class count")
    b = r["jam_breakdown"]
    require(b["decisions"] == 2*N and b["opponent_jams"] == 0 and count(b["untrained"], 2*N),
            "each defender must respond exactly once")
    if min(classes) == 169:
        require(b["untrained"] == 0, "complete defense still used a prior")
    fold, win, showdown, post = b["outcomes"]
    require(fold["count"] == post["count"] == 0 and win["count"]+showdown["count"] == N,
            "wrong shove outcomes")
    # Returning our stake yields the pot that was already on the table.
    near(win["ev"], 3 + 5 + 10 + 24)
    near(sum(x["contribution"] for x in b["outcomes"]), r["ev"][JAM])
    for o in b["outcomes"]:
        require(count(o["count"], N) and (o["ev"] is None) == (o["count"] == 0), "bad outcome")
        near((o["ev"] or 0)*o["count"]/N, o["contribution"])


def contrast(r, i):
    return dict(delta_bb=(r["ev"][JAM]-r["ev"][i])/BB, paired_se_bb=r["jam_difference_se"][i]/BB)


def summary(rows):
    highest = [LABELS[r["ev"].index(max(r["ev"]))] for r in rows]
    jam = [r["ev"][JAM]/BB for r in rows]
    gaps = {name: [contrast(r, i) for r in rows] for name, i in PAIRS.items()}
    return dict(highest_by_seed=highest, highest_counts=dict(Counter(highest)),
        jam_frequency_by_seed=[r["frequency"][JAM] for r in rows],
        jam_ev_bb_by_seed=jam, mean_jam_ev_bb=fmean(jam), jam_ev_across_fit_sd_bb=stdev(jam),
        comparisons_by_seed=gaps, mean_jam_classes=[fmean(c) for c in zip(*(r["jam_classes"] for r in rows))],
        untrained_decisions=sum(r["jam_breakdown"]["untrained"] for r in rows),
        decisions=sum(r["jam_breakdown"]["decisions"] for r in rows),
        median_train_ms=median(r["train_ms"] for r in rows),
        median_precision_ms=median(r["precision_ms"] for r in rows))


def report(header, rows):
    order = [(s, a) for s in SEEDS for a in (ARMS if s % 2 == 0 else ARMS[::-1])]
    require([(r["training_seed"], r["rules"]) for r in rows] == order, "wrong seeds or arms")
    for r in rows:
        check_row(r)
    arms = {arm: [r for r in rows if r["rules"] == arm] for arm in ARMS}
    check_source(header, arms["v27"])
    require(all(a["visits"] == b["visits"] for a, b in zip(*arms.values())), "root deals changed")
    return dict(experiment=TEST, panel_sha256=PANEL, original=OLD, original_rows_sha256=OLD_ROWS,
        replay_sha256=digest([header, [{k: v for k, v in r.items() if k not in CLOCKS} for r in rows]]),
        header=header, training_seeds=list(SEEDS), action_order=LABELS,
        jam_class_order=["BB", "BTN_after_BB_fold", "BTN_after_BB_call"],
        notes=[
            "One fixed SB holding. Both rules refit from scratch for each training seed. All 16 fits share the same 131072 precision deals.",
            "Records use chips. Frequency is the adjusted AKo opening mix. Summary EVs and paired within-fit errors use BB. Standard deviation across training seeds is descriptive.",
            "Jam classes count trained response cells out of 169 per path. Untrained counts actual fallback decisions on the shove holdout.",
            "Timings are wall time for one run in alternating order. The eight fits reuse the holdout. This diagnostic cannot establish a best opening or policy transfer.",
        ], summary={a: summary(v) for a, v in arms.items()}, records=rows)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--raw", "--log", type=Path)
    parser.add_argument("--verify", type=Path)
    parser.add_argument("--output", type=Path)
    args = parser.parse_args()
    if not (args.raw or args.verify) or (args.verify and args.output):
        parser.error("use --raw LOG [--output NEW_FILE] or --verify ARCHIVE [--raw LOG]")
    if args.verify:
        saved = json.loads(args.verify.read_bytes(), object_pairs_hook=distinct)
        result = report(saved["header"], saved["records"])
        require(saved == result, "archive summary differs")
    if args.raw:
        def read(label):
            return load_log(args.raw, label=label, case_name=TEST)
        header, = read("PIN_INPUT")
        result = report(header, read("PIN_ROW"))
        if args.verify:
            require(saved["replay_sha256"] == result["replay_sha256"], "replay differs")
            print("Exact match on all non-timing fields.")
        if args.output:
            with args.output.open("x", encoding="utf-8", newline="\n") as f:
                json.dump(result, f, indent=2, allow_nan=False)
                f.write("\n")
    for key, row in result["summary"].items():
        print(key, row["highest_counts"], "mean shove EV", row["mean_jam_ev_bb"],
              "BB, SD", row["jam_ev_across_fit_sd_bb"], "classes", row["mean_jam_classes"],
              "fallbacks", row["untrained_decisions"], "median train ms", row["median_train_ms"])


if __name__ == "__main__":
    main()
