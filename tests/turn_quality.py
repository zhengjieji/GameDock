#!/usr/bin/env python3
"""Independent turn continuation oracle for PokerLab. MIT.

Use --binary ./pokerlab --report turn.json to check ordinary and indexed
views, or --example spot.json for a real, importable decision with a reversed
action ranking.
"""
import argparse
from functools import lru_cache
from hashlib import sha256
from itertools import product
import json
from math import fsum
import os
from pathlib import Path

from river_quality import Oracle, SIDES, api, cards, job, local_server, rank, require

DECK = {r + s for r in "23456789TJQKA" for s in "cdhs"}
AC = ["Ac", "Ah", "Kc", "Kd"]
AA = "AsAd"
KK = "KsKh"


def ident(n):
    return n.get("source_id", n["id"])


def child(nodes, node, index):
    return nodes[node["actions"][index]["child"]]


def after_checks(nodes, node):
    return child(nodes, node, 0)["actions"][0]["runouts"]


def fixed(n, hand, p):
    require(len(n["actions"]) == 2, "expected two choices")
    return dict(node=ident(n), combo=hand, strategy=[p, 1-p])


def reversal(tree, turn, jams=44):
    """AA beats KK on every remaining card. Only the future wagers differ."""
    locks = [fixed(child(tree, turn, 0), KK, 1), fixed(child(tree, turn, 1), KK, .25)]
    rivers = sorted(after_checks(tree, turn), key=lambda x: x["card"])
    require(len(rivers) == 44, "expected 44 legal river cards")
    for i, draw in enumerate(rivers):
        river = tree[draw["child"]]
        locks.append(fixed(child(tree, river, 0), KK, int(i >= jams)))
        locks.append(fixed(child(tree, river, 1), KK, 1))
    return locks


def quads(board=AC):
    return dict(board=board, pot=100, stack=100, bets=[100], iterations=1,
                oop=[AA], ip=[KK], save_checkpoint=True)


def example(c, filename):
    cfg = quads()
    nodes = job(c, cfg)[1]["nodes"]
    request = dict(cfg, locks=reversal(nodes, nodes[0]))
    result = job(c, request)[1]
    filename.write_text(json.dumps(dict(request=request, result=result), allow_nan=False), encoding="utf-8")
    print("Wrote one solved turn example to", filename)


class TurnOracle(Oracle):
    """Enumerate same-street plans per hand. A plan can change after a public
    deal. It must be common to every compatible hidden opponent hand.

    Values below include unnormalised opponent mass (range weight times
    their earlier policy probabilities). Keep our own earlier moves out of
    the calculation so even a forced move with zero frequency can be tested.
    """
    def __init__(self, request, result):
        super().__init__(request, result)
        require(len(self.nodes) == len(self.context), "unlinked decisions")
        self.metrics.update(turns=0, blocked_pairs=0, all_in_deals=0, views=0,
                            sweeps=0, responses=0, projected_rows=0)
        for name in ("paths", "support", "solve", "edge", "node"):
            setattr(self, name, lru_cache(None)(getattr(self, name)))

    def support(self, i, side, hand):
        other = SIDES[1-SIDES.index(side)]
        return {h: self.weights[other][h]*p for h, p in self.paths(i, other).items()
                if p and set(cards(hand)).isdisjoint(cards(h))}

    def edge(self, i, a, side, hand):
        """Terminal chips or a fresh set of river plans after a chance edge."""
        n = self.nodes[i]
        actor = n["actor"]
        e = n["actions"][a]
        other = SIDES[1-SIDES.index(side)]
        old, bets, _ = self.context[i]
        board = tuple(n["board"])
        possible = DECK.difference(board, cards(hand))
        opponents = self.support(i, side, hand)
        if e["runouts"]:
            # Every legal pair has exactly 44 cards, even when this public
            # edge has 48. The child support removes private-card collisions
            # and already includes the opponent's probability of this move.
            draws = {d["card"]: d["child"] for d in e["runouts"]}
            require(len(draws) == len(e["runouts"]) and len(board) == 4, "invalid deal")
            for h in opponents:
                require(possible.difference(cards(h)) <= draws.keys(), "missing legal river")
            downstream = [self.solve(j, side, hand) for card, j in draws.items() if card in possible]
            return tuple(fsum(v[k] for v in downstream)/44 for k in (0, 1))

        paid = {**old, actor: old[actor] + e["to"] - bets[actor]}
        payoffs = []
        for h, weight in opponents.items():
            if actor == other:
                weight *= self.table[i][h]["strategy"][a]
            if e["label"] == "Fold":
                value = -old[side] if actor == side else self.start+old[other]
            else:
                require(e["label"].startswith(("Check", "Call ")), "missing continuation")
                require(paid[side] == paid[other], "unequal showdown contributions")
                endings = [board]
                if len(board) == 4:
                    endings = [board + (c,) for c in sorted(possible.difference(cards(h)))]
                    require(len(endings) == 44, "wrong number of cards in all-in rollout")
                    self.metrics["all_in_deals"] += 44
                sums = []
                for final in endings:
                    mine, theirs = rank(final, hand), rank(final, h)
                    self.metrics["splits"] += int(mine == theirs)
                    sums.append(self.start/2 if mine == theirs else
                                self.start + paid[other] if mine > theirs else -paid[side])
                value = fsum(sums)/len(sums)
            payoffs.append(weight*value)
        v = fsum(payoffs)
        return v, v

    def value(self, i, side, hand, plan, optimize_river):
        """Follow the chosen moves and all opponent branches on this street."""
        n = self.nodes[i]
        if i in plan:
            choices = [(plan[i], 1.)]
        elif side == n["actor"]:
            choices = enumerate(self.table[i][hand]["strategy"])
        else:
            # The opponent likelihood enters once, via terminal/deal support.
            choices = enumerate([1.]*len(n["actions"]))
        values = []
        for a, p in choices:
            j = n["actions"][a]["child"]
            if j is not None:
                v = self.value(j, side, hand, plan, optimize_river)
            else:
                v = self.edge(i, a, side, hand)[optimize_river]
            values.append(p*v)
        return fsum(values)

    def solve(self, i, side, hand):
        if not self.support(i, side, hand):
            return 0., 0., [], []
        n = self.nodes[i]
        actor = n["actor"] == side
        moves = range(len(n["actions"])) if actor else [None]
        free = [j for j in self.free_nodes(i, side, hand) if j != i]
        options = [range(len(self.nodes[j]["actions"])) for j in free]
        ordinary, best = [], []
        for a in moves:
            fixed = {i: a} if actor else {}
            ordinary.append(self.value(i, side, hand, fixed, False))
            scores = [self.value(i, side, hand, {**fixed, **dict(zip(free, plan))}, True)
                      for plan in product(*options)]
            self.metrics["plans"] += len(scores)
            best.append(max(scores))
        if not actor:
            return ordinary[0], best[0], ordinary, best
        row = self.table[i][hand]
        policy = row["strategy"]
        base = fsum(p*x for p, x in zip(policy, ordinary, strict=True))
        optimum = fsum(p*x for p, x in zip(policy, best, strict=True)) if row["locked"] else max(best)
        return base, optimum, ordinary, best

    def node(self, i):
        n = self.nodes[i]
        actor = n["actor"]
        m = self.metrics
        m["turns" if len(n["board"]) == 4 else "rivers"] += 1
        require(self.paths(i, actor).keys() == self.table[i].keys(), "wrong board blockers")
        pairs = list(product(self.paths(i, "oop"), self.paths(i, "ip")))
        m["blocked_pairs"] += sum(not set(cards(x)).isdisjoint(cards(y)) for x, y in pairs)
        mass = {s: {h: self.weights[s][h]*path*fsum(self.support(i, s, h).values())
                    for h, path in self.paths(i, s).items()} for s in SIDES}
        total = fsum(mass["oop"].values())
        self.near(fsum(mass["ip"].values()), total, f"joint mass {i}")
        m["unreachable_nodes"] += int(not total)
        m["compatible_pairs"] += sum(len(self.support(i, "oop", h)) for h, w in mass["oop"].items() if w)
        rows, gains, values = {}, {}, []
        for side in SIDES:
            gains[side] = []
            for h, weight in mass[side].items():
                row = self.table[i][h] if actor == side else None
                reach = weight/total if weight else 0.
                if row:
                    self.near(row["reach"], reach, f"reach {i}/{h}")
                    if not weight:
                        require(row["ev"] is None and all(x is None for x in row["action_ev"]),
                                f"policy value for unreachable {i}/{h}")
                        m["off_path"] += 1
                        rows[h] = None
                if not weight:
                    continue
                z = fsum(self.support(i, side, h).values())
                base, optimal, ordinary, best = self.solve(i, side, h)
                require((optimal-base)/z >= -1e-9, "negative improvement")
                values.append(reach*base/z)
                gains[side].append(reach*(optimal-base)/z)
                if row:
                    self.near(row["ev"], base/z, f"policy EV {i}/{h}")
                    for x, y in zip(row["action_ev"], ordinary, strict=True):
                        self.near(x, y/z, f"policy move {i}/{h}")
                    m["locked_rows"] += int(row["locked"])
                    rows[h] = [h, self.paths(i, side)[h], *(v/z for v in best)]
        if total:
            self.near(fsum(values), self.start, f"chip conservation {i}")
        return dict(source_id=ident(n), board=n["board"], actor=actor,
                    oop_gain=fsum(gains["oop"]) if total else None,
                    ip_gain=fsum(gains["ip"]) if total else None,
                    rows=[rows[r["combo"]] for r in n["combos"]])

    def compare(self, actual, expected, label):
        if isinstance(expected, list):
            require(isinstance(actual, list) and len(actual) == len(expected), f"width {label}")
            for k, (x, y) in enumerate(zip(actual, expected)):
                self.compare(x, y, f"{label}/{k}")
        elif isinstance(expected, dict):
            require(isinstance(actual, dict), f"missing {label}")
            for key, v in expected.items():
                require(key in actual, f"missing {label}/{key}")
                self.compare(actual[key], v, f"{label}/{key}")
        elif type(expected) is float:
            self.near(actual, expected, label)
        else:
            require(actual == expected, f"{label}: {actual} vs {expected}")

    def projection(self, n):
        """A compact view can renumber nodes. Check public links by source ID."""
        i = ident(n)
        full = self.nodes[i]
        wanted = {key: full[key] for key in ("actor", "pot", "board", "combos")}
        wanted["actions"] = [dict(label=a["label"], to=a["to"]) for a in full["actions"]]
        self.compare(n, wanted, f"projection {i}")
        self.metrics["projected_rows"] += len(n["combos"])
        return i

    def check_result(self, result, projected=False):
        for count, key in [(4, "turn_quality"), (5, "river_quality")]:
            selected = [n for n in result["nodes"] if len(n["board"]) == count]
            values = result.get(key, {})
            require(set(values) == {str(n["id"]) for n in selected}, f"wrong {key} keys")
            for n in selected:
                i = self.projection(n) if projected else n["id"]
                wanted = self.node(i)
                self.compare(values[str(n["id"])], wanted, f"{key}/{i}")
                if i == 0:
                    self.near(result["gap"], wanted["oop_gain"]+wanted["ip_gain"], "root gap")

    def sweep(self, c, path, runout, moves):
        obj = api(c, path + "/sweep", dict(runout=runout, path=moves))["result"]
        prefix = self.nodes[0]["board"] + runout
        ids = {i for i, (_, _, route) in self.context.items()
               if self.nodes[i]["board"][:-1] == prefix and [a for _, a in route] == moves}
        require(ids and len(ids) == len(obj["nodes"]) and ids == {n["source_id"] for n in obj["nodes"]},
                f"sweep {moves} incomplete")
        for n in obj["nodes"]:
            i = self.projection(n)
            self.compare(n.get("response"), self.node(i), f"sweep {i}")
            self.metrics["responses"] += 1
        self.metrics["sweeps"] += 1

    def check_slice(self, result, runout):
        require(result["export_runout"] == runout, "solve export runout drift")
        board = self.nodes[0]["board"] + runout
        wanted = {n["id"] for n in self.nodes if n["board"] == board[:len(n["board"])]}
        require(len(wanted) == len(result["nodes"]) and wanted == {ident(n) for n in result["nodes"]},
                f"view {runout} incomplete")
        self.check_result(result, True)

    def view(self, c, path, runout):
        self.check_slice(api(c, path + "/view", dict(runout=runout))["result"], runout)
        self.metrics["views"] += 1

def cases(c):
    tree = job(c, quads())[1]["nodes"]
    locks = reversal(tree, tree[0])
    yield "reversal", dict(quads(), locks=locks), 0
    yield "half", dict(quads(), locks=reversal(tree, tree[0], 22)), 0
    yield "never_check", dict(quads(), locks=locks+[fixed(tree[0], AA, 0)]), 0
    later = [fixed(child(tree, child(tree, tree[d["child"]], 0), 1), AA, .25)
             for d in after_checks(tree, tree[0])]
    yield "locked_later", dict(quads(), locks=locks+later), 0
    hands = ["AsAh", "QsQd"]
    yield "bluff_catcher", dict(quads(), board=["Kc", "7h", "6s", "3h"],
                                oop=["KdJd"], ip=hands,
                                locks=[fixed(child(tree, tree[0], 0), h, 0) for h in hands]), 0
    yield "raises", dict(board=["Kh", "8s", "8h", "4s"], pot=61, stack=110,
                         bets=[50], raises=[75], max_raises=1, iterations=2,
                         oop=[dict(combo="AsKc", weight=.3), "AcQd", "5d2c"],
                         ip=["KdJs", "AcKc", "AsKc", "QsQh"],
                         threads=2, algorithm="dcfr", save_checkpoint=True), 0

    # A conditional turn decision can be highly improvable even if the
    # chance that the player chose this earlier action is almost zero.
    cfg = dict(quads(AC[:3]), large_tree=True, backend="cpu")
    tree = job(c, cfg)[1]["nodes"]
    turn = next(tree[d["child"]] for d in after_checks(tree, tree[0]) if d["card"] == "Kd")
    locks = reversal(tree, turn) + [fixed(tree[0], AA, 1e-7)]
    yield "rare_flop_path", dict(cfg, locks=locks), turn["id"]


def arithmetic(name, oracle, i):
    """Small examples with closed-form answers independent of the plan search."""
    q = oracle.node(i)
    hand, path, *best = q["rows"][0]
    profile = oracle.table[i][hand]
    point = dict(board=q["board"], combo=hand, own_path=path, action_ev=profile["action_ev"],
                 continuation_ev=best, oop_gain=q["oop_gain"], ip_gain=q["ip_gain"])
    if name == "raises":
        require(oracle.metrics["blocked_pairs"] and oracle.metrics["splits"], "missing blockers or ties")
        oracle.near(profile["reach"], .6/7.6, "weighted compatible hands")
        return point
    if name == "bluff_catcher":
        # KJ has five outs against AA and wins all but two rivers against QQ.
        calls = [(5*200-39*100)/44, (42*200-2*100)/44]
        call = fsum(calls)/2
        oracle.near(best[0], max(0., call), "common call after check and jam")
        point["clairvoyant_check_ev"] = fsum(max(0., x) for x in calls)/2
        require(best[0] < point["clairvoyant_check_ev"]-30, "test cannot detect hidden information")
        return point
    # Against a jam, folding yields zero and calling wins 200. The
    # one-iteration policy mixes checking first and jamming equally.
    check = 125. if name == "locked_later" else 100.
    check_best = {"locked_later": 150., "half": 150.}.get(name, 200.)
    gain = 0. if name == "never_check" else max(175., check_best)-(check+175)/2
    oracle.near(path, 1e-7 if name == "rare_flop_path" else 1., "prior action probability")
    oracle.compare(point["action_ev"], [check, 175.], name)
    oracle.compare(best, [check_best, 175.], name)
    oracle.near(q["oop_gain"], gain, "improvement")
    oracle.near(q["ip_gain"], 0., "locked opponent")
    return point

def projections(c, name, cfg, oracle, path):
    flop = name == "rare_flop_path"
    if flop:
        oracle.view(c, path, [])
    turn = ["Kd"] if flop else []
    for river in ([], ["2c"], ["Ts"], ["Js"]):
        oracle.view(c, path, turn+river)

    # Exhaust every legal decision route for one runout prefix per street.
    # Includes zero-mass nodes and river decisions after bets and raises.
    for runout in ([[], turn] if flop else [[]]):
        prefix = cfg["board"] + runout
        paths = {tuple(a for _, a in route) for i, (_, _, route) in oracle.context.items()
                 if oracle.nodes[i]["board"][:-1] == prefix}
        require(paths, "no sweep paths")
        for moves in sorted(paths):
            oracle.sweep(c, path, runout, list(moves))

    if name in ("half", "raises"):
        path, short, *_ = job(c, dict(cfg, root_only=True))
        require(short["root_only"] and len(short["nodes"]) == 1, "failed to prune")
        oracle.check_result(short, True)
        oracle.view(c, path, [])
        oracle.view(c, path, ["2c"])
    if name in ("half", "rare_flop_path"):
        for card in ("2c", "Ts"):
            runout = turn + [card]
            _, sliced, *_ = job(c, dict(cfg, export_runout=runout))
            oracle.check_slice(sliced, runout)


def run(c):
    results = []
    for name, cfg, i in cases(c):
        path, full, *_ = job(c, cfg)
        oracle = TurnOracle(cfg, full)
        oracle.check_result(full)
        point = arithmetic(name, oracle, i)
        projections(c, name, cfg, oracle, path)
        results.append(dict(case=name, example=point, **oracle.metrics))
    totals = {k: sum(x[k] for x in results) for k in oracle.metrics}
    totals["max_abs"] = max(x["max_abs"] for x in results)
    return dict(cases=results, totals=totals)

def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--binary", type=Path, default=Path(os.getenv("POKERLAB_BIN", "target/release/pokerlab")))
    parser.add_argument("--example", type=Path)
    parser.add_argument("--report", type=Path)
    args = parser.parse_args()
    paths = [p.resolve() for p in (args.binary, args.example, args.report) if p]
    require(len(paths) == len(set(paths)), "outputs must be distinct from each other and the binary")
    with local_server(args.binary, "--workstation", "--no-preflop-library", timeout=60) as c:
        if args.example:
            example(c, args.example)
            if not args.report:
                return
        report = run(c)
    report.update(binary_sha256=sha256(args.binary.read_bytes()).hexdigest())
    if args.report:
        args.report.write_text(json.dumps(report, indent=2, allow_nan=False) + "\n", encoding="utf-8")
    print("PASS turn quality", report["totals"])


if __name__ == "__main__":
    main()
