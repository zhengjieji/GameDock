#!/usr/bin/env python3
"""One explicit CUDA workstation replay of the fixed v0.40 Qc7h example.

Reserve 24 GiB free RAM. One full solve, then two projections of that same
checkpoint. This checks reproduction and conditional EVs, not convergence.
"""
import argparse
from hashlib import sha256
import json
from math import prod
import os
from pathlib import Path

from river_quality import api, cards, job, local_server, rank, require


# Minimal source fixture extracted from dist/replay-whole-0400.json. No
# dependency on git-ignored dist/ artifacts or an archived optimizer state.
BOOK = dict(players=2, sb=1, bb=2, ante=0, buy_in=200, board=["Kd", "8h", "7d"],
            history=[dict(action="raise_to", to=5), dict(action="call")])
EXACT = [dict(path=[0], to=[5]), dict(prior=[[0, 5, 5]], path=[0], to=[10]),
         dict(prior=[[0, 5, 5], [0, 10, 10]], path=[], to=[20])]
HERO = "Qc7h"
OLD = {
    "As": dict(source_id=46202, reach=5.924742658727897e-7,
               strategy=[.9652278243048559, .03477217569514413],
               ev=[-9.725194851803671, -10.327887526464973]),
    "2s": dict(source_id=46026, reach=5.705412712539989e-7,
               strategy=[.3494345857308016, .6505654142691983],
               ev=[-7.318830160970162, -10.04416609683332]),
}
TREE = dict(node_count=85264, exported_nodes=52, strategy_cells=198494592)


def prepare(conn):
    book = api(conn, "/api/study/book_ranges", BOOK)
    require([len(book[s]) for s in ("oop", "ip")] == [1152, 1176], "range count changed")
    q = {k: book[k] for k in ("board", "pot", "stack", "min_bet", "oop", "ip")}
    require([q["board"], q["pot"], q["stack"], q["min_bet"]] == [BOOK["board"], 10, 195, 2],
            "preflop history projection changed")
    # Force CUDA so an unavailable device fails instead of falling back to CPU.
    q.update(algorithm="dcfr", root_only=False, bets=[50], raises=[], max_raises=0,
             allow_all_in=False, exact_actions=EXACT, export_runout=["Td", "As"],
             backend="cuda", threads=8, large_tree=True, iterations=100,
             collect_curve=True, save_checkpoint=True)
    estimate = api(conn, "/api/jobs/estimate", q)
    require(estimate["complete"] and estimate["fits"] and all(estimate[k] == v for k, v in TREE.items()),
            "full tree changed or exceeds workstation budget")
    return q, book["version"]


def follow(q, result, river):
    """Derive each player's action reach directly from the two earlier streets."""
    board = q["board"] + ["Td", river]
    tree = result["nodes"]
    n = tree[0]
    weights = {s: {x["combo"]: x["weight"] for x in q[s]} for s in ("oop", "ip")}
    path, own_steps = [n["id"]], []
    for depth, size in [(3, 5), (4, 10)]:
        for side, label in [("oop", "Check"), ("ip", f"Bet {size}"), ("oop", f"Call {size}")]:
            require(n["actor"] == side and n["board"] == board[:depth], "wrong betting line")
            idx = [a["label"] for a in n["actions"]].index(label)
            for row in n["combos"]:
                h, p = row["combo"], row["strategy"][idx]
                weights[side][h] *= p
                if side == "oop" and h == HERO:
                    own_steps.append(p)
            edge = n["actions"][idx]
            nxt = edge["child"]
            if nxt is None:
                nxt = next(r["child"] for r in edge["runouts"] if r["card"] == board[depth])
            n = tree[nxt]
            path.append(n["id"])
    require(n["board"] == board and n["actor"] == "oop" and n["pot"] == 40, "wrong river")
    require(len(own_steps) == 4, "missing earlier hand")
    return n, weights, path, own_steps


def choices(n, labels):
    require([a["label"] for a in n["actions"]] == labels, "unexpected river action set")
    require(all(not row["locked"] for row in n["combos"]), "expected an unlocked replay")
    return {r["combo"]: r["strategy"][1] for r in n["combos"]}


def mask(hand):
    return sum(1 << (4*"23456789TJQKA".index(r) + "cdhs".index(s)) for r, s in cards(hand))


def independent(tree, n, weights):
    """Enumerate disjoint deals at this four-decision river, with no clairvoyance.

    Work in chips from this decision (P=40) and subtract 15 previously paid
    by the BB only when comparing raw action values to the original solve.
    """
    board = tuple(n["board"])
    check, bet = [tree[a["child"]] for a in n["actions"]]
    reply = tree[check["actions"][1]["child"]]
    opening = choices(n, ["Check", "Bet 20"])
    responses = choices(reply, ["Fold", "Call 20"])
    stab = choices(check, ["Check", "Bet 20"])
    calls = choices(bet, ["Fold", "Call 20"])
    ip = [(mask(h), rank(board, h), weights["ip"][h], p, calls[h]) for h, p in stab.items()]
    # Per IP hand, accumulate the value of checking, betting when checked to,
    # or calling a lead. A fold is always worth zero from this decision.
    sums = [[0., 0., 0.] for _ in ip]
    mass = oop_gain = oop_value = ip_gain = ip_value = 0.
    pair_count = 0
    for h, lead in opening.items():
        dead, strength = mask(h), rank(board, h)
        w, call = weights["oop"][h], responses[h]
        total = checked = check_call = bet_value = 0.
        for j, (other, rank_ip, v, bets_ip, calls_ip) in enumerate(ip):
            if dead & other or not w or not v:
                continue
            pair_count += 1
            total += v
            # OOP earns 40/20/0 on check-through, 60/20/-20 on bet-call.
            showdown = 40 if strength > rank_ip else 0 if strength < rank_ip else 20
            called = 2*showdown - 20
            checked += v * (1-bets_ip) * showdown
            check_call += v * bets_ip * called
            bet_value += v * ((1-calls_ip)*40 + calls_ip*called)
            acc = sums[j]
            acc[0] += w * (1-lead) * (40-showdown)
            acc[1] += w * (1-lead) * ((1-call)*40 + call*(40-called))
            acc[2] += w * lead * (40-called)
        # This hand must use one call frequency against the whole IP range.
        policy_check = checked + call*check_call
        best_check = checked + max(0., check_call)
        value = (1-lead)*policy_check + lead*bet_value
        oop_value += w*value
        oop_gain += w*(max(best_check, bet_value)-value)
        mass += w*total
        if h == HERO:
            target = dict(ev=[policy_check/total-15, bet_value/total-15],
                          continuation=[best_check/total-15, bet_value/total-15],
                          reach=w*total)
    for (_, _, v, bets_ip, calls_ip), (check_ev, bet_ev, call_ev) in zip(ip, sums, strict=True):
        value = (1-bets_ip)*check_ev + bets_ip*bet_ev + calls_ip*call_ev
        ip_value += v*value
        ip_gain += v*(max(check_ev, bet_ev) + max(0., call_ev) - value)
    target["reach"] /= mass
    return dict(**target, oop_gain=oop_gain/mass, ip_gain=ip_gain/mass,
                pot_ev=(oop_value+ip_value)/mass, positive_pairs=pair_count)


def delta(a, b):
    return max(abs(x-y) for x, y in zip(a, b, strict=True))


def compare(q, result, river):
    old = OLD[river]
    n, weights, path, steps = follow(q, result, river)
    i = next(i for i, row in enumerate(n["combos"]) if row["combo"] == HERO)
    h = n["combos"][i]
    info = result["river_quality"][str(n["id"])]
    combo, own_path, *best = info["rows"][i]
    require(combo == HERO and all(info[k] == n[k] for k in ("board", "source_id", "actor")),
            "river metadata mismatch")
    local = (info["oop_gain"] + info["ip_gain"])/(2*n["pot"])
    reach, ev, strategy = h["reach"], h["action_ev"], h["strategy"]
    measured = independent(result["nodes"], n, weights)
    prev = dict(reach=abs(reach-old["reach"]), ev=delta(ev, old["ev"]),
                strategy=delta(strategy, old["strategy"]))
    diff = dict(reach=abs(reach-measured["reach"]), own_path=abs(own_path-prod(steps)),
                ev=delta(ev, measured["ev"]), continuation=delta(best, measured["continuation"]),
                oop_gain=abs(info["oop_gain"]-measured["oop_gain"]),
                ip_gain=abs(info["ip_gain"]-measured["ip_gain"]), pot=abs(measured["pot_ev"]-40))
    # Compute separate reasons rather than attributing a conflict to reach alone.
    reasons = []
    if any(p >= .01 and max(ev)-v > .005*n["pot"] for p, v in zip(strategy, ev, strict=True)):
        reasons.append("frequency_ev_conflict")
    if own_path < 1e-4:
        reasons.append("rare_own_path")
    if local > .005:
        reasons.append("local_gain")
    if max(x-y for x, y in zip(best, ev, strict=True)) > .005*n["pot"]:
        reasons.append("continuation_change")
    same = (path == [0, 1, 18, 19, 20, 25, 26] and n["source_id"] == old["source_id"]
            and prev["reach"] < 1e-10 and max(prev["ev"], prev["strategy"]) < 1e-7)
    verified = (diff["reach"] < 1e-12 and diff["own_path"] < 1e-12 and max(diff.values()) < 1e-8)
    return dict(board=n["board"], combo=HERO, node=n["id"], source_id=n["source_id"], path=path,
                actions=[a["label"] for a in n["actions"]], pot=n["pot"], reach=reach,
                strategy=strategy, ev=ev, continuation=best, check_minus_bet=ev[0]-ev[1],
                own_steps=steps, own_path=own_path, oop_gain=info["oop_gain"], ip_gain=info["ip_gain"],
                local_mean_pct=local*100, compare_only_reasons=reasons, old=old, old_abs_diff=prev,
                independent=measured, independent_abs_diff=diff, reproduced=same, verified=verified)


def run(binary):
    with local_server(binary, "--workstation", timeout=120) as c:
        health = api(c, "/api/health")
        q, version = prepare(c)
        print("Solving fixed Qc7h replay once on CUDA, 100 iterations.", flush=True)
        path, result, seconds, _ = job(c, q)
        require(result["backend"] == "cuda" and result["iterations"] == 100
                and all(result[k] == v for k, v in TREE.items()), "unexpected solver execution")
        first = compare(q, result, "As")
        changed = api(c, path + "/view", dict(runout=["Td", "2s"]))["result"]
        second = compare(q, changed, "2s")
        restored = api(c, path + "/view", dict(runout=["Td", "As"]))["result"]
        same = (restored["river_quality"] == result["river_quality"] and restored["nodes"] == result["nodes"])
    passed = same and all(s["reproduced"] and s["verified"] and s["compare_only_reasons"]
                          for s in (first, second))
    return dict(version=health["version"], binary_sha256=sha256(binary.read_bytes()).hexdigest(),
                source="dist/replay-whole-0400.json", original_version="0.40.0", book=BOOK,
                book_version=version, oop=len(q["oop"]), ip=len(q["ip"]), exact_actions=EXACT,
                config={k: v for k, v in q.items() if k not in ("oop", "ip", "exact_actions")}, **TREE,
                solves=1, view_requests=2, solve_and_save_seconds=seconds, backend=result["backend"],
                gap=result["gap"], mean_gap_pct=result["mean_gap_pct"], spot=first, alternate=second,
                restored=same, passed=passed,
                scope="Single fixed hand on two rivers. Conditional EV and replay regression only. "
                      "No convergence guarantee, population accuracy claim or browser test.")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--binary", type=Path,
                        default=Path(os.getenv("POKERLAB_BIN", "target/release/pokerlab")))
    parser.add_argument("--report", type=Path, required=True)
    args = parser.parse_args()
    report = run(args.binary)
    args.report.write_text(json.dumps(report, indent=2, allow_nan=False) + "\n", encoding="utf-8")
    require(report["passed"], f"replay or independent check failed, see {args.report}")
    print("PASS fixed Qc7h replay, two river projections, restored complete view")
