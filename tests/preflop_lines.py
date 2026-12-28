"""Replay the R09 and D10 limp-versus-open comparisons on local servers.

  python -B tests/preflop_lines.py --current NEW --previous OLD --output lines.json
  python -B tests/preflop_lines.py --current NEW --cases R09 --repeat 1 --samples 256

The two prices are fixed before sampling. No test selects a winner or treats
a difference between two fitted models as a change in real-world winnings.
"""
import argparse
import hashlib
from itertools import combinations
import json
import math
import os
from pathlib import Path
from statistics import fmean

from preflop_depth_audit import OUTCOMES, fixtures as depth, trial
from preflop_policy import ROOT, check, key, near, server, without_time
from preflop_reliability import fixtures as robustness


# (training seed, evaluation seed). Keep the first two fits on common deals.
SEEDS = [(42, 720195), (782345, 720195), (103, 103)]


def mix_se(row):
    """Recover the fixed mixture's SE from marginal and paired SEs."""
    p, se, paired = row["weights"], row["se_bb"], row["difference_se_bb"]
    # Var(sum p_i X_i) = sum p_i Var(X_i) - sum_{i<j} p_i p_j Var(X_i-X_j).
    marginal = math.fsum(w * s**2 for w, s in zip(p, se, strict=True))
    correction = math.fsum(p[i] * p[j] * paired[i][j]**2 for i, j in combinations(range(len(p)), 2))
    check(correction <= marginal or near(correction, marginal), "negative mixture variance")
    return math.sqrt(max(0., marginal - correction))


def measure(post, case, training, seed, samples):
    timing = {}

    def repeat_request(path, query):
        # Each spot/fit is new to this process. Repeat immediately so that the
        # second request can reuse the fit and still replay the full holdout.
        first, first_ms = post(path, query)
        second, second_ms = post(path, query)
        for name in ("adaptive", "evaluation"):
            check(name in first and name in second, f"{case['id']}: incomplete {name}")
            check(without_time(first[name]) == without_time(second[name]), f"retry changed {name}")
        for name in ("position", "actors", "choices", "hero", "answer"):
            check(first[name] == second[name], f"retry changed {name}")
        cold, repeat = (r["adaptive"]["elapsed_ms"] for r in (first, second))
        timing.update(http_ms=first_ms, repeat_http_ms=second_ms, adaptive_ms=cold,
                      repeat_adaptive_ms=repeat, estimated_train_ms=cold - repeat)
        return first, first_ms

    # trial verifies the public prices, sample counts, all 169 rows, branch
    # identities and the full paired matrix. It aligns both axes to case.menu.
    t = trial(repeat_request, case, seed, training, samples, require_trace=True)
    ids = [key(a) for a in case["menu"]]
    call, opening = ids.index(("call", 0)), ids.index(key(case["input"]["answer"]))
    gap = t["ev_bb"][call] - t["ev_bb"][opening]
    parts = [x - y for x, y in zip(t["branches"][call]["contribution_bb"],
                                    t["branches"][opening]["contribution_bb"], strict=True)]
    check(near(math.fsum(parts), gap), "branch differences do not sum to the paired gap")
    check(near(t["difference_se_bb"][call][ids.index(("fold", 0))], t["se_bb"][call]),
          "variance of the call minus a constant fold must equal call variance")
    result = {k: t[k] for k in ("training_seed", "seed", "train_samples", "hero_visits",
                                "ev_bb", "se_bb", "difference_se_bb", "branches")}
    result.update(timing=timing, frequencies=t["weights"], mix_ev_bb=t["strategy_ev_bb"],
                  mix_se_bb=mix_se(t), call_minus_open_bb=gap,
                  paired_se_bb=t["difference_se_bb"][call][opening], contribution_gap_bb=parts)
    return result


def mean_columns(rows, field):
    return [fmean(column) for column in zip(*(r[field] for r in rows), strict=True)]


def summarize(rows):
    # Pool the fallback numerators and denominators, never average rates
    # over differing numbers of decisions. A fold has no subsequent decision.
    rates = []
    for choices in zip(*(r["branches"] for r in rows), strict=True):
        count = sum(a["decisions"] for a in choices)
        rates.append(sum(a["untrained"] for a in choices) / count if count else None)
    return dict(mean_call_minus_open_bb=fmean(t["call_minus_open_bb"] for t in rows),
                mean_mix_ev_bb=fmean(t["mix_ev_bb"] for t in rows),
                mean_ev_bb=mean_columns(rows, "ev_bb"),
                mean_frequencies=mean_columns(rows, "frequencies"),
                mean_contribution_gap_bb=mean_columns(rows, "contribution_gap_bb"),
                pooled_untrained_rate=rates,
                mean_timing={k: fmean(t["timing"][k] for t in rows) for k in rows[0]["timing"]})


def compare(case):
    old, new = (case["versions"][name]["trials"] for name in ("previous", "current"))
    deltas = []
    for x, y in zip(old, new, strict=True):
        check((x["training_seed"], x["seed"]) == (y["training_seed"], y["seed"]), "unmatched trials")
        rates = []
        for a, b in zip(x["branches"], y["branches"], strict=True):
            p, q = a["untrained_rate"], b["untrained_rate"]
            rates.append(q - p if p is not None and q is not None else None)
        d = dict(training_seed=y["training_seed"], seed=y["seed"], untrained_rate=rates,
                 estimated_train_ms=y["timing"]["estimated_train_ms"] - x["timing"]["estimated_train_ms"])
        for field in ("mix_ev_bb", "call_minus_open_bb"):
            d[field] = y[field] - x[field]
        for field in ("ev_bb", "frequencies", "contribution_gap_bb"):
            d[field] = [b - a for a, b in zip(x[field], y[field], strict=True)]
        check(near(math.fsum(d["contribution_gap_bb"]), d["call_minus_open_bb"]), "gap delta changed")
        deltas.append(d)
    return deltas


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    default = ROOT / "target/release" / ("pokerlab.exe" if os.name == "nt" else "pokerlab")
    parser.add_argument("--current", type=Path, default=Path(os.environ.get("POKERLAB_BIN", default)))
    parser.add_argument("--previous", type=Path)
    parser.add_argument("--output", type=Path)
    parser.add_argument("--cases", default="R09,D10")
    parser.add_argument("--repeat", type=int, default=len(SEEDS), choices=range(1, len(SEEDS) + 1))
    parser.add_argument("--samples", type=int, default=10000)
    args = parser.parse_args()
    queries = {**robustness("R09"), **depth("D10")}
    tags = [s.strip().upper() for s in args.cases.split(",")]
    check(len(set(tags)) == len(tags) and set(tags) <= queries.keys(), "select R09, D10 or both")
    check(8 <= args.samples <= 10000, "choose 8 to 10000 evaluation deals")
    check(not args.output or not args.output.exists(), "choose a new output path")
    binaries = {"current": args.current.resolve(strict=True)}
    if args.previous:
        binaries["previous"] = args.previous.resolve(strict=True)
    cases = [dict(id=t, input=queries[t], versions={}) for t in tags]
    report = dict(binary_sha256={k: hashlib.sha256(p.read_bytes()).hexdigest() for k, p in binaries.items()},
                  samples=args.samples, budget_ms=2000, outcomes=OUTCOMES, cases=cases,
                  limits=[
                      "Each gap is call minus the specified raise. Both actions use the same evaluation deals.",
                      "Both axes of difference_se_bb and all action vectors follow menu order.",
                      "Branch rates and contributions use all deals. Branch vectors follow outcomes order.",
                      "Untrained rates count missing policies per later preflop decision. No decisions gives null.",
                      "Mix SE uses the full paired covariance at fixed frequencies. SEs exclude fitting uncertainty.",
                      "The first two fits share an evaluation seed. Means are descriptive, not independent trials.",
                      "Version deltas compare fitted models. The API does not report cross-build covariance.",
                      "Estimated training time is first minus repeat adaptive time. No cache-hit flag is exposed."
                  ])
    for name, binary in binaries.items():
        with server(binary) as post:
            for case in cases:
                trials = []
                for training, seed in SEEDS[:args.repeat]:
                    r = measure(post, case, training, seed, args.samples)
                    trials.append(r)
                    print(f"{case['id']} {name} {training}/{seed}  "
                          f"gap {r['call_minus_open_bb']:+.4f} BB  paired SE {r['paired_se_bb']:.4f}  "
                          f"mix {r['mix_ev_bb']:+.4f} BB  training estimate "
                          f"{r['timing']['estimated_train_ms']:.0f} ms", flush=True)
                case["versions"][name] = dict(trials=trials, summary=summarize(trials))
    if args.previous:
        for case in cases:
            case["current_minus_previous"] = compare(case)
    if args.output:
        with args.output.open("x", encoding="utf-8") as out:
            json.dump(report, out, allow_nan=False, ensure_ascii=False, indent=2)
            out.write("\n")


if __name__ == "__main__":
    main()
