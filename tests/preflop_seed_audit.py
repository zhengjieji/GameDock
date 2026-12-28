"""Audit paired stability reports. Remove each seed on BOTH sides of a comparison."""
import argparse
from itertools import product
import json
from math import fsum, sqrt
from pathlib import Path
from statistics import fmean

def check(ok, reason):
    if not ok:
        raise ValueError(reason)

def contrast(case, seeds):
    scores = {(r["reference"], r["reference_seed"], r["strategy_seed"]): r["delta_ev_bb"]
              for r in case["cross"]["scores"]}
    expected = len(case["versions"]["current"]["trials"])
    check(len(scores) == 2 * expected * (expected - 1), "unexpected paired rows")

    def evaluate(keep):
        return fmean(scores[k, a, b] for k, a, b in product(("previous","current"), keep, keep) if a != b)

    delta = evaluate(seeds)
    without = [evaluate([j for j in seeds if j != i]) for i in seeds]
    n = len(without)
    mean = fmean(without)
    jackknife = sqrt((n - 1) / n * fsum((x - mean) ** 2 for x in without))
    return dict(seeds=seeds, delta_ev_bb=delta, leave_one_seed_out_bb=without, jackknife_se_bb=jackknife)

def audit(first, larger):
    check(first["binary_sha256"] == larger["binary_sha256"], "binary mismatch")
    check(first["fixture_sha256"] == larger["fixture_sha256"], "fixture mismatch")
    check(3 <= len(first["seeds"]) <= len(larger["seeds"]) - 3, "need at least three additional seeds")
    check(set(first["seeds"]).issubset(larger["seeds"]), "first seeds not included")
    check(larger["samples"] > first["samples"], "holdout was not increased")
    check(len(set(larger["seeds"])) == len(larger["seeds"]), "repeated seeds")
    results = {}
    for case in larger["cases"]:
        old = next(r for r in first["cases"] if r["id"] == case["id"])
        check(all(case[k] == old[k] for k in ("input", "spot", "menu")), "different spot")
        for name in ("current", "previous"):
            rows = {r["seed"]: r for r in case["versions"][name]["trials"]}
            for trial in old["versions"][name]["trials"]:
                check(all(rows[trial["seed"]][k] == trial[k] for k in ("weights","table","hero_visits")),
                      "evaluation budget changed training")
        extra = [s for s in larger["seeds"] if s not in first["seeds"]]
        results[case["id"]] = dict(original=contrast(old, first["seeds"]),
                                  same_seeds_more_deals=contrast(case, first["seeds"]),
                                  new_seeds_only=contrast(case, extra),
                                  all_seeds=contrast(case, larger["seeds"]))
    return dict(first_deals=first["samples"], extended_deals=larger["samples"], paired=results,
                limits="Post hoc sensitivity check on the selected positions. Jackknife across paired seeds only.")

if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("first", type=Path)
    parser.add_argument("larger", type=Path)
    parser.add_argument("--output", type=Path)
    args = parser.parse_args()
    result = audit(json.loads(args.first.read_bytes()), json.loads(args.larger.read_bytes()))
    text = json.dumps(result, allow_nan=False, indent=2)
    if args.output:
        with args.output.open("x", encoding="utf-8") as out:
            out.write(text + "\n")
    print(text)
