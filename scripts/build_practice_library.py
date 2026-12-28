#!/usr/bin/env python3
"""Build solved practice trees through the same local API as the browser.

After each solve, restart the server and compare all decisions exported for
the flop, Ac turn and Ac Kd river. These are three projections, not a sweep
of all possible public boards. --verify reads existing archives as saved.
"""
import argparse
from collections import Counter
from functools import lru_cache
import hashlib
from itertools import combinations
import json
import math
from pathlib import Path
import time

from build_preflop_library import local_server, require
from practice_catalog import CATALOG as CASES, LEGACY, definition, public_line

LIB = "/api/study/practice-library"


def api(conn, path, body=None, *, allow_legacy=False):
    conn.request("POST" if body is not None else "GET", path,
                 None if body is None else json.dumps(body, separators=(",", ":")),
                 {"Content-Type": "application/json"})
    response = conn.getresponse()
    data = response.read()
    if allow_legacy and path == LIB + "/flop" and response.status == 410:
        return None
    require(response.status in (200, 202), f"{path}: {response.status} {data[:500]!r}")
    value = json.loads(data)
    require(isinstance(value, dict), f"{path}: expected an object")
    return value


def exercise(conn, name, catalog=CASES):
    values, board, settings = definition(name, catalog)
    players, first, second, sb, bb, buy_in, ante, opening, three = values
    history = [{"action": "fold"} for _ in range(players)]
    history[first] = {"action": "raise_to", "to": opening}
    history[second] = {"action": "raise_to", "to": three} if three else {"action": "call"}
    if three:
        history.append({"action": "call"})
    book = api(conn, "/api/study/book_ranges", dict(players=players, sb=sb, bb=bb, buy_in=buy_in,
                                                    ante=ante, board=board, history=history))
    line = public_line(name, book["version"], catalog)
    req = {key: book[key] for key in ("board", "pot", "stack", "min_bet", "oop", "ip")}
    req.update(bets=[50], raises=[], max_raises=0, allow_all_in=False, threads=8,
               iterations=650, collect_curve=True, large_tree=True,
               backend="auto", algorithm="dcfr", export_runout=[],
               target_gap=req["pot"] * .002, save_checkpoint=True)
    if settings:
        req["street_menus"] = settings
    # The library uses its own solve budget, independent of browser defaults.
    # Match JS JSON.stringify for weights that are exactly whole numbers.
    for side in ("oop", "ip"):
        for row in req[side]:
            if row["weight"] == int(row["weight"]):
                row["weight"] = int(row["weight"])
    return line, req


def elapsed(start):
    return round(time.perf_counter() - start, 6)


def job(conn, request, saved=None, *, previous=None):
    start = time.perf_counter()
    if previous:
        path, completed = previous
        data = api(conn, path + "/resume", dict(iterations=request["iterations"]))
        require(data["resumed_from"] == completed and data["request"] == request,
                "continued from unexpected solver state")
    else:
        data = api(conn, LIB + "/open", saved) if saved else api(conn, "/api/jobs", request)
    path = "/api/jobs/" + data["id"]
    while True:
        status = api(conn, path + "?summary=true")
        if status["status"] == "done":
            break
        require(status["status"] in ("queued", "running"), str(status)[:500])
        require(time.perf_counter() - start < 1800, "exercise timed out")
        time.sleep(.12)
    doc = api(conn, path)
    result = doc["result"]
    seconds = elapsed(start)
    require(doc["checkpoint_ready"] and doc["checkpoint_iteration"] == result["iterations"],
            "incomplete archive")
    if saved:
        require(data["opened_at"] == doc["opened_at"] == result["iterations"], "iteration drift")
    return path, result, seconds, data["request"] if saved else request


def digest(nodes):
    return hashlib.sha256(json.dumps(nodes, sort_keys=True, separators=(",", ":"),
                                     allow_nan=False).encode()).hexdigest()


def five(cards):
    """Independent showdown ranking for the trainer's unscored river chops."""
    ranks = sorted(("23456789TJQKA".index(c[0]) + 2 for c in cards), reverse=True)
    groups = sorted(((n, r) for r, n in Counter(ranks).items()), reverse=True)
    shape = tuple(n for n, _ in groups)
    flush = len({c[1] for c in cards}) == 1
    straight = (5 if ranks == [14, 5, 4, 3, 2] else
                ranks[0] if len(groups) == 5 and ranks[0] - ranks[-1] == 4 else 0)
    if straight:
        return (8 if flush else 4, straight)
    if flush:
        return (5, *ranks)
    category = {(4, 1): 7, (3, 2): 6, (3, 1, 1): 3, (2, 2, 1): 2, (2, 1, 1, 1): 1}
    return (category.get(shape, 0), *(r for _, r in groups))


def pocket(combo):
    return frozenset((combo[:2], combo[2:]))


def river_opponents(request, node, route):
    """Only positive opponent support matters for the all-chop exclusion."""
    if len(node["board"]) != 5 or not any(a["label"] == "Check" for a in node["actions"]):
        return set()
    side = "ip" if node["actor"] == "oop" else "oop"
    live = {pocket(h["combo"]) for h in request[side] if h["weight"] > 0}
    for parent, i in route:
        if parent["actor"] == side:
            live.intersection_update(pocket(h["combo"]) for h in parent["combos"] if h["strategy"][i] > 0)
    return {hand for hand in live if hand.isdisjoint(node["board"])}


def finite(n):
    return type(n) in (float, int) and math.isfinite(n)


def eligible(h):
    # Mirror eligible() in apps/web/practice.js. Unreachable rows may have
    # null EVs. They must never enter the denominator as playable questions.
    return (not h["locked"] and finite(h["reach"]) and h["reach"] > 1e-8
            and finite(h["ev"]) and len(h["action_ev"]) > 1 and all(map(finite, h["action_ev"]))
            and all(finite(p) and 0 <= p <= 1 + 1e-8 for p in h["strategy"])
            and abs(sum(h["strategy"]) - 1) < 1e-7)


def percent(part, total):
    return round(100 * part / total, 6) if total else None


def scoring(request, result, board):
    """Count each node + hand once, only on the requested street.

    Match assessment(), including its global gap and local EV tests. The
    default flop pool additionally matches buildDeck() with entry = any.
    Later streets are projections, not a claim about random runout odds.
    """
    tol = .005
    gap = result["gap"]
    good = finite(gap) and gap >= 0 and .5 * gap / request["pot"] <= tol and result["iterations"] > 0
    paths = {0: (1., False, [])}
    candidates = scored = common = common_scored = 0
    total_mass = scored_mass = 0.

    @lru_cache(maxsize=None)
    def rank(hand):
        return max(map(five, combinations([*board, *hand], 5)))

    for idx, node in enumerate(result["nodes"]):
        require(node["id"] == idx and idx in paths, "broken projection path")
        mass, rare, route = paths[idx]
        for i, action in enumerate(node["actions"]):
            prob = sum(h["reach"] * h["strategy"][i] for h in node["combos"])
            children = [(s["child"], node["board"] + [s["card"]]) for s in action["runouts"]]
            if action["child"] is not None:
                children.append((action["child"], node["board"]))
            for child, expected_board in children:
                require(idx < child < len(result["nodes"]) and child not in paths, "invalid child link")
                require(result["nodes"][child]["board"] == expected_board, "deal link and child board disagree")
                paths[child] = mass * prob, rare or prob < 1e-6, route + [(node, i)]
        if node["board"] != board or mass <= 0:
            continue
        opponents = river_opponents(request, node, route)
        for hand in node["combos"]:
            if not eligible(hand):
                continue
            values, probs = hand["action_ev"], hand["strategy"]
            top = max(values)
            conflict = any(p >= .01 and (top - ev) / node["pot"] > tol for ev, p in zip(values, probs))
            hero = pocket(hand["combo"])
            live = (v for v in opponents if hero.isdisjoint(v))
            first = next(live, None)
            chop = (first is not None and rank(first) == rank(hero)
                    and all(rank(v) == rank(hero) for v in live))
            ok = good and not (rare or conflict or chop)
            candidates += 1
            scored += int(ok)
            if len(board) == 3 and mass > .005:
                common += 1
                common_scored += int(ok)
                weight = mass * hand["reach"]
                total_mass += weight
                if ok:
                    scored_mass += weight
    stats = dict(board=board, eligible=candidates, scoreable=scored,
                 coverage_pct=percent(scored, candidates))
    if len(board) == 3:
        stats["default_pool"] = dict(eligible=common, scoreable=common_scored,
                                     coverage_pct=percent(common_scored, common),
                                     weighted_coverage_pct=percent(scored_mass, total_mass))
    return stats


def views(conn, path, result, request, *, grade=False):
    refs, durations, scores = [], [], {}
    for runout in ([], ["Ac"], ["Ac", "Kd"]):
        if runout:
            start = time.perf_counter()
            response = api(conn, path + "/view", dict(runout=runout))
            durations.append(elapsed(start))
            require(response["request"]["export_runout"] == runout, "wrong runout in request")
            view = response["result"]
            require(view["iterations"] == result["iterations"], "view iteration drift")
        else:
            view = result
        nodes = view["nodes"]
        board = request["board"] + runout
        require(nodes and any(n["board"] == board for n in nodes), f"missing requested board {board}")
        require(all(3 <= len(n["board"]) <= len(board) and n["board"] == board[:len(n["board"])]
                    for n in nodes), f"unexpected cards in projection for {board}")
        require(all(n["combos"] and all(len(h["action_ev"]) == len(h["strategy"]) == len(n["actions"])
                                        for h in n["combos"]) for n in nodes), "missing decision")
        refs.append(dict(nodes=len(nodes), combos=sum(len(n["combos"]) for n in nodes),
                         sha256=digest(nodes)))
        if grade:
            street = ("flop", "turn", "river")[len(runout)]
            scores[street] = scoring(request, view, board)
    return refs, durations, scores


def measure(binary, directory, name, verify_only, *, high_memory=False, targets=True):
    args = [binary, "--high-memory" if high_memory else "--workstation", "--practice-library", str(directory)]
    report = {"case": name}
    if not verify_only:
        with local_server(*args, timeout=240) as conn:
            line, req = exercise(conn, name)
            if targets and name == "wide":
                req["target_gap"] = req["pot"] * .001
            require(not any(x["line"] == line for x in api(conn, LIB)["entries"]),
                    f"{name} already exists, use --verify or choose another directory")
            plan = api(conn, "/api/jobs/estimate", req)
            if plan["complete"] and plan["reasons"] == ["work"] and plan["max_iterations"] > 0:
                req["iterations"] = min(req["iterations"], plan["max_iterations"])
                plan = api(conn, "/api/jobs/estimate", req)
            require(plan["complete"] and plan["fits"], f"{name} exceeds workstation budget: {plan}")
            print(f"Computing {line} ({len(req['oop'])} x {len(req['ip'])})", flush=True)
            path, result, seconds, _ = job(conn, req)
            # Preserve the current optimizer state. Each request gets a
            # separate work allowance and still has a bounded total target.
            batches = [result["iterations"]]
            while targets and result["mean_gap_pct"] > req["target_gap"] * 50 / req["pot"] and req["iterations"] < 650:
                completed = result["iterations"]
                require(completed == req["iterations"] and plan["max_iterations"] > 0,
                        "iteration limit reached without progress")
                req = dict(req, iterations=min(650, completed + plan["max_iterations"]))
                path, result, extra, _ = job(conn, req, previous=(path, completed))
                seconds += extra
                batches.append(result["iterations"])
            if targets:
                require(result["gap"] <= req["target_gap"], f"{name} missed accuracy target at {result['iterations']} iterations")
            original, _, _ = views(conn, path, result, req)
            start = time.perf_counter()
            entry = api(conn, path + "/practice", dict(line=line))
            report.update(solve_s=seconds, save_s=elapsed(start),
                          backend=result["backend"], before=original, batches=batches)
            print(f"Saved {name} after {seconds:.6f}s, {entry['bytes']} bytes", flush=True)
    with local_server(*args, timeout=240) as conn:
        line, req = exercise(conn, name)
        matches = [x for x in api(conn, LIB)["entries"] if x["line"] == line]
        require(len(matches) == 1, "expected a single saved exercise")
        row = matches[0]
        if not verify_only:
            require(row == entry, "catalog changed on restart")
        selector = dict(entry=row["entry"], line=line, runout=[])
        start = time.perf_counter()
        fast = api(conn, LIB + "/flop", selector, allow_legacy=verify_only)
        report.update(flop_available=fast is not None, flop_s=elapsed(start) if fast is not None else None,
                      flop_sha256=None)
        path, result, seconds, saved = job(conn, req, selector)
        # Existing files can use a different algorithm, backend or budget.
        geometry = ("board", "oop", "ip", "pot", "stack", "min_bet", "bets", "raises", "max_raises",
                    "allow_all_in", "large_tree", "export_runout", "save_checkpoint")
        require(all(saved[k] == req[k] for k in geometry)
                and saved.get("street_menus", []) == req.get("street_menus", []), "saved geometry changed")
        if not verify_only:
            require(saved == req, "saved request changed")
        if fast is not None:
            require(fast["request"] == saved, "fast and full requests differ")
            for key in ("iterations", "node_count", "oop_ev", "ip_ev", "gap", "mean_gap_pct", "nodes"):
                require(fast["result"][key] == result[key], f"fast and full flop differ in {key}")
            report["flop_sha256"] = digest(fast["result"]["nodes"])
        require(row["iterations"] == result["iterations"] and row["oop"] == len(req["oop"])
                and row["ip"] == len(req["ip"]) and all(row[k] == req[k] for k in ("board", "pot", "stack")),
                "catalog, range or iteration drift")
        require(row["mean_gap_pct"] == result["mean_gap_pct"]
                and math.isclose(result["mean_gap_pct"], 50 * result["gap"] / req["pot"], abs_tol=1e-12),
                "catalog or report gap drift")
        after, times, scores = views(conn, path, result, saved, grade=True)
        report.update(entry=row, open_s=seconds, turn_river_s=times, nodes=result["node_count"],
                      after=after, reopened_gap_pct=result["mean_gap_pct"],
                      saved_settings={k: saved[k] for k in ("algorithm", "backend", "threads", "iterations",
                                                           "target_gap", "collect_curve") if k in saved},
                      scoring=scores, scoring_definition=(
                          "Per selected street only. Coverage = scoreable / eligible node-hand pairs. "
                          "Eligible requires reach > 1e-8, unlocked, finite EVs and a valid strategy. "
                          "Scoreable requires half-gap <= 0.5% of initial pot, no action played >= 1% "
                          "losing > 0.5% of node pot, no path step below 1e-6 and no forced river chop. "
                          "Default flop pool has path mass > 0.5%; weighted coverage uses path mass "
                          "times conditional hand reach. Turn and river cover only Ac and Ac Kd."))
        if not verify_only:
            require(original == after, "strategy or EV differs after restart")
        for street, stats in scores.items():
            require(stats["scoreable"] > 0, f"{name} {street} has no scoreable decisions: {stats}")
        require(scores["flop"]["default_pool"]["scoreable"] > 0,
                f"{name} default flop pool has no scoreable decisions")
        print(json.dumps(report, allow_nan=False), flush=True)
    return report


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--binary", type=Path, required=True)
    parser.add_argument("--directory", type=Path, required=True)
    parser.add_argument("--high-memory", action="store_true", help="use a high-memory local server")
    parser.add_argument("--legacy", action="store_true", help="only the original seven lines, no strict 0.1% target")
    parser.add_argument("--only", choices=CASES, action="append")
    parser.add_argument("--verify", action="store_true", help="only open existing entries")
    parser.add_argument("--report", type=Path)
    args = parser.parse_args()
    folder = args.directory.resolve()
    if args.verify:
        require((folder / "practice.rri").is_file(), "missing practice index")
    reports = []
    for name in args.only or (LEGACY if args.legacy else CASES):
        report = measure(args.binary, folder, name, args.verify, high_memory=args.high_memory,
                         targets=not args.legacy)
        if not args.legacy:
            threshold = .05 if name == "wide" else .1
            require(report["reopened_gap_pct"] <= threshold, f"{name} exceeded {threshold}% target")
        reports.append(report)
        if args.report:
            args.report.write_text(json.dumps(reports, indent=2, allow_nan=False) + "\n", encoding="utf-8")


if __name__ == "__main__":
    main()
