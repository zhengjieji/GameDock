#!/usr/bin/env python3
"""Check local river counterfactual values against exhaustive pure plans over HTTP.

Only the exported policies and public betting tree are inputs to the oracle.
A plan cannot see the opponent's hidden cards. For each fixed hand, integrate
all compatible opponents BEFORE comparing continuation plans.
"""
import argparse
from functools import lru_cache
from itertools import combinations, product
import json
from math import fsum, isfinite, prod
import os
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
from build_practice_library import api, five, job, local_server, require  # noqa: E402

SIDES = ("oop", "ip")


def cards(hand):
    return hand[:2], hand[2:]


@lru_cache(maxsize=8192)
def rank(board, hand):
    return max(map(five, combinations(board + cards(hand), 5)))


def weighted(entries):
    return {e if isinstance(e, str) else e["combo"]: 1 if isinstance(e, str) else e["weight"]
            for e in entries}


class Oracle:
    def __init__(self, request, result):
        self.start = request["pot"]
        self.nodes = result["nodes"]
        self.locks = {(x["node"], x["combo"]): x["strategy"] for x in request.get("locks", [])}
        require(self.nodes[0]["board"] == request["board"], "root suits not restored")
        self.table = [{h["combo"]: h for h in n["combos"]} for n in self.nodes]
        self.weights = {s: weighted(request[s]) for s in SIDES}
        self.metrics = dict(checked=0, max_abs=0., rivers=0, plans=0, compatible_pairs=0,
                            off_path=0, unreachable_nodes=0, locked_rows=0, splits=0)
        self.context = {}
        self.walk(0, {s: 0 for s in SIDES}, {s: 0 for s in SIDES}, [])

    def near(self, got, want, where):
        m = self.metrics
        require(type(got) in (float, int) and isfinite(got) and abs(got-want) < 1e-8,
                f"{where}: {got} vs {want}")
        m["checked"] += 1
        m["max_abs"] = max(m["max_abs"], abs(got-want))

    def walk(self, i, paid, bets, route):
        """Track total investments independently, resetting street totals on a deal."""
        node = self.nodes[i]
        require(i == node["id"] and i not in self.context, "non-tree decision link")
        require(node["pot"] == self.start + sum(paid.values()), "public pot differs from paid chips")
        require(len(self.table[i]) == len(node["combos"]), "duplicate hand")
        for h, row in self.table[i].items():
            lock = self.locks.get((node.get("source_id", i), h))
            require(row["locked"] is (lock is not None), f"lock drift {i}/{h}")
            p = row["strategy"]
            require(len(p) == len(node["actions"]) and all(x >= 0 for x in p), "invalid policy")
            require(len(row["action_ev"]) == len(p), f"wrong number of values {i}/{h}")
            self.near(fsum(p), 1., f"strategy sum {i}/{h}")
            if lock:
                for x, y in zip(p, lock, strict=True):
                    self.near(x, y, f"lock {i}/{h}")
        self.context[i] = paid, bets, route
        side = node["actor"]
        for a, edge in enumerate(node["actions"]):
            children = [(r["child"], node["board"] + [r["card"]]) for r in edge["runouts"]]
            if edge["child"] is not None:
                require(not edge["runouts"], f"mixed decision and chance link {i}/{a}")
                children.append((edge["child"], node["board"]))
            for child, board in children:
                require(self.nodes[child]["board"] == board, f"wrong child board {i}/{a}")
                contrib = {**paid, side: paid[side] + edge["to"] - bets[side]}
                next_bets = {s: 0 for s in SIDES} if edge["runouts"] else {**bets, side: edge["to"]}
                self.walk(child, contrib, next_bets, route + [(i, a)])

    def paths(self, i, side):
        """Separate the hand's own action probability from its prior and the opponents."""
        node = self.nodes[i]
        return {h: prod(self.table[j][h]["strategy"][a] for j, a in self.context[i][2]
                        if self.nodes[j]["actor"] == side)
                for h in self.weights[side] if set(cards(h)).isdisjoint(node["board"])}

    def free_nodes(self, i, side, hand):
        if self.nodes[i]["actor"] == side and not self.table[i][hand]["locked"]:
            yield i
        for action in self.nodes[i]["actions"]:
            if action["child"] is not None:
                yield from self.free_nodes(action["child"], side, hand)

    def payoff(self, i, side, deal, plan):
        """Return EV from the original solving street for one fixed legal two-hand deal."""
        node = self.nodes[i]
        actor = node["actor"]
        villain = SIDES[1-SIDES.index(side)]
        old, bets, _ = self.context[i]
        if i in plan:
            branches = [(plan[i], 1.)]
        else:
            branches = enumerate(self.table[i][deal[actor]]["strategy"])
        amounts = []
        for a, p in branches:
            edge = node["actions"][a]
            if not p:
                continue
            if edge["child"] is not None:
                ev = self.payoff(edge["child"], side, deal, plan)
            elif edge["label"] == "Fold":
                ev = -old[side] if actor == side else self.start + old[villain]
            else:
                require(edge["label"].startswith(("Check", "Call ")), "missing river continuation")
                paid = {**old, actor: old[actor] + edge["to"] - bets[actor]}
                require(paid[side] == paid[villain], "unmatched showdown")
                board = tuple(node["board"])
                mine, theirs = rank(board, deal[side]), rank(board, deal[villain])
                ev = self.start/2 if mine == theirs else self.start+paid[villain] if mine > theirs else -paid[side]
            amounts.append(p*ev)
        return fsum(amounts)

    def best(self, i, side, hand, opponents):
        """Enumerate independent choices at every future public information set."""
        z = fsum(opponents.values())
        villain = SIDES[1-SIDES.index(side)]

        def value(plan):
            return fsum(w*self.payoff(i, side, {side: hand, villain: other}, plan)
                        for other, w in opponents.items()) / z

        actor = self.nodes[i]["actor"] == side
        # For an actor, force each current move, including one with zero
        # original probability. Locks will be enforced on ALL later decisions.
        moves = range(len(self.nodes[i]["actions"])) if actor else [None]
        free = [j for j in self.free_nodes(i, side, hand) if j != i]
        options = [range(len(self.nodes[j]["actions"])) for j in free]
        base = value({})
        optimal = []
        for move in moves:
            fixed = {i: move} if actor else {}
            if actor:
                self.near(self.table[i][hand]["action_ev"][move], value(fixed), f"policy {i}/{hand}/{move}")
            scores = []
            for plan in product(*options):
                scores.append(value({**fixed, **dict(zip(free, plan))}))
            self.metrics["plans"] += len(scores)
            optimal.append(max(scores))
        best = max(optimal)
        if actor:
            row = self.table[i][hand]
            self.near(row["ev"], base, f"ev {i}/{hand}")
            if row["locked"]:
                self.metrics["locked_rows"] += 1
                best = fsum(p*x for p, x in zip(row["strategy"], optimal))
        return base, best-base, optimal

    def node(self, i):
        n = self.nodes[i]
        board = tuple(n["board"])
        paths = {s: self.paths(i, s) for s in SIDES}
        require(set(paths[n["actor"]]) == set(self.table[i]), "incorrect board blockers")
        pairs = {}
        for oop, ip in product(*paths.values()):
            if set(cards(oop)).intersection(cards(ip)):
                continue
            m = prod(self.weights[s][h]*paths[s][h] for s, h in zip(SIDES, (oop, ip)))
            if m > 0:
                pairs[oop, ip] = m
                self.metrics["splits"] += int(rank(board, oop) == rank(board, ip))
        self.metrics["compatible_pairs"] += len(pairs)
        self.metrics["rivers"] += 1
        z = fsum(pairs.values())
        self.metrics["unreachable_nodes"] += int(not z)
        rows, gains, evs = {}, {}, {}
        for k, side in enumerate(SIDES):
            evs[side] = []
            gains[side] = []
            for h, path in paths[side].items():
                support = {pair[1-k]: w for pair, w in pairs.items() if pair[k] == h}
                reach = fsum(support.values())/z if z else 0.
                if side == n["actor"]:
                    self.near(self.table[i][h]["reach"], reach, f"reach {i}/{h}")
                    if not support:
                        require(self.table[i][h]["ev"] is None, "unreachable hand has policy EV")
                        require(all(v is None for v in self.table[i][h]["action_ev"]),
                                "unreachable hand has action EV")
                        self.metrics["off_path"] += 1
                        rows[h] = None
                if support:
                    ev, gain, actions = self.best(i, side, h, support)
                    require(gain >= -1e-9, f"negative improvement {i}/{side}/{h}")
                    evs[side].append(reach*ev)
                    gains[side].append(reach*gain)
                    if side == n["actor"]:
                        rows[h] = [h, path, *actions]
        if z:
            self.near(fsum(evs["oop"]+evs["ip"]), self.start, f"chip conservation {i}")
        return dict(source_id=n.get("source_id", i), board=list(board), actor=n["actor"],
                    oop_gain=fsum(gains["oop"]) if z else None, ip_gain=fsum(gains["ip"]) if z else None,
                    rows=[rows[r["combo"]] for r in n["combos"]])

    def check(self, result):
        require(len(self.context) == len(self.nodes), "unlinked nodes")
        rivers = [n["id"] for n in self.nodes if len(n["board"]) == 5]
        if not rivers:
            require("river_quality" not in result, "river metrics exposed outside river")
            return self.metrics
        quality = result.get("river_quality", {})
        require(set(quality) == set(map(str, rivers)), "wrong river decision keys")
        for i in rivers:
            want = self.node(i)
            got = quality[str(i)]
            for key in ("actor", "source_id", "board"):
                require(got[key] == want[key], f"metadata {i}/{key}")
            for side in SIDES:
                key = side + "_gain"
                if want[key] is None:
                    require(got[key] is None, f"unreachable node {i}")
                else:
                    self.near(got[key], want[key], f"{i}/{key}")
            for a, b in zip(got["rows"], want["rows"], strict=True):
                if b is None:
                    require(a is None, f"unreachable row {i}")
                    continue
                require(a[0] == b[0], f"wrong hand ordering {i}")
                for x, y in zip(a[1:], b[1:], strict=True):
                    self.near(x, y, f"continuation {i}/{a[0]}")
            if i == 0:
                self.near(got["oop_gain"]+got["ip_gain"], result["gap"], "river root vs whole gap")
        return self.metrics


def examples():
    # A single iteration makes OOP's unconstrained average strategy uniform.
    # If IP bets after a check, changing our later call matters to today's bet.
    base = dict(board=["Ac", "Ah", "Kc", "Kd", "2d"], pot=100, stack=100,
                bets=[100], iterations=1, ip=["KsKh"], oop=["AsAd"])
    bet = dict(node=1, combo="KsKh", strategy=[0., 1.])
    yield "reversal", dict(base, locks=[bet, dict(node=3, combo="KsKh", strategy=[.25, .75])])
    yield "locked_later", dict(base, locks=[bet, dict(node=2, combo="AsAd", strategy=[.25, .75]),
                                           dict(node=3, combo="KsKh", strategy=[.25, .75])])
    # Against this pot-size bet, the same bluff catcher must choose one
    # response to two equally weighted hands. Seeing the opponent doubles EV.
    yield "bluff_catcher", dict(base, board=["Kc", "7h", "6s", "3h", "2d"],
                                oop=["KdJd"], ip=["AsAh", "QsQd"],
                                locks=[dict(node=1, combo=h, strategy=[0., 1.])
                                       for h in ("AsAh", "QsQd")])
    yield "hidden", dict(base, oop=[dict(combo="AsAd", weight=.001), dict(combo="3c4c", weight=1)],
                         locks=[dict(node=0, combo="3c4c", strategy=[0., 1.]), bet,
                                dict(node=3, combo="KsKh", strategy=[1., 0.])])
    yield "locked", dict(base, oop=["AsAd", "3c4c"], iterations=10, algorithm="dcfr",
                         locks=[dict(node=0, combo="AsAd", strategy=[.75, .25]),
                                dict(node=0, combo="3c4c", strategy=[.6, .4]),
                                dict(node=1, combo="KsKh", strategy=[1., 0.]),
                                dict(node=3, combo="KsKh", strategy=[0., 1.])])
    yield "unreachable", dict(base, locks=[dict(node=0, combo="AsAd", strategy=[1., 0.]),
                                           dict(node=1, combo="KsKh", strategy=[1., 0.])])
    yield "never_check", dict(base, locks=[dict(node=0, combo="AsAd", strategy=[0., 1.]), bet,
                                          dict(node=3, combo="KsKh", strategy=[1., 0.])])
    yield "rare_line", dict(base, locks=[dict(node=0, combo="AsAd", strategy=[1e-5, .99999]), bet,
                                        dict(node=3, combo="KsKh", strategy=[1., 0.])])
    yield "multi_size", dict(base, bets=[33, 88], oop=["AsAd", "3c4c"], iterations=2)
    # Odd starting pot: a tie pays half the pot rather than rounding like a cash table.
    yield "chop", dict(base, board=["As", "Ks", "Qs", "Js", "Ts"], pot=97,
                       oop=["5d2c", "6c7d"], ip=["5d8s", "5dTc", "3c3h"], iterations=4,
                       locks=[dict(node=1, combo="5d8s", strategy=[0., 1.]),
                              dict(node=1, combo="5dTc", strategy=[0., 1.]),
                              dict(node=1, combo="3c3h", strategy=[1., 0.])])
    # The same hole cards on opposite sides, partial blockers and equal-ranked kickers.
    yield "raises", dict(board=["Kh", "8s", "8h", "4s", "2d"], pot=63, stack=297,
                         oop=[dict(combo="AsKc", weight=.07), "KdJd", "7c7d"],
                         ip=["AsKc", "AcKs", dict(combo="8d7c", weight=.5), "QhJc"],
                         bets=[45], raises=[55], max_raises=2, iterations=3, algorithm="dcfr")
    yield "turn", dict(board=["Kh", "8s", "8h", "4s"], pot=61, stack=110,
                       oop=[dict(combo="AsKc", weight=.3), "AcQd", "5d2c"],
                       ip=["KdJs", "AcKc", "QsQh"], bets=[50], raises=[75], max_raises=1,
                       iterations=2, threads=2)
    yield "flop", dict(board=["Kd", "8h", "7d"], pot=10, stack=195, bets=[50],
                       oop=["Qc7h", "TsTh", "AdQs"], ip=["KhQs", "8s8d", "AcJs"],
                       iterations=3, threads=2, algorithm="dcfr", export_runout=["Td", "As"])


# Direct arithmetic examples, independent even of the pure-plan evaluator.
# Values are for the first root hand: fixed action EVs, optimal continuation
# EVs and OOP range improvement, in chips from the start of the solve.
CLOSED_FORM = {
    "reversal": ([100, 175], [200, 175], 62.5),
    "locked_later": ([150, 175], [150, 175], 12.5),
    "bluff_catcher": ([25, 75], [50, 75], 25),
    "hidden": ([100, 100], [200, 100], 100/1001),
    "locked": ([100, 200], [100, 200], 0),
    "never_check": ([100, 100], [200, 100], 0),
    "rare_line": ([100, 100], [200, 100], .001),
}


def hand_example(result, i):
    row = result["nodes"][i]["combos"][0]
    q = result["river_quality"][str(i)]
    combo, own_path, *values = q["rows"][0]
    return dict(combo=combo, reach=row["reach"], own_path=own_path,
                strategy=row["strategy"], ev=row["ev"], action_ev=row["action_ev"],
                continuation_ev=values, oop_gain=q["oop_gain"], ip_gain=q["ip_gain"])


def check_arithmetic(name, oracle, result):
    if name not in CLOSED_FORM:
        return {}
    point = hand_example(result, 0)
    fixed, best, gain = CLOSED_FORM[name]
    for actual, want in zip(point["action_ev"] + point["continuation_ev"], fixed + best, strict=True):
        oracle.near(actual, want, name)
    oracle.near(point["oop_gain"], gain, name)
    extra = dict(root=point, mean_gap_pct=result["mean_gap_pct"])
    if name == "hidden":
        oracle.near(point["reach"], 1/1001, "hand prior after blockers")
        oracle.near(result["mean_gap_pct"], 50/1001, "hidden error percent")
    if name == "rare_line":
        leaf = hand_example(result, 2)
        oracle.near(leaf["reach"], 1., "conditional reach")
        oracle.near(leaf["own_path"], 1e-5, "rare action path")
        oracle.near(leaf["oop_gain"], 100., "conditional gain")
        extra["after_check_bet"] = leaf
    return extra


def projections(c, name, path, request, result):
    if name == "raises":
        short, root, *_ = job(c, dict(request, root_only=True, save_checkpoint=True))
        require(root["exported_nodes"] == 1, "root_only did not prune decisions")
        require(root["river_quality"] == {"0": result["river_quality"]["0"]}, "pruning changed BR")
        restored = api(c, short + "/view", dict(runout=[]))["result"]
        require(restored["river_quality"] == result["river_quality"], "restoring pruned tree changed BR")
        yield dict(case="raises_root", rivers=1)
        yield dict(case="raises_restored", rivers=len(restored["river_quality"]))
        return
    if name not in ("turn", "flop"):
        return
    if name == "turn":
        available = {r+s for r in "23456789TJQKA" for s in "cdhs"} - set(request["board"])
        deals = [a["runouts"] for n in result["nodes"] for a in n["actions"] if a["runouts"]]
        require(len(deals) == 3, "missing checked or called turn line")
        for deal in deals:
            require(len(deal) == len(available) and {r["card"] for r in deal} == available,
                    "missing, duplicated or blocked public river")
    runouts = [[], ["As"], ["2d"]] if name == "turn" else [[], ["Td"], ["Td", "As"], ["Td", "2s"]]
    full = {n.get("source_id", n["id"]): n for n in result["nodes"]}
    early = {i: n["combos"] for i, n in full.items() if len(n["board"]) < 5}
    for line in runouts:
        view = api(c, path + "/view", dict(runout=line))["result"]
        require(view["export_runout"] == line, "wrong runout")
        require(all(n["board"] == (request["board"] + line)[:len(n["board"])]
                    for n in view["nodes"]), "wrong suits or future deal leaked")
        for n in view["nodes"]:
            if len(n["board"]) < 5:
                require(n["combos"] == early[n["source_id"]], "earlier policy changed after a deal")
        values = Oracle(request, view).check(view)
        final = len(request["board"] + line) == 5
        require(bool(values["rivers"]) == final, "missing or extra river")
        if name == "turn" and final:
            for q in view["river_quality"].values():
                require(result["river_quality"][str(q["source_id"])] == q,
                        "view differs from full tree at source id")
        if line == request.get("export_runout"):
            require(view["river_quality"] == result["river_quality"], "flop projection drift")
        yield dict(case=name, runout=line, **values)


def run(c):
    cases, views = [], []
    for name, request in examples():
        path, result, *_ = job(c, dict(request, save_checkpoint=True))
        oracle = Oracle(request, result)
        values = oracle.check(result)
        details = check_arithmetic(name, oracle, result)
        cases.append(dict(case=name, **values, **details))
        views.extend(projections(c, name, path, request, result))
    checks = [x for x in cases + views if "checked" in x]
    return dict(cases=cases, projections=views, max_abs=max(x["max_abs"] for x in checks),
                **{k: sum(x[k] for x in checks) for k in ("checked", "plans", "rivers")})


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--binary", type=Path, default=Path(os.getenv("POKERLAB_BIN", "target/release/pokerlab")))
    parser.add_argument("--report", type=Path)
    args = parser.parse_args()
    with local_server(args.binary, timeout=60) as conn:
        report = run(conn)
    if args.report:
        args.report.write_text(json.dumps(report, indent=2, allow_nan=False) + "\n", encoding="utf-8")
    print("PASS independent river quality:", len(report["cases"]), "cases,", len(report["projections"]),
          "projections,", report["rivers"], "river decisions,", report["plans"], "pure plans,",
          report["checked"], "values, max error", report["max_abs"])
