#!/usr/bin/env python3
"""Flop decision acceptance via HTTP. MIT.

Only public bets and the original strategy at each reachable information set
are used to compute the small-tree answers. We compare the server's response
afterwards. A separate full-range fixture checks persisted RRSI v2 records
against direct exports, without claiming exhaustive search on that range.
"""
import argparse
from functools import lru_cache
from hashlib import sha256
from itertools import permutations
import json
from math import fsum
import os
from pathlib import Path
from tempfile import TemporaryDirectory

from turn_quality import (AA, AC, DECK, KK, SIDES, TurnOracle, after_checks, api,
                          cards, child, fixed, ident, job, local_server, quads,
                          rank, require)


@lru_cache(None)
def runouts(board, hero, other):
    """Enumerate ordered public draws for a particular legal private deal."""
    available = sorted(DECK.difference(board, cards(hero), cards(other)))
    require(len(available) == 45, "bad deal")
    draws = {c: [] for c in available}
    for turn, river in permutations(available, 2):
        final = board + (turn, river)
        x, y = rank(final, hero), rank(final, other)
        draws[turn].append((x > y) - (x < y))
    return draws


class FlopOracle(TurnOracle):
    """Choose one plan on the flop, then a different plan per public turn.
    TurnOracle recursively handles the river. Neither player may choose by
    the other player's private hand or by a future public outcome.
    """
    def __init__(self, cfg, full):
        super().__init__(cfg, full)
        self.metrics.update(flops=0, gap_max_abs=0., archives=0)

    def edge(self, i, a, side, hand):
        node = self.nodes[i]
        edge = node["actions"][a]
        board = tuple(node["board"])
        if len(board) > 3 or edge["label"] == "Fold":
            return super().edge(i, a, side, hand)
        support = self.support(i, side, hand)
        other = SIDES[1-SIDES.index(side)]
        if edge["runouts"]:
            draws = {d["card"]: d["child"] for d in edge["runouts"]}
            require(len(draws) == len(edge["runouts"]), "duplicate turn")
            # There can be more than 45 public children. For each private
            # pair, exactly 45 are legal. Incompatible hands contribute zero.
            for h in support:
                require(DECK.difference(board, cards(hand), cards(h)) <= draws.keys(), "missing turn")
            plans = [self.solve(j, side, hand) for t, j in draws.items() if t not in cards(hand)]
            return tuple(fsum(p[k] for p in plans)/45 for k in (0, 1))
        require(edge["label"].startswith("Call "), "flop ended without all-in")
        actor = node["actor"]
        old, bets, _ = self.context[i]
        paid = {**old, actor: old[actor] + edge["to"] - bets[actor]}
        require(paid[side] == paid[other], "unmatched all-in")
        values = []
        for h, w in support.items():
            if actor == other:
                w *= self.table[i][h]["strategy"][a]
            outcomes = runouts(board, hand, h)
            chips = (self.start/2 + k*(self.start/2+paid[side])
                     for rivers in outcomes.values() for k in rivers)
            values.append(w*fsum(chips)/(45*44))
            self.metrics["all_in_deals"] += 45*44
        v = fsum(values)
        return v, v

    def node(self, i):
        expected = super().node(i)
        if len(self.nodes[i]["board"]) == 3:
            # The inherited counter distinguishes only turns vs. final street.
            self.metrics["rivers"] -= 1
            self.metrics["flops"] += 1
        return expected

    def check_result(self, result, projected=False):
        super().check_result(result, projected)
        selected = [n for n in result["nodes"] if len(n["board"]) == 3]
        values = result["flop_quality"]
        require(selected and set(values) == {str(n["id"]) for n in selected}, "wrong flop keys")
        for n in selected:
            i = self.projection(n) if projected else n["id"]
            self.compare(values[str(n["id"])], self.node(i), f"flop {i}")
        root = self.node(0)
        gap = root["oop_gain"] + root["ip_gain"]
        self.near(result["gap"], gap, "gap from independent plans")
        self.near(result["mean_gap_pct"], gap*50/self.start, "mean exploitability")
        err = gap_error(result)
        self.metrics["gap_max_abs"] = max(self.metrics["gap_max_abs"], err)


def gap_error(result):
    root = result["flop_quality"]["0"]
    err = abs(root["oop_gain"] + root["ip_gain"] - result["gap"])
    require(err < 1e-8, f"flop root gains differ from gap by {err}")
    return err


def draw(nodes, n, key):
    return nodes[next(d["child"] for d in after_checks(nodes, n) if d["card"] == key)]


def cases(c):
    cfg = dict(quads(AC[:3]), large_tree=True, backend="cpu", threads=2,
               locks=[dict(node=1, combo=KK, strategy=[1., 0.])])
    path, full, *_ = job(c, cfg)
    yield "reversal", cfg, path, full
    tree = full["nodes"]
    # The same two public cards in opposite orders have different locks.
    # Check then fold to a shove on the river only for Ts followed by 2c.
    turn = draw(tree, tree[0], "2c")
    river = draw(tree, draw(tree, tree[0], "Ts"), "2c")
    locks = cfg["locks"] + [
        fixed(child(tree, child(tree, turn, 0), 1), AA, 1),
        fixed(river, AA, 1),
        fixed(child(tree, child(tree, river, 0), 1), AA, 1)]
    for name, p in [("zero", 0.), ("rare", 1e-7)]:
        test = dict(cfg, locks=locks+[fixed(tree[0], AA, p)])
        path, result, *_ = job(c, test)
        yield name, test, path, result

    mix = dict(board=["Kc", "7h", "6s"], pot=100, stack=100, bets=[100],
               oop=[dict(combo="KdQd", weight=.4), dict(combo="KdJd", weight=.9)],
               ip=[dict(combo="AsAh", weight=1.), dict(combo="QsQd", weight=.3)],
               iterations=1, backend="cpu", threads=3, save_checkpoint=True, large_tree=True)
    for name, test in [("hidden", mix), ("trained", dict(mix, backend="auto", iterations=4, algorithm="dcfr"))]:
        path, result, *_ = job(c, test)
        yield name, test, path, result


def reversal(name, o):
    rec = o.node(0)
    ordinary = o.table[0][AA]["action_ev"]
    best = rec["rows"][0][2:]
    # Always winning with quads. IP checks back the flop. Everywhere
    # else both sides initially split the two choices equally. The river
    # profile yields 125, optimal response 150. The turn profile yields
    # 131.25, optimal response after checking 175. A flop jam wins 150.
    check, optimal = 131.25, 175.
    if name == "reversal":
        o.near(rec["oop_gain"], 34.375, "OOP quads improvement")
        o.near(rec["ip_gain"], 40.625, "IP quads improvement")
    else:
        # 2c turn: lose 25 from the ordinary and optimal turn values.
        # Ts then 2c: river policy drops 75 and best drops 100. Reaching
        # the river costs two prior checks, or only the opponent's check
        # if we optimize each future move.
        check -= (25+75/(4*44))/45
        optimal -= (25+100/(2*44))/45
        p = 0. if name == "zero" else 1e-7
        o.near(rec["oop_gain"], p*(optimal-check), "locked first move")
        n = draw(o.nodes, o.nodes[0], "Ts")
        row = o.node(n["id"])["rows"][0]
        if not p:
            require(row is None, "unreachable turn has a response")
        else:
            o.near(row[1], p, "rare own path")
    o.compare(ordinary, [check, 150.], "profile flop EV")
    o.compare(best, [optimal, 150.], "optimal flop EV")
    return dict(profile=ordinary, continuation=best)


def information(o):
    """Independent witness against knowing private cards and future outcomes.
    This fixture has a uniform policy on every decision in the public tree.
    """
    def mean(xs):
        return fsum(xs)/len(xs)

    def calls(hand, villain):
        return [[50+150*v for v in outcomes]
                for outcomes in runouts(board, hand, villain).values()]

    board = tuple(o.nodes[0]["board"])
    root = o.node(0)
    facing = child(o.nodes, child(o.nodes, o.nodes[0], 0), 1)
    # KJ faces two possible hands. Calling or folding must be decided
    # before learning which one. Private-card knowledge overstates EV.
    aa, qq = [mean([mean(v) for v in calls("KdJd", h)]) for h in ("AsAh", "QsQd")]
    legal = max(0., (aa+.3*qq)/1.3)
    leaked = (max(0., aa)+.3*max(0., qq))/1.3
    o.near(max(o.table[facing["id"]]["KdJd"]["action_ev"]), legal, "hidden villain")
    require(leaked > legal+30, "opponent card leak would escape detection")

    # KQ blocks the QQ combination, so only AA remains. Compute both
    # choices from scratch for each turn, without knowing the river.
    o.near(o.table[0]["KdQd"]["reach"], .4/(.4+.9*1.3), "weighted blocker")
    jam, check, premature = [], [], []
    by_turn = calls("KdQd", "AsAh")
    for prices in by_turn:
        river_best = []
        for call in prices:
            free = (call+100)/3  # check-down returns 100, 50 or 0
            all_in = (100+call)/2
            pass_first = (free+max(0., call))/2
            river = max(all_in, pass_first)
            river_best.append(river)
            premature.append(max(all_in, (river+max(0., call))/2))
        jam.append((100+mean(prices))/2)
        check.append((mean(river_best)+max(0., mean(prices)))/2)
    before_turn = max(mean(jam), mean(check))
    after_turn = mean([max(a, b) for a, b in zip(jam, check)])
    known_river = mean(premature)
    require(before_turn+1 < after_turn < known_river-1, "runout leak would escape detection")
    call_flop = max(0., mean([mean(v) for v in by_turn]))
    action = next(row[2] for row in root["rows"] if row[0] == "KdQd")
    o.near(action, (call_flop+after_turn)/2, "adapt once turn has been dealt")
    return dict(legal_vs_flop_bet=legal, seeing_private_cards=leaked,
                fixed_before_turn=before_turn, after_turn=after_turn,
                seeing_river_early=known_river, flop_check=action)


def checkpoint(c, path, oracle):
    c.request("GET", path+"/checkpoint")
    response = c.getresponse()
    data = response.read()
    require(response.status == 200 and data.startswith(b"RRCP"), "missing RRCP")
    c.request("POST", "/api/jobs/checkpoint-view", data,
              {"Content-Type": "application/octet-stream"})
    response = c.getresponse()
    preview = json.loads(response.read())
    require(response.status == 200, "RRCP import failed")
    oracle.check_slice(preview["result"], [])
    oracle.metrics["archives"] += 1


def projections(c, name, cfg, path, o):
    require(api(c, path+"?summary=true")["indexed_view"], "checkpoint is not indexed")
    for run in ([], ["2c"], ["2c", "Ts"], ["Ts", "2c"]):
        o.view(c, path, run)
    o.sweep(c, path, [], [0, 0])
    o.sweep(c, path, ["Ts"], [0, 0, 0, 0])
    checkpoint(c, path, o)
    if name in ("reversal", "trained", "zero"):
        short_path, short, *_ = job(c, dict(cfg, root_only=True))
        require(short["root_only"] and len(short["nodes"]) == 1, "root pruning failed")
        o.check_result(short, True)
        o.view(c, short_path, ["2c", "Ts"])
    if name in ("reversal", "rare", "trained"):
        for run in ([], ["2c", "Ts"], ["Ts", "2c"]):
            _, report, *_ = job(c, dict(cfg, export_runout=run))
            o.check_slice(report, run)


def small(c):
    records = []
    for name, cfg, path, full in cases(c):
        o = FlopOracle(cfg, full)
        o.check_result(full)
        extra = information(o) if name == "hidden" else {} if name == "trained" else reversal(name, o)
        projections(c, name, cfg, path, o)
        q = o.node(0)
        records.append(dict(case=name, backend=full["backend"], root_gap=full["gap"],
                            oop_gain=q["oop_gain"], ip_gain=q["ip_gain"], **extra, **o.metrics))
    return records


def flop_records(result):
    """Compare projections by stable identity, never by dense export IDs."""
    nodes = [n for n in result["nodes"] if len(n["board"]) == 3]
    quality = result["flop_quality"]
    require(nodes and set(quality) == {str(n["id"]) for n in nodes}, "missing flop decision")
    records = {}
    for n in nodes:
        q = quality[str(n["id"])]
        i = ident(n)
        require(i == q["source_id"] and i not in records, "invalid flop source")
        records[i] = q, n["combos"], n["pot"], [(a["label"], a["to"]) for a in n["actions"]]
    return records


def indexed(binary, backend):
    """Real nine-handed preflop line, saved to a temporary practice library.
    Restart before the reads to rule out hits on a live in-memory viewer.
    """
    with TemporaryDirectory() as temp:
        flags = ("--workstation", "--no-preflop-library", "--practice-library", temp)
        with local_server(binary, *flags, timeout=60) as c:
            history = [dict(action="raise_to", to=50), dict(action="raise_to", to=220)]
            history.extend(dict(action="fold") for _ in range(7))
            history.append(dict(action="call"))
            book = api(c, "/api/study/book_ranges", dict(players=9, sb=10, bb=20, buy_in=400,
                       ante=0, board=["As", "Kd", "Qh"], history=history))
            line = "b2-9-0-1-10-20-400-0-50-220-AsKdQh-" + book["version"]
            cfg = {k: book[k] for k in ("board", "pot", "stack", "min_bet", "oop", "ip")}
            cfg.update(bets=[50], raises=[], max_raises=0, allow_all_in=False, save_checkpoint=True,
                       iterations=3, algorithm="dcfr", backend=backend, threads=3,
                       large_tree=True, export_runout=[])
            _, full, *_ = job(c, cfg)
            expected = flop_records(full)
            gap = full["gap"]
            errors = [gap_error(full)]
            # Resume a separate copy of the same solve to the same round.
            first = job(c, dict(cfg, iterations=1))[0]
            continued = {k: v for k, v in cfg.items() if k != "save_checkpoint"}
            path, resumed, *_ = job(c, continued, previous=(first, 1))
            require(flop_records(resumed) == expected and resumed["gap"] == gap, "resume mismatch")
            errors.append(gap_error(resumed))
            row = api(c, path+"/practice", dict(line=line))
        sidecar = Path(temp)/(row["entry"]+".seek")
        with sidecar.open("rb") as file:
            require(file.read(8) == b"RRSI\x02\r\n\x1a", "expected an RRSI v2 index")
        reads = []
        with local_server(binary, *flags, timeout=60) as c:
            for runout in ([], ["2c"], ["2c", "Ts"], ["Ts", "2c"]):
                path = "/api/study/practice-library/" + ("view" if runout else "flop")
                doc = api(c, path, dict(entry=row["entry"], line=line, runout=runout))
                result = doc["result"]
                require(result["export_runout"] == runout, "incorrect persisted projection")
                require(flop_records(result) == expected and result["gap"] == gap,
                        "flop response changed after reopen")
                errors.append(gap_error(result))
                if runout:
                    io = doc["io"]
                    require(0 < io["read_bytes"] < io["archive_bytes"] == row["bytes"],
                            "index did not read a strict subset of the archive")
                    reads.append(dict(runout=runout, **io))
        return dict(requested=backend, actual=full["backend"], gap=gap, gap_max_abs=max(errors),
                    oop=row["oop"], ip=row["ip"], line=line, index_version=2,
                    index_bytes=sidecar.stat().st_size, reads=reads, resumed_from=1, iterations=3)


def main():
    parser = argparse.ArgumentParser()
    fallback = "target/release/pokerlab" + (".exe" if os.name == "nt" else "")
    parser.add_argument("--binary", type=Path, default=Path(os.getenv("POKERLAB_BIN", fallback)))
    parser.add_argument("--report", type=Path)
    args = parser.parse_args()
    require(not args.report or args.binary.resolve() != args.report.resolve(), "report would overwrite binary")
    with local_server(args.binary, "--workstation", "--no-preflop-library", timeout=60) as c:
        records = small(c)
    archives = [indexed(args.binary, backend) for backend in ("cpu", "auto")]
    backend_gap = abs(archives[0]["gap"]-archives[1]["gap"])
    require(backend_gap < 1e-7, f"cross-backend root gap differs by {backend_gap}")
    totals = {k: sum(x[k] for x in records) for k in (
        "checked", "flops", "turns", "rivers", "plans", "all_in_deals", "blocked_pairs",
        "unreachable_nodes", "off_path", "views", "archives", "sweeps", "responses")}
    totals.update(max_abs=max(x["max_abs"] for x in records),
                  gap_max_abs=max(x["gap_max_abs"] for x in records+archives),
                  backend_gap_abs=backend_gap, backends=[a["actual"] for a in archives])
    report = dict(binary_sha256=sha256(args.binary.read_bytes()).hexdigest(),
                  cases=records, persisted=archives, totals=totals)
    if args.report:
        args.report.write_text(json.dumps(report, indent=2, allow_nan=False)+"\n", encoding="utf-8")
    print("PASS flop quality", totals)


if __name__ == "__main__":
    main()
