"""Cross-fit the root frequency adjustment on eight fixed public prefixes.

  POKERLAB_BIN=/path/to/pokerlab python -B tests/preflop_opening_holdout.py --output holdout.json
  python -B tests/preflop_opening_holdout.py --verify holdout.json

The manifest fixes all stakes, stacks, public histories, prices and independent
seed pairs before evaluation. There is no position filter or choice of winner.
"""
import argparse
import hashlib
from itertools import combinations
import json
import math
import os
from pathlib import Path
from statistics import fmean

from preflop_policy import CLASSES, DRILL, check, key, near, server


FROZEN = "6f90d4c2de3da0c7040b0deabc240384c39f015730d200dfade0af7931fd1a10"
PANEL = [
    # Small blind after an open and a three-bet. The actor has prior action.
    (2, 3, 7, 0, [431, 572], [18, 59], 146),
    # First in on the button at a short table.
    (3, 4, 9, 1, [272, 430, 191], [], 24),
    # Small blind over one limp, with a small stack still in the big blind.
    (4, 8, 15, 2, [911, 552, 763, 210], ["call", "fold"], 52),
    # Big blind can check after two players complete.
    (5, 2, 4, 0, [345, 167, 255, 489, 318], ["fold", "call", "fold", "call"], 21),
    # Hijack facing an early open at a deep six-handed table.
    (6, 5, 12, 1, [1909, 2271, 1750, 1256, 2180, 1583], [32], 103),
    # Cutoff facing an open and a flat.
    (7, 6, 10, 2, [701, 1179, 931, 854, 677, 1102, 729], ["fold", 24, "call"], 91),
    # First in after two folds, eight-handed.
    (8, 7, 13, 3, [581, 485, 560, 812, 764, 599, 690, 312], ["fold", "fold"], 35),
    # Cold response to a three-bet at a full table.
    (9, 10, 20, 1, [2148, 2455, 1829, 3090, 2766, 2651, 1369, 1901, 2404],
     ["fold", 46, "fold", 144, "fold"], 337),
]


def manifest():
    for n, sb, bb, ante, stacks, actions, custom in PANEL:
        history = [dict(action="raise_to", to=v) if type(v) is int else dict(action=v) for v in actions]
        query = dict(players=n, sb=sb, bb=bb, ante=ante, stacks=stacks, hero="KdTh", history=history,
                     include_to=custom, adaptive=True, inspect=True, range_samples=1024)
        yield dict(id=f"X{n:02}", input=query,
                   seeds=[[619413287 + 11*n, 846539051 + 11*n],
                          [227548619 + 11*n, 910727643 + 11*n]])


def panel():
    cases = list(manifest())
    raw = json.dumps(cases, sort_keys=True, separators=(",", ":")).encode()
    check(hashlib.sha256(raw).hexdigest() == FROZEN, "frozen holdout prefix or seed changed")
    check(len({s for c in cases for pair in c["seeds"] for s in pair}) == 32, "reused random stream")
    return cases


def dot(a, b):
    return math.fsum(x * y for x, y in zip(a, b, strict=True))


def paired_variance(d, row):
    # Var(sum d_i X_i) = sum(d) sum d_i Var(X_i) - sum_{i<j} d_i d_j Var(X_i-X_j).
    # For a contrast d = frequencies - before_adjustment, the first term is zero.
    marginal = math.fsum(d) * math.fsum(w*s*s for w, s in zip(d, row["se"], strict=True))
    pair = math.fsum(d[i]*d[j]*row["difference_se"][i][j]**2 for i, j in combinations(range(len(d)), 2))
    check(marginal >= pair or near(marginal, pair), "inconsistent paired variance")
    return max(0., marginal - pair)


def validate(case, run, pair):
    q, m = case["input"], run["profile"]
    check([m["training_seed"], m["seed"]] == pair, "changed fit or evaluation seed")
    check(m["method"] == "preflop_range" and m["samples_per_class"] == q["range_samples"]
          and m["train_samples"] == 65536 and m["adjustment_per_class"] == 256, "wrong budget")
    pos, choices = run["position"], run["choices"]
    check(pos["actor"] == len(q["history"]) % q["players"], "wrong position")
    menu = list(map(key, choices))
    check(len(menu) == len(set(menu)) and ("raise_to", q["include_to"]) in menu, "wrong action menu")
    check(("all_in", 0) in menu and any(a in {"check", "call"} for a, _ in menu)
          and any(a == "raise_to" and pos["legal"]["min_raise_to"] <= v < pos["legal"]["max_raise_to"]
                  for a, v in menu), "missing ordinary raise or passive action")
    n = len(menu)
    by_class = {r["class"]: r for r in m["table"]}
    check(len(m["table"]) == 169 and by_class.keys() == CLASSES, "incomplete class table")
    rows = list(by_class.values())
    weights = [r["reach"] for r in rows]
    check(all(0 <= x <= 1 for x in weights) and near(math.fsum(weights), 1), "invalid reach")
    for r in rows:
        p, original = r["frequencies"], r["before_adjustment"]
        for vector in (p, original):
            check(len(vector) == n and all(0 <= x <= 1 for x in vector)
                  and near(math.fsum(vector), 1), "invalid class frequencies")
        check(all(x*x-1e-12 <= y <= 2*x-x*x+1e-12 for x, y in zip(original, p)),
              "adjustment outside its specified bounds")
        check(len(r["ev"]) == n and all(math.isfinite(x) for x in r["ev"]), "invalid payoff")
        check(len(r["se"]) == n and all(math.isfinite(x) and x >= 0 for x in r["se"]), "invalid SE")
        paired = r["difference_se"]
        check(len(paired) == n and all(len(v) == n for v in paired), "incomplete paired matrix")
        for i, line in enumerate(paired):
            check(line[i] == 0, "nonzero diagonal")
            for j in range(i):
                x, y = r["se"][i], r["se"][j]
                check(line[j] == paired[j][i] and abs(x-y)-1e-7 <= line[j] <= x+y+1e-7,
                      "impossible paired standard error")
        check(near(dot(p, r["ev"]), r["mix_ev"]), "class EV does not match reference")
        check(r["mix_se"] >= 0 and near(paired_variance(p, r), r["mix_se"]**2),
              "paired covariance does not reproduce empirical mixture SE")
    check(near(dot(weights, [r["mix_ev"] for r in rows]), m["mix_ev"]), "incorrect reach weighting")
    for name in ("ev", "frequencies"):
        check(len(m[name]) == n and all(near(dot(weights, [r[name][j] for r in rows]), v)
                                        for j, v in enumerate(m[name])), "wrong action alignment")
    return by_class


def exchange(source, reference, bb):
    # Switch only the first action distributions. Hold the reference's deals,
    # reach estimate, and every seat's subsequent play fixed within the pair.
    before, after, delta, variances = [], [], [], []
    for k, r in reference.items():
        a, b = source[k]["before_adjustment"], source[k]["frequencies"]
        diff = [y - x for x, y in zip(a, b, strict=True)]
        w = r["reach"] / bb
        before.append(w * dot(a, r["ev"]))
        after.append(w * dot(b, r["ev"]))
        delta.append(w * dot(diff, r["ev"]))
        # Each class is evaluated with a separate stream. The squared reach
        # factor applies to its sample variance, not the reach itself.
        variances.append(w*w*paired_variance(diff, r))
    check(near(math.fsum(after) - math.fsum(before), math.fsum(delta)), "contrast identity")
    return dict(before_bb=math.fsum(before), after_bb=math.fsum(after), delta_bb=math.fsum(delta),
                conditional_paired_se_bb=math.sqrt(math.fsum(variances)))


def aggregate(rows):
    # Evaluation streams are disjoint across directions and prefixes. Combine
    # only the conditional variances, not the variation of fitted policies.
    result = {field: fmean(r[field] for r in rows) for field in ("before_bb", "after_bb", "delta_bb")}
    result["conditional_paired_se_bb"] = math.hypot(*(r["conditional_paired_se_bb"] for r in rows))/len(rows)
    return result


def analyze(cases, runs):
    results = []
    for case, raw in zip(cases, runs, strict=True):
        check(raw["id"] == case["id"], "changed case order")
        a, b = raw["runs"]
        check(a["position"] == b["position"] and a["choices"] == b["choices"], "different games")
        tables = [validate(case, run, seeds) for run, seeds in zip((a, b), case["seeds"], strict=True)]
        tv = math.fsum(abs(r["reach"] - tables[1][k]["reach"]) for k, r in tables[0].items())/2
        contrasts = []
        for i, j in ((0, 1), (1, 0)):
            effect = exchange(tables[i], tables[j], case["input"]["bb"])
            contrasts.append(dict(source_training=case["seeds"][i][0],
                                  reference_training=case["seeds"][j][0],
                                  evaluation_seed=case["seeds"][j][1], **effect))
        results.append(dict(id=case["id"], reach_tv=tv, contrasts=contrasts, **aggregate(contrasts)))
    return dict(by_position=results, overall=aggregate(results),
                evaluation_deals=len(results)*2*169*1024, adjustment_deals=len(results)*2*169*256,
                interpretation=[
                    "Each direction uses one fit's root mixes with the other fit's continuations and EVs.",
                    "Delta is adjusted minus original, measured in BB from the current decision.",
                    "The two mixes use identical evaluation deals and the same reference class reach.",
                    "Class and evaluation seeds are separate. Each direction and each position has equal weight.",
                    "Conditional paired SE excludes training, adjustment and estimated reach uncertainty.",
                    "Reach TV measures disagreement between the two reach estimates at this position.",
                    "Only one prefix per table size and two fits per prefix. No equilibrium or profit claim."
                ])


def run(binary, cases):
    digest = hashlib.sha256(binary.read_bytes()).hexdigest()
    results = []
    with server(binary) as post:
        for case in cases:
            runs = []
            for training, seed in case["seeds"]:
                query = dict(case["input"], training_seed=training, seed=seed)
                reply, ms = post(DRILL, query)
                check(reply["inspected"] and "answer" not in reply, "not a range inspection")
                runs.append(dict(position=reply["position"], choices=reply["choices"],
                                 profile=reply["range_eval"], http_ms=ms))
                print(f"{case['id']} fit {training} eval {seed}  {ms:.0f} ms", flush=True)
            results.append(dict(id=case["id"], runs=runs))
    return dict(binary_sha256=digest, manifest_sha256=FROZEN, cases=cases, runs=results,
                summary=analyze(cases, results))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--output", type=Path)
    mode.add_argument("--verify", type=Path, help="Recompute all contrasts offline from a saved report")
    args = parser.parse_args()
    cases = panel()
    if args.verify:
        report = json.loads(args.verify.read_bytes())
        check(report["cases"] == cases and report["manifest_sha256"] == FROZEN, "different manifest")
        check(analyze(cases, report["runs"]) == report["summary"], "summary does not match raw estimates")
    else:
        check(not args.output or not args.output.exists(), "choose an unused output filename")
        binary = os.environ.get("POKERLAB_BIN")
        check(binary, "set POKERLAB_BIN to a local PokerLab executable")
        report = run(Path(binary).resolve(strict=True), cases)
        if args.output:
            with args.output.open("x", encoding="utf-8") as out:
                json.dump(report, out, allow_nan=False, separators=(",", ":"))
                out.write("\n")
    summary = report["summary"]
    for row in summary["by_position"] + [dict(id="mean", **summary["overall"])]:
        print(f"{row['id']}  before {row['before_bb']:+.5f}  after {row['after_bb']:+.5f}  "
              f"delta {row['delta_bb']:+.5f}  conditional paired SE {row['conditional_paired_se_bb']:.5f} BB")


if __name__ == "__main__":
    main()
