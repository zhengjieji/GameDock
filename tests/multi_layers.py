#!/usr/bin/env python3
"""Repeat paired production-policy probes against an independent river oracle."""
import argparse
from itertools import combinations
import json
from math import comb, fsum, sqrt
from pathlib import Path
import subprocess
import sys

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scripts"))
from build_practice_library import five, require  # noqa: E402

REPORT = ROOT / "docs/benchmarks/multi-layers-0410.json"
DECK = [r + s for r in "23456789TJQKA" for s in "cdhs"]
BOARDS = ["Kh 8s 3c 6d 2h", "2c 2d 8c Qh As", "4h 7h 9h Jd Ks"]
CHOSEN = tuple(sorted(map(DECK.index, ("Ac", "3h"))))
DEALS = comb(45, 2) * comb(43, 2)
REPEATS = 64


def showdown_table(board):
    cards = [DECK[c] for c in board]
    return {
        (i, j): max(map(five, combinations(cards + [DECK[i], DECK[j]], 5)))
        for i, j in combinations((c for c in range(52) if c not in board), 2)
    }


def oracle(hole, ranking):
    """Exact, disjoint, ordered rival holdings. Include every tie multiplicity."""
    hero = ranking[hole]
    lower, equal = [0] * 52, [0] * 52
    for (i, j), rival in ranking.items():
        if i in hole or j in hole or rival > hero:
            continue
        count = equal if hero == rival else lower
        count[i] += 1
        count[j] += 1
    wins, ties = sum(lower) // 2, sum(equal) // 2
    # Subtract collisions on each card. Identical two-card hands were
    # subtracted twice, so add back their count for same-class pairs.
    ww = wins * (wins + 1) - sum(n * n for n in lower)
    tt = ties * (ties + 1) - sum(n * n for n in equal)
    wt = wins * ties - sum(a * b for a, b in zip(lower, equal))
    main = (3 * (ww + wt) + tt) / (3 * DEALS)
    side = (2 * wins + ties) / (2 * comb(45, 2))
    return main, side


def direct(hole, ranking):
    """Cross-check the counting shortcut with explicit payouts for one hand."""
    hero = ranking[hole]
    rivals = [(1 << a | 1 << b, rank) for (a, b), rank in ranking.items()
              if a not in hole and b not in hole]
    deals = payout = 0
    for deep, first in rivals:
        side = 360 if hero > first else 180 if first == hero else 0
        for short, second in rivals:
            if deep & short:
                continue
            deals += 1
            payout += side
            if hero >= first and hero >= second:
                payout += 60 // (1 + (hero == first) + (hero == second))
    require(deals == DEALS, "incorrect number of disjoint deals")
    return payout / deals - 160


def metrics(rows):
    total = len(rows) * REPEATS
    result = {"hands": len(rows), "paired_decisions": total}
    for i, key in enumerate(("flat", "layered")):
        bias, error, loss, calls = [], [], [], 0
        for exact, old, new in rows:
            s, ss, called = (old, new)[i]
            require(0 <= called <= REPEATS, "invalid call count")
            calls += called
            bias.append(s / 6 - REPEATS * exact)
            error.append(ss / 36 - 2 * exact * s / 6 + REPEATS * exact ** 2)
            loss.append((REPEATS - called if exact > 0 else called) * abs(exact))
        result[key] = {
            "probe_bias_chips": round(fsum(bias) / total, 6),
            "probe_rmse_chips": round(sqrt(fsum(error) / total), 6),
            "policy_calls": calls,
            "policy_regret_chips": round(fsum(loss) / total, 6),
        }
    return result


def experiment():
    run = subprocess.run(
        ["cargo", "test", "--release", "--locked", "--offline", "-p", "arena-bots",
         "--lib", "report_multi_layers", "--", "--ignored", "--nocapture"],
        cwd=ROOT, stdout=subprocess.PIPE, encoding="utf-8",
    )
    if run.returncode:
        raise SystemExit(run.stdout[-1200:])
    cases = [json.loads(line.split(" ", 1)[1]) for line in run.stdout.splitlines()
             if line.startswith("MULTI_LAYERS ")]
    require(len(cases) == len(BOARDS), "missing Rust output")
    combined, summaries, residuals = [], [], []
    for case, label in zip(cases, BOARDS):
        board = case["board"]
        require([DECK[c] for c in board] == label.split(), "wrong board")
        require((case["main"], case["side"], case["call"]) == (60, 360, 160), "wrong price")
        require((case["seed"], case["repeats"]) == (0x04105001, REPEATS), "wrong sampler")
        ranking = showdown_table(board)
        require([tuple(row[0]) for row in case["rows"]] == list(ranking), "incomplete hole coverage")
        rows, example = [], {}
        for cards, old, new, lookup_ev in case["rows"]:
            hole = tuple(cards)
            main, side = oracle(hole, ranking)
            exact = 60 * main + 360 * side - 160
            residuals.append(abs(lookup_ev - exact))
            require(residuals[-1] < 1e-10, "V3 joint lookup differs from oracle")
            if hole == CHOSEN:
                require(abs(direct(hole, ranking) - exact) < 1e-10, "oracle disagreement")
                example = {
                    "hole": "Ac 3h", "main_share": round(main, 9), "side_share": round(side, 9),
                    "flat_population_ev": round(420 * main - 160, 6),
                    "exact_ev": round(exact, 6), "flat_calls": old[2], "layered_calls": new[2],
                }
            rows.append((exact, old, new))
        combined.extend(rows)
        summaries.append({"board": label, **metrics(rows), "example": example})
    overall = metrics(combined)
    for metric in ("probe_rmse_chips", "policy_regret_chips"):
        require(overall["layered"][metric] < overall["flat"][metric], f"no aggregate gain for {metric}")
    return {
        "version": "0.41.0", "policy": "conditioned_v2 postflop continuation",
        "opponents": "two uniform disjoint hands", "ordered_deals_per_hand": DEALS,
        "seed": 0x04105001, "probes_per_decision": 12, "repeats_per_hand": REPEATS,
        "main": 60, "side": 360, "call": 160, "rake": 0,
        "v3_disjoint_river": {"checked": len(residuals),
                              "max_abs_error_chips_rounded_12dp": round(max(residuals), 12)},
        "overall": overall, "cases": summaries,
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--verify", action="store_true", help="compare against the committed report")
    mode.add_argument("--write", action="store_true", help="replace the committed report")
    args = parser.parse_args()
    report = experiment()
    if args.verify:
        require(json.loads(REPORT.read_text(encoding="utf-8")) == report, "multi-layer report differs")
    if args.write:
        REPORT.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
    print(json.dumps(report["overall"] if args.write or args.verify else report, indent=2))


if __name__ == "__main__":
    main()
