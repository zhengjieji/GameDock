#!/usr/bin/env python3
"""Audit V3 split-pot river decisions under disjoint uniform opponent holdings."""
import argparse
from functools import lru_cache
from itertools import combinations
import json
from math import comb, fsum, sqrt
import subprocess

from multi_layers import DECK, ROOT, oracle, require, showdown_table

REPORT = ROOT / "docs/benchmarks/river-matching-0420.json"
BOARDS = ["Kh 8s 3c 6d 2h", "2c 2d 8c Qh As", "4h 7h 9h Jd Ks",
          "Th Js 8h 3d 2h", "4c 5c 8c 9d Ts", "Tc Jc Qc Kc Ac"]


def grouped_deals(hole, ranking):
    """Deal opponent seats in order using counts of interchangeable cards.

    This oracle explicitly draws both cards of every seat. Its state count
    grows quickly, so use it only on hands with at most five card groups.
    """
    target = ranking[hole]
    cards = {c for h in ranking for c in h} - set(hole)
    colors = {}
    for (a, b), hand in ranking.items():
        if a in cards and b in cards:
            colors[a, b] = colors[b, a] = (target > hand) - (target < hand)
    buckets = []
    for a in sorted(cards):
        for group in buckets:
            b = group[0]
            if all(colors[a, c] == colors[b, c] for c in cards - {a, b}):
                group.append(a)
                break
        else:
            buckets.append([a])
            if len(buckets) > 5:
                return None
    pairs = []
    for i, first in enumerate(buckets):
        for j, second in enumerate(buckets[:i+1]):
            outcomes = {colors[a, b] for a in first for b in second if a != b}
            if not outcomes:
                continue
            require(len(outcomes) == 1, "non-interchangeable bucket")
            result = outcomes.pop()
            if result >= 0:
                pairs.append((i, j, int(result == 0)))

    @lru_cache(None)
    def deal(left, ties):
        remain = 8 - (45 - sum(left)) // 2
        awards = [[0]*9 for _ in range(remain+1)]
        awards[0][ties] = 1
        if remain:
            for i, j, tied in pairs:
                ways = comb(left[i], 2) if i == j else left[i] * left[j]
                if not ways:
                    continue
                after = list(left)
                after[i] -= 1
                after[j] -= 1
                for n, counts in enumerate(deal(tuple(after), ties + tied), 1):
                    for t, count in enumerate(counts):
                        awards[n][t] += ways * count
        return awards

    payouts = deal(tuple(map(len, buckets)), 0)
    deal.cache_clear()
    total = 1
    result = [(1.,0.,0.)]
    for k in range(1, 9):
        total *= comb(47 - 2*k, 2)
        def chips(pot, before):
            # Enumerate actual subsets of opponents who tie the caller.
            amount = 0
            for t, ways in enumerate(payouts[k]):
                if ways:
                    for others in combinations(range(k), t):
                        j = sum(c < before for c in others)
                        amount += (ways // comb(k,t)) * len(range(j, pot, t+1))
            return amount / total
        share = fsum(v/(t+1) for t,v in enumerate(payouts[k])) / total
        result.append((share,chips((k+1)*20,k-1),chips((k+1)*60,k)))
    return result


def summary(rows):
    n = len(rows)
    delta = [old[1] - chips for old, _, chips, _ in rows]
    def loss(index):
        return fsum(max(0, row[2]) - row[index][2] * row[2] for row in rows) / n
    return {
        "decisions": n,
        "changed_after_counting": sum(old[2] != new[2] for old, new, _, _ in rows),
        "changed_final": sum(old[2] != call for old, _, _, call in rows),
        "old_minus_new_bias_chips": round(fsum(delta) / n, 8),
        "old_minus_new_rmse_chips": round(sqrt(fsum(d*d for d in delta) / n), 8),
        "max_abs_delta_chips": round(max(map(abs, delta)), 8),
        "old_opportunity_cost_chips": round(loss(0), 8),
        "counted_opportunity_cost_chips": round(loss(1), 8),
        "final_opportunity_cost_chips": round(fsum(max(0, e)-e*c for _,_,e,c in rows)/n,8),
    }


def compare():
    run = subprocess.run(
        ["cargo", "test", "--release", "--locked", "--offline", "-p", "arena-bots",
         "--lib", "report_split_river_fields", "--", "--ignored", "--nocapture"],
        cwd=ROOT, stdout=subprocess.PIPE, encoding="utf-8",
    )
    if run.returncode:
        raise SystemExit(run.stdout[-1000:])
    records = [json.loads(line.split(" ", 1)[1]) for line in run.stdout.splitlines()
               if line.startswith("RIVER_MATCH ")]
    require(len(records) == 6 * len(BOARDS), "missing Rust output")
    by_k = {k: [] for k in range(3, 9)}
    checks, errors, examples, shifts = [], [], [], []
    sensitive = None
    for idx, label in enumerate(BOARDS):
        board = list(map(DECK.index, label.split()))
        ranking = showdown_table(board)
        last = {hole: oracle(hole, ranking)[0] for hole in ranking}
        ordered = {}
        for hole in list(ranking)[::13]:
            trial = grouped_deals(hole, ranking)
            if trial is not None:
                ordered[hole] = trial
                require(abs(trial[2][0] - last[hole]) < 1e-12, "pair oracles disagree")
                if len(ordered) >= 6:
                    break
        checks.append({"board": label, "holes": [" ".join(DECK[c] for c in h) for h in ordered]})
        for k in range(3, 9):
            data = records[idx * 6 + k - 3]
            require((data["board"], data["opponents"]) == (board, k), "wrong river or seat count")
            rows = data["rows"]
            require([tuple(row[0]) for row in rows] == list(ranking), "incomplete hand coverage")
            # All k+1 seats have uniform disjoint holdings. By symmetry,
            # each receives 1/(k+1) of the main pot on average.
            expected = 1 / (k + 1)
            actual = fsum(new[0] for _, _, new, _, _ in rows) / len(rows)
            errors.append(abs(actual - expected))
            shifts.append(abs(fsum(old[0] for _, old, _, _, _ in rows) / len(rows) - expected))
            for raw, old, new, chips, call in rows:
                hole = tuple(raw)
                if hole in ordered:
                    errors.append(abs(new[0] - ordered[hole][k][0]))
                    expected_chips = ordered[hole][k][1]+ordered[hole][k-1][2]-60
                    require(abs(chips-expected_chips)<1e-9, "integer payout disagrees")
                ev = (k + 1) * 20 * new[0] + k * 60 * last[hole] - 60
                require(abs(ev - new[1]) < 1e-9, "wrong main/side weighting")
                last[hole] = new[0]
                require(call==(chips>=0), "terminal action disagrees")
                by_k[k].append((old,new,chips,call))
                if not old[2] and chips>0 and sensitive is None:
                    superior=next((pair for pair, rank in ranking.items()
                                   if rank>ranking[hole] and not set(pair)&set(hole)),None)
                    if superior is not None:
                        sensitive=dict(board=label, hole=" ".join(DECK[c] for c in hole),
                                       opponents=k, uniform_ev=round(chips,8),
                                       fixed_deep_rival=" ".join(DECK[c] for c in superior),
                                       fixed_rival_ev=-60,old_call=False,final_call=True)
                if old[2] and not new[2] and chips>0:
                    examples.append(dict(board=label, hole=" ".join(DECK[c] for c in hole),
                                         opponents=k, old_ev=round(old[1], 8), new_ev=round(new[1], 8),
                                         chips_ev=round(chips,8), old_call=old[2], counted_call=new[2]))
    require(max(errors) < 1e-12 and max(shifts) > 1e-4, "unexpected share errors")
    require(sum(len(c["holes"]) for c in checks) >= 12, "too few independent comparisons")
    all_rows = sum(by_k.values(), [])
    return {
        "version": "0.42.0", "baseline": "0.41.0 layered river",
        "opponents": "uniform disjoint, no rake", "short_stack": 20, "deep_stack": 80,
        "call": 60, "overall": summary(all_rows),
        "by_opponents": {str(k): summary(rows) for k, rows in by_k.items()},
        "direct_ordered_deals": checks,
        "direct_share_checks": sum(len(c["holes"]) for c in checks) * 6,
        "symmetric_average_checks": len(shifts),
        "old_max_abs_symmetry_error": round(max(shifts), 12),
        "new_max_abs_share_error_rounded_12dp": round(max(errors), 12),
        "counting_only_worst_new_missed_call": max(examples, key=lambda e: e["chips_ev"]),
        "sensitivity_to_nonuniform_deep_rival": sensitive,
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--verify", action="store_true")
    mode.add_argument("--write", action="store_true")
    args = parser.parse_args()
    result = compare()
    if args.verify:
        require(result == json.loads(REPORT.read_text(encoding="utf-8")), "river report differs")
    if args.write:
        REPORT.write_text(json.dumps(result, indent=2) + "\n", encoding="utf-8")
    print(json.dumps(result["overall"] if args.verify or args.write else result, indent=2))


if __name__ == "__main__":
    main()
