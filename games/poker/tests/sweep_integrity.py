#!/usr/bin/env python3
"""Audit next-card comparisons against independent single-card /view reads.

Run with --binary FILE for an ordinary saved job. Add --archive FILE.zip
or --directory DIR to cover the T98 lessons of a pack or indexed library.
--reference-only checks the oracle against older builds without /sweep.
Only a fresh loopback server is used. No installed account is required.
"""
import argparse
from collections import Counter
from hashlib import sha256
import json
from math import fsum, isfinite
from pathlib import Path
from time import perf_counter, sleep

from pack_flops import LIBRARY, PACK, api, canonical, local_server, require
from street_integrity import catalog, sha
from build_practice_library import api as submit


DECK = [r + s for r in "23456789TJQKA" for s in "cdhs"]
SIDES = ("oop", "ip")
INPUT = ("board", "oop", "ip", "pot", "stack")
ROOT = ("iterations", "oop_ev", "ip_ev")
# Each batch shares 48 or 49 separate reference projections, even though
# several decisions can be checked within each of those projections.
LESSONS = [
    ("Ts9h8d", 181, [], [[0, 0], [0, 0, 0], [0, 1, 2, 1], [1, 2, 1, 1]]),
    ("Ts9h8d", 181, ["Ac"], [[0, 0, 1, 1], [0, 1, 2, 1, 0, 0, 0]]),
    ("Ts9s8s", 280, ["Ah"], [[0, 0, 0, 0, 0, 1], [1, 1, 0, 0, 1]]),
]


def ranges(request, cards):
    """Remove public cards, preserving input range weights and order."""
    out = {s: {} for s in SIDES}
    for s in SIDES:
        for row in request[s]:
            h, w = (row, 1.) if isinstance(row, str) else (row["combo"], row["weight"])
            if h[:2] not in cards and h[2:] not in cards:
                out[s][h] = w
    return out


def joint(weights, actor):
    """Directly enumerate pairs, without using exported reach or card weights."""
    opp = "ip" if actor == "oop" else "oop"
    other = [(h[:2], h[2:], w) for h, w in weights[opp].items() if w]
    result = {}
    for h, w in weights[actor].items():
        a, b = h[:2], h[2:]
        result[h] = w * fsum(p for x, y, p in other if a != x and a != y and b != x and b != y)
    return result


def target(request, view, path):
    """Replay chips, side to act and each player's own realization weights."""
    draws = view["export_runout"]
    board = request["board"] + draws
    weights = ranges(request, board)
    index, seat, street = 0, 0, len(request["board"])
    pot, bets = request["pot"], [0, 0]
    for step in [*path, None]:
        n = view["nodes"][index]
        side = SIDES[seat]
        require(n["board"] == board[:street] and n["actor"] == side and n["pot"] == pot,
                f"board, actor or pot mismatch on {board} at {index}")
        if step is None:
            require(street == len(board), f"wrong path length: {path}")
            return n, joint(weights, side)
        action = n["actions"][step]
        require(action["label"] != "Fold", "terminal decision on test path")
        for row in n["combos"]:
            hand = row["combo"]
            if hand in weights[side]:
                weights[side][hand] *= row["strategy"][step]
        pot += action["to"] - bets[seat]
        bets[seat] = action["to"]
        if action["runouts"]:
            draw, = action["runouts"]
            require(bets[0] == bets[1] and draw["card"] == board[street], "wrong deal")
            index, seat, street, bets = draw["child"], 0, street + 1, [0, 0]
        else:
            index, seat = action["child"], 1 - seat


def near(errors, name, actual, expected):
    require(type(actual) in (int, float) and isfinite(actual)
            and abs(actual - expected) <= 1e-8, f"{name} {actual} != {expected}")
    errors[name] = max(errors.get(name, 0.), abs(actual - expected))


def verify(report, reference, node, masses):
    for key in ("source_id", "actor", "board", "pot"):
        require(node[key] == reference[key], f"{key} differs from /view")
    actions = [(a["label"], a["to"]) for a in reference["actions"]]
    require([(a["label"], a["to"]) for a in node["actions"]] == actions, "wrong actions")
    report["actor"], report["pot"] = node["actor"], node["pot"]
    errors = report["max_abs"]
    total = fsum(masses.values())
    require([r["combo"] for r in node["combos"]] == list(masses), "missing or blocked combo")
    for row, ref in zip(node["combos"], reference["combos"], strict=True):
        report["hands"] += 1
        mass = masses[row["combo"]]
        require(row["combo"] == ref["combo"] and row["locked"] == ref["locked"], "combo mismatch")
        near(errors, "reach", row["reach"], mass / total if total else 0.)
        near(errors, "view_reach", row["reach"], ref["reach"])
        p, values = row["strategy"], row["action_ev"]
        require(len(p) == len(values) == len(actions) and all(0 <= v <= 1 + 1e-12 for v in p),
                "invalid strategy or EV width")
        near(errors, "strategy_total", fsum(p), 1.)
        for a, b in zip(p, ref["strategy"], strict=True):
            near(errors, "strategy", a, b)
        if not mass:
            require(row["reach"] == 0 and row["ev"] is ref["ev"] is None and
                    values == ref["action_ev"] == [None] * len(p), "unreachable hand carries EV")
            report["unreachable_hands"] += 1
            continue
        require(row["reach"] > 0, "lost supported hand")
        for a, b in zip(values, ref["action_ev"], strict=True):
            near(errors, "action_ev", a, b)
            report["action_evs"] += 1
        near(errors, "ev", row["ev"], ref["ev"])
        near(errors, "mixed_ev", row["ev"], fsum(x * y for x, y in zip(p, values, strict=True)))
    return total


def batch(c, route, identity, request, prefix, paths, reference_only):
    board = request["board"] + prefix
    candidates = [card for card in DECK if card not in board]
    blocked = [card for card in candidates if not any(joint(ranges(request, board + [card]), "oop").values())]
    cards = [card for card in candidates if card not in blocked]
    reports, sweeps, roots = [], [], []
    for path in paths:
        report = dict(path=path, hands=0, unreachable_hands=0, action_evs=0, max_abs={}, joint={})
        reports.append(report)
        if reference_only:
            continue
        t = perf_counter()
        doc = api(c, route + "/sweep", dict(identity, runout=prefix, path=path))
        report["sweep_ms"] = round(1000 * (perf_counter() - t), 2)
        require(all(doc["request"][k] == request[k] for k in INPUT)
                and doc["request"]["export_runout"] == prefix, "wrong solve input or prefix")
        result = doc["result"]
        require(set(result) == {*ROOT, "nodes", "path", "export_runout"}, "unexpected report fields")
        report["result_sha256"] = sha256(canonical(result)).hexdigest()
        require(result["path"] == path and result["export_runout"] == prefix, "wrong path/prefix")
        roots.append({k: result[k] for k in ROOT})
        require(all(n["id"] == i and all(set(a) == {"label", "to"} for a in n["actions"])
                    for i, n in enumerate(result["nodes"])), "wrong node numbering or action shape")
        by_card = {n["board"][-1]: n for n in result["nodes"]}
        require(len(by_card) == len(result["nodes"]) and set(by_card) == set(cards),
                "duplicate, blocked or missing next card")
        sweeps.append(by_card)
        if identity:
            io = doc["io"]
            require(0 < io["read_bytes"] <= io["archive_bytes"] and io["spans"] > 0, "bad IO")
            report["io"] = io
        else:
            require("io" not in doc, "unexpected archive statistics on job")
    start = perf_counter()
    for card in blocked:
        api(c, route + "/view", dict(identity, runout=prefix + [card]), status=422)
    for card in cards:
        doc = api(c, route + "/view", dict(identity, runout=prefix + [card]))
        require(all(doc["request"][k] == request[k] for k in INPUT), "reference solve input changed")
        view = doc["result"]
        require(view["export_runout"] == prefix + [card], "wrong reference runout")
        for i, r in enumerate(reports):
            try:
                n, masses = target(request, view, r["path"])
                if not reference_only:
                    require(roots[i] == {k: view[k] for k in ROOT}, "root EV or iteration differs")
                actual = n if reference_only else sweeps[i][card]
                if not reference_only:
                    quality = view["turn_quality" if len(n["board"]) == 4 else "river_quality"][str(n["id"])]
                    require(actual["response"] == quality, "response differs from single-card projection")
                    r["response_nodes"] = r.get("response_nodes", 0) + 1
                    count = sum(len(row) - 2 for row in quality["rows"] if row)
                    r["response_values"] = r.get("response_values", 0) + count
                r["joint"][card] = verify(r, n, actual, masses)
            except Exception as e:
                raise ValueError(f"{board} + {card}, path {r['path']}: {e}") from e
    for i, r in enumerate(reports):
        z = fsum(r["joint"].values())
        expected = {card: w / z if z else 0. for card, w in r.pop("joint").items()}
        r.update(joint_mass=z, zero_cards=[c for c in cards if not expected[c]],
                 min_weight=min(expected.values()), max_weight=max(expected.values()))
        if reference_only:
            continue
        for card, w in expected.items():
            weight = sweeps[i][card]["weight"]
            require(0 <= weight <= 1 and (weight > 0) == (w > 0), f"wrong support on {card}")
            near(r["max_abs"], "weight", weight, w)
        near(r["max_abs"], "weight_total", fsum(n["weight"] for n in sweeps[i].values()), float(z > 0))
    print("".join(board), len(cards), "cards x", len(paths), "paths", flush=True)
    return dict(board=board, views=len(cards), blocked=blocked, paths=reports,
                reference_and_check_ms=round(1000 * (perf_counter() - start), 2))


def rejected(c, route, identity, board, other=None):
    good = dict(identity, runout=[], path=[0, 0])
    tests = [(422, dict(good, **change)) for change in [
        dict(path=[0]), dict(path=[0] * 33), dict(path=[0, 10]), dict(path=[1, 0]),
        dict(path=[0, 0, 0, 0]), dict(runout=[board[0]]), dict(runout=["xx"]),
        dict(runout=["Ac", "Ad"]), dict(runout=["Ac"]),
    ]]
    if identity:
        tests.extend([(404, dict(good, entry="0" * 32)), (409, dict(good, line=other))])
    for status, payload in tests:
        api(c, route + "/sweep", payload, status=status)
    return dict(Counter(status for status, _ in tests))


def small_job(c, reference_only):
    # Qc blocks every oop holding. Qh blocks only the hand allowed to check.
    # The locked-out bet 50 line must remain inspectable with all weights zero.
    config = dict(board=["As", "Kh", "3s", "7c"], pot=100, stack=210, bets=[50, 75],
                  oop=["QcQh", {"combo": "Qc4d", "weight": 0.5}, "QcTc"], ip=["8d8c", "AhAc", "Qh4d"],
                  raises=[], max_raises=0, iterations=45, save_checkpoint=True,
                  locks=[dict(node=0, combo=h, strategy=p) for h, p in
                         [("QcQh", [1, 0, 0]), ("Qc4d", [0, 0, 1]), ("QcTc", [0, 0, 1])]])
    route = "/api/jobs/" + submit(c, "/api/jobs", config)["id"]
    end = perf_counter() + 30
    while True:
        state = api(c, route + "?summary=true")
        if state["status"] == "done":
            break
        require(state["status"] not in ("error", "cancelled") and perf_counter() < end,
                f"small job failed: {state.get('error')}")
        sleep(.05)
    result = batch(c, route, {}, config, [], [[0, 0], [1, 1], [2, 1, 0]], reference_only)
    require(result["blocked"] == ["Qc"] and result["paths"][0]["zero_cards"] == ["Qh"]
            and len(result["paths"][1]["zero_cards"]) == 47, "blocker/lock coverage lost")
    if not reference_only:
        result["errors_checked"] = rejected(c, route, {}, config["board"])
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--binary", required=True, type=Path)
    parser.add_argument("--report", required=True, type=Path)
    source = parser.add_mutually_exclusive_group()
    source.add_argument("--archive", type=Path)
    source.add_argument("--directory", type=Path)
    parser.add_argument("--compare", type=Path, help="require matching result digests from a previous audit")
    parser.add_argument("--reference-only", action="store_true")
    args = parser.parse_args()
    if args.reference_only and args.compare:
        parser.error("cannot compare digests in reference-only mode")
    flags = ["--no-preflop-library"]
    report = dict(reference_only=args.reference_only, binary_sha256=sha(args.binary), lessons=[])
    if args.archive:
        archive = args.archive.resolve(strict=True)
        flags.extend(["--street-pack", str(archive)])
        report.update(archive=archive.name, archive_bytes=archive.stat().st_size)
    if args.directory:
        folder = args.directory.resolve(strict=True)
        require(not args.report.resolve().is_relative_to(folder), "report must be outside the library")
        # Refuse pending recovery before the workstation takes its normal exclusive lock.
        _, report["catalog_sha256"] = catalog(folder)
        flags.extend(["--workstation", "--practice-library", str(folder)])
    require(all(args.report.resolve() != path.resolve() for path in (args.binary, args.archive, args.compare)
                if path), "keep report separate from inputs")
    with local_server(args.binary, *flags, timeout=120) as c:
        report["job"] = small_job(c, args.reference_only)
        if args.archive or args.directory:
            route = PACK if args.archive else LIBRARY
            rows = api(c, route)["entries"]
            # Different preflop lines and sizing menus can share a board and pot.
            items = [x for x in rows if args.directory or x.get("street_bytes")]
            report.update(source=route, available=len(items))
            for board, pot, prefix, paths in LESSONS:
                matches = [x for x in items if "".join(x["board"]) == board and x["pot"] == pot]
                require(len(matches) == 1, f"expected one lesson for {board}, pot {pot}")
                item = matches[0]
                identity = {k: item[k] for k in ("entry", "line")}
                request = api(c, route + "/flop", dict(identity, runout=[]))["request"]
                result = batch(c, route, identity, request, prefix, paths, args.reference_only)
                report["lessons"].append(dict(identity, **result))
            if not args.reference_only:
                other = next(x["line"] for x in rows if x["line"] != identity["line"])
                report["errors_checked"] = rejected(c, route, identity, request["board"], other)
    if args.directory:
        require(catalog(folder)[1] == report["catalog_sha256"], "catalog changed")
    if not args.reference_only:
        # Include all node, action, combo and weight data, but exclude IO stats and timings.
        for key, group in (("job", [report["job"]]), ("lessons", report["lessons"])):
            if group:
                paths = [r for case in group for r in case["paths"]]
                hashes = [r["result_sha256"] for r in paths]
                report[key + "_sha256"] = sha256(canonical(hashes)).hexdigest()
                report[key + "_summary"] = dict(
                    views=sum(case["views"] for case in group),
                    sweeps=len(paths),
                    decisions=sum(case["views"] * len(case["paths"]) for case in group),
                    hands=sum(r["hands"] for r in paths),
                    unreachable_hands=sum(r["unreachable_hands"] for r in paths),
                    action_evs=sum(r["action_evs"] for r in paths),
                    max_abs={k: max(r["max_abs"].get(k, 0.) for r in paths)
                             for k in sorted(set().union(*(r["max_abs"] for r in paths)))})
        if args.compare:
            previous = json.loads(args.compare.read_text(encoding="utf-8"))
            for key in ("job_sha256", "lessons_sha256"):
                require(report.get(key) == previous.get(key), "results changed: " + key)
            report["compared_to_sha256"] = sha(args.compare)
    args.report.write_text(json.dumps(report, indent=2, allow_nan=False) + "\n", encoding="utf-8")


if __name__ == "__main__":
    main()
