"""Seed sensitivity and coverage of six predeclared preflop drills.

    python -B tests/preflop_stability_panel.py --before OLD_EXE --output base.json
    python -B tests/preflop_stability_panel.py --before OLD_EXE --reuse-before base.json --after NEW_EXE --output panel.json
    python -B tests/preflop_stability_panel.py --verify panel.json

Without --reuse-before the comparison starts both local servers sequentially.
--verify is offline. Optional --before and --after verify binary fingerprints.
This diagnostic never selects a policy or scores its strength.
"""
import argparse
import hashlib
from itertools import combinations
import json
import math
from pathlib import Path
from statistics import mean

from preflop_policy import DRILL, check, hero_class, near, server, stacks, verify_policy


TRAINING = (42, 782345, 1803199)
TRAIN_SAMPLES, ADJUSTMENT, EVALUATION = 65536, 256, 2000


def move(action, to=0):
    return dict(action=action, to=to)


def fixture(tag, seed, n, sb, bb, ante, chips, history, hero, prices, custom):
    actions = [move("raise_to", v) if type(v) is int else move(v) for v in history]
    q = dict(players=n, sb=sb, bb=bb, ante=ante, history=actions, hero=hero, seed=seed)
    q["stacks" if isinstance(chips, list) else "buy_in"] = chips
    menu = [move("fold"), move("call"), *(move("raise_to", v) for v in prices), move("all_in")]
    return dict(id=tag, question=q, blind_menu=menu, answer=move("raise_to", custom))


# A06/A05 use the matrix's AKo focus class, not the arbitrary 7c6d range placeholder.
# Preserve the original calls, stack asymmetries and the wrap to seat 0 in T09.
PANEL = [
    fixture("A06", 932154001, 6, 5, 10, 0, 1000, [], "AsKh", [23, 33], 27),
    fixture("A05", 932154002, 5, 3, 6, 1, 1150, ["fold", 15, "call"], "AsKh", [51, 77], 63),
    fixture("T09", 932154003, 6, 10, 20, 0, [2440, 2817, 1940, 3300, 2900, 2219],
            [47, "fold", "fold", "fold", 161, "fold"], "KdTh", [383, 537], 373),
    fixture("P08", 932154004, 8, 4, 5, 0, [305, 320, 335, 350, 365, 260, 275, 290],
            ["fold", 16] + ["call"]*4, "9h8d", [82, 127], 28),
    fixture("P09", 932154005, 9, 2, 7, 1, [428, 449, 470, 491, 512, 533, 365, 386, 407],
            ["fold", 22] + ["call"]*5, "Ah6s", [133, 209], 38),
    fixture("D10", 932154006, 9, 5, 10, 1, 2250, [], "JsJc", [23, 33], 26),
]


def request(case, training):
    return dict(case["question"], answer=case["answer"], adaptive=True,
                include_to=case["answer"]["to"], training_seed=training,
                max_samples=EVALUATION, budget_ms=2000)


def digest(value):
    raw = json.dumps(value, sort_keys=True, separators=(",", ":"), allow_nan=False)
    return hashlib.sha256(raw.encode()).hexdigest()


def executable(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def check_blind(case, blind):
    q = case["question"]
    n, history = q["players"], q["history"]
    pos = blind["position"]
    check(set(blind) == {"hero", "actors", "position", "choices"} and blind["hero"] == q["hero"]
          and blind["choices"] == case["blind_menu"], "blind question drift or answer leaked")
    check(pos["board"] == [] and pos["street"] == "preflop" and pos["actor"] == len(history) % n
          and blind["actors"] == list(range(len(history))), "incorrect public prefix")
    # Only the first orbit is played. Calls always cover the full price.
    bets = [0]*(n-2) + [q["sb"], q["bb"]]
    folded = set()
    for seat, m in enumerate(history):
        if m["action"] == "fold":
            folded.add(seat)
        else:
            bets[seat] = m["to"] if m["action"] == "raise_to" else max(bets)
    for i, (start, bet, row) in enumerate(zip(stacks(q), bets, pos["seats"], strict=True)):
        paid = bet + q["ante"]
        check(row == dict(bet=bet, paid=paid, stack=start-paid, state="folded" if i in folded else "active"),
              "changed seat, blind or contribution")
    legal = pos["legal"]
    check(pos["pot"] == sum(bets) + n*q["ante"] and legal["call_add"] == max(bets)-bets[pos["actor"]]
          and legal["min_raise_to"] <= case["answer"]["to"] < legal["max_raise_to"]
          and case["answer"] not in blind["choices"], "expected one extra ordinary price")


def validate(case, record):
    tag = case["id"]
    blind = record["blind"]
    check(tag == record["id"], "panel reordered")
    check_blind(case, blind)
    menu = blind["choices"] + [case["answer"]]
    for fit, trial in zip(TRAINING, record["trials"], strict=True):
        q, reply = trial["request"], trial["response"]
        check(q == request(case, fit) and q["seed"] not in TRAINING, "changed seed or request")
        check(all(reply[k] == blind[k] for k in ("position", "actors", "hero"))
              and reply["choices"] == menu and reply["answer"] == case["answer"], "answer or menu drift")
        model = reply["adaptive"]
        check(model["training_seed"] == fit and model["train_samples"] == TRAIN_SAMPLES
              and model["adjustment_per_class"] == ADJUSTMENT and model["samples"] == EVALUATION,
              f"{tag}: changed fit or sample budget")
        check(model["representative_indices"] == list(range(len(menu))), "unexpected equivalent actions")
        check([move(a["action"], a["to"]) for a in model["actions"]] == menu, "reordered strategy")
        verify_policy(tag, q, reply, require_breakdown=True)
        for row in model["table"]:
            p = row["before_adjustment"]
            check(row["visits"] > 0 and len(p) == len(menu) and all(0 <= w <= 1 for w in p)
                  and near(math.fsum(p), 1), "incomplete class or initial mix")


def collect(binary):
    fingerprint = executable(binary)
    records = []
    with server(binary.resolve()) as post:
        for case in PANEL:
            blind, _ = post(DRILL, case["question"])
            check_blind(case, blind)
            trials = []
            for fit in TRAINING:
                q = request(case, fit)
                reply, _ = post(DRILL, q)
                # The static book is not a measurement of the fitted policy.
                reply.pop("book", None)
                trials.append(dict(request=q, response=reply))
            record = dict(id=case["id"], blind=blind, trials=trials)
            validate(case, record)
            records.append(record)
            print(binary.name, case["id"], "validated", flush=True)
    check(executable(binary) == fingerprint, "executable changed during sampling")
    return dict(binary_sha256=fingerprint, cases=records)


def tv(a, b):
    return math.fsum(abs(x-y) for x, y in zip(a, b, strict=True))/2


def coverage(rows):
    # The API counts all downstream preflop visits, including hero re-entry.
    # Only the jam guarantees that subsequent decisions are opponents' alone.
    d = sum(a["breakdown"]["decisions"] for a in rows)
    u = sum(a["breakdown"]["untrained"] for a in rows)
    return dict(decisions=d, untrained=u, untrained_share=u/d if d else None)


def contrast(rows, i, j, bb):
    delta = (rows[i]["ev"] - rows[j]["ev"])/bb
    se = rows[i]["difference_se"][j]/bb
    lo, hi = [v/bb for v in rows[i]["difference_loo"][j]]
    # Same one-way criterion as clearlyAhead in the training UI.
    clear = 1 if delta > 3*se and lo > 0 else -1 if delta < -3*se and hi < 0 else 0
    return dict(delta_bb=delta, paired_se_bb=se, loo_bb=[lo, hi], clear=clear)


def describe(case, record):
    q = case["question"]
    hero = hero_class(q["hero"])
    models = [t["response"]["adaptive"] for t in record["trials"]]
    tables = [{r["class"]: r for r in m["table"]} for m in models]
    actions = [m["actions"] for m in models]
    menu = case["blind_menu"] + [case["answer"]]
    size = range(len(menu))
    pairs = list(combinations(range(len(TRAINING)), 2))
    comparisons = []
    for i, j in pairs:
        metrics = {}
        for name, k in (("initial", "before_adjustment"), ("fitted", "frequencies")):
            shifts = {h: tv(tables[i][h][k], tables[j][h][k]) for h in sorted(tables[i])}
            metrics[name] = dict(equal_class_tv=mean(shifts.values()), focus_tv=shifts[hero])
        comparisons.append(dict(seeds=[TRAINING[i], TRAINING[j]], **metrics))

    contrasts = []
    for i, j in combinations(size, 2):
        estimates = [contrast(rows, i, j, q["bb"]) for rows in actions]
        flips = [[TRAINING[a], TRAINING[b]] for a, b in pairs
                 if estimates[a]["delta_bb"] * estimates[b]["delta_bb"] < 0]
        clear = [[TRAINING[a], TRAINING[b]] for a, b in pairs
                 if estimates[a]["clear"] * estimates[b]["clear"] == -1]
        contrasts.append(dict(indices=[i, j], estimates=estimates,
                              reversals=flips, clear_reversals=clear))
    prices = []
    for i in size:
        rows = [r[i] for r in actions]
        related = [c for c in contrasts if i in c["indices"]]
        freq = [r["frequency"] for r in rows]
        prices.append(dict(**menu[i], custom=i == len(menu)-1, coverage=coverage(rows),
                           focus_frequencies=freq, focus_spread=max(freq)-min(freq),
                           focus_ev_bb=[r["ev"]/q["bb"] for r in rows],
                           mean_class_abs_shift=mean(abs(tables[a][h]["frequencies"][i] -
                                                         tables[b][h]["frequencies"][i])
                                                     for a, b in pairs for h in sorted(tables[a])),
                           reversals=sum(len(c["reversals"]) for c in related),
                           clear_reversals=sum(len(c["clear_reversals"]) for c in related)))
    return dict(id=case["id"], focus=hero, prices=prices, contrasts=contrasts,
                training_pairs=comparisons, coverage=coverage([a for r in actions for a in r]),
                equal_class_tv=mean(p["fitted"]["equal_class_tv"] for p in comparisons),
                focus_tv=mean(p["fitted"]["focus_tv"] for p in comparisons),
                initial_equal_class_tv=mean(p["initial"]["equal_class_tv"] for p in comparisons),
                initial_focus_tv=mean(p["initial"]["focus_tv"] for p in comparisons),
                comparisons=len(contrasts)*len(pairs),
                reversals=sum(len(c["reversals"]) for c in contrasts),
                clear_reversals=sum(len(c["clear_reversals"]) for c in contrasts))


def summarize(run):
    fingerprint = run["binary_sha256"]
    check(len(fingerprint) == 64 and all(c in "0123456789abcdef" for c in fingerprint), "bad binary hash")
    results, visits = [], []
    for case, record in zip(PANEL, run["cases"], strict=True):
        validate(case, record)
        results.append(describe(case, record))
        for trial in record["trials"]:
            visits.extend(trial["response"]["adaptive"]["actions"])
    stats = {k: mean(r[k] for r in results) for k in
             ("equal_class_tv", "focus_tv", "initial_equal_class_tv", "initial_focus_tv")}
    stats.update({k: sum(r[k] for r in results) for k in ("comparisons", "reversals", "clear_reversals")})
    return dict(cases=results, overall=dict(**stats, coverage=coverage(visits),
                custom_coverage=coverage([a for r in run["cases"] for trial in r["trials"]
                                          for a in trial["response"]["adaptive"]["actions"][-1:]]),
                opponent_only_jam=coverage([a for a in visits if a["action"] == "all_in"])))


def report(runs):
    check(set(runs) in ({"before"}, {"before", "after"}), "invalid sides")
    summaries = {k: summarize(r) for k, r in runs.items()}
    if "after" in runs:
        for a, b in zip(runs["before"]["cases"], runs["after"]["cases"], strict=True):
            check(a["blind"] == b["blind"], "different blind questions or positions")
    return dict(format="preflop_stability_v1", panel=PANEL, training_seeds=list(TRAINING),
                method=[
                    "Six fixed stress cases. Reproducibility and coverage only. No strength inference.",
                    "All three fits on both binaries use the same independent evaluation seed per case.",
                    "TV = half L1 by class and seed pair, then equal classes and cases, without reach weighting.",
                    "Prices follow menu order. Each estimates or focus array follows training_seeds.",
                    "Delta is first minus second, in BB from this decision. Paired SE conditions on one fit.",
                    "Reversal = opposite signs. Clear = both signs exceed 3 paired SE and survive every single deletion.",
                    "Count each unordered action pair and fit pair once. Each incident price also lists its count.",
                    "Coverage pools subsequent preflop visits, including hero re-entry. Only jam guarantees opponents alone.",
                    "No visits gives null. Reused deals and pairs are dependent. This is a descriptive screen."
                ], runs=runs, measurements_sha256=digest(runs), summaries=summaries)


def read_checked(path, before=None, after=None):
    data = json.loads(path.read_bytes())
    runs = data["runs"]
    check(digest(data) == digest(report(runs)), "archive or recomputed metrics differ")
    for side, path in (("before", before), ("after", after)):
        if path:
            check(side in runs and runs[side]["binary_sha256"] == executable(path),
                  f"{side}: executable fingerprint mismatch")
    return data


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for option in ("before", "after", "reuse-before", "verify", "output"):
        parser.add_argument("--" + option, type=Path)
    args = parser.parse_args()
    if args.verify:
        check(not args.reuse_before and not args.output, "--verify is offline and read-only")
        data = read_checked(args.verify, args.before, args.after)
    else:
        check(args.before and args.output, "provide --before EXE and --output PATH")
        check(all(args.output.resolve() != p.resolve() for p in
                  (args.before, args.after, args.reuse_before) if p), "output would overwrite an input")
        if args.reuse_before:
            base = read_checked(args.reuse_before, args.before)
            check(args.after and set(base["runs"]) == {"before"}, "expected baseline and a candidate")
            runs = base["runs"]
        else:
            runs = dict(before=collect(args.before))
        if args.after:
            runs["after"] = collect(args.after)
        data = report(runs)
        args.output.write_text(json.dumps(data, allow_nan=False, separators=(",", ":")) + "\n",
                               encoding="utf-8")
        read_checked(args.output, args.before, args.after)
    for side, result in data["summaries"].items():
        print(side, json.dumps(result["overall"]))


if __name__ == "__main__":
    main()
