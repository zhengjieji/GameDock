#!/usr/bin/env python3
"""Audit a released practice library from a clean ordinary workstation.

Only /flop and the two indexed /view reads are used for each exercise. No
solver or optimizer reload runs. One deterministic path per entry exercises
every exported betting branch along the path, not every possible runout.
Separate full-file digests check bytes outside those reads against practice.rri.
"""
import argparse
from collections import Counter, defaultdict
import hashlib
import json
from math import fsum, isfinite
from pathlib import Path
import re
import sys
from time import perf_counter

from practice_seek import check_rivers
from river_quality import rank

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
from build_practice_library import LIB, api, digest, elapsed, local_server, require  # noqa: E402

PACK = "/api/study/practice-pack"
SIDES = ("oop", "ip")
STREETS = {3: "flop", 4: "turn", 5: "river"}
IDENTITY = ("entry", "line", "board", "oop", "ip", "pot", "stack", "iterations", "mean_gap_pct")


def sha(path):
    digest = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            digest.update(chunk)
    return digest.hexdigest()


def catalog(folder):
    path = folder / "practice.rri"
    require(not path.is_symlink() and 40 < path.stat().st_size <= 8 << 20, "bad catalog")
    raw = path.read_bytes()
    require(raw[:8] == b"RRPI\x01\r\n\x1a" and raw[8:40] == hashlib.sha256(raw[40:]).digest(),
            "damaged practice.rri")
    data = json.loads(raw[40:])
    require(not any(data.get(k) for k in ("garbage", "garbage_flop", "garbage_seek"))
            and not (folder / "practice.rri.pending").exists(), "uncommitted library")
    entries = {}
    for r in data["records"]:
        key = r["info"]["entry"]
        require(re.fullmatch("[a-f0-9]{32}", key) and key not in entries, "invalid or duplicate entry")
        require(r.get("seek") and r.get("flop"), f"{key} missing index or flop")
        entries[key] = r
    return entries, hashlib.sha256(raw).hexdigest()


def files(folder, record):
    out = {}
    info = record["info"]
    for ext in ("rrcp", "seek", "flop"):
        item = dict(sha256=record["sha256"], bytes=info["bytes"]) if ext == "rrcp" else record[ext]
        file = folder / (info["entry"] + "." + ext)
        require(not file.is_symlink() and file.is_file() and file.stat().st_size == item["bytes"] > 0,
                f"wrong length for {file.name}")
        checksum = sha(file)
        require(bytes(item["sha256"]).hex() == checksum, f"digest mismatch for {file.name}")
        out[ext] = dict(bytes=item["bytes"], sha256=checksum)
    return out


def prefix(before, after):
    """Projection-local IDs change when new public branches are inserted."""
    nodes, extended = before["nodes"], after["nodes"]
    by_source = {n["source_id"]: n for n in extended}
    require(len(by_source) == len(extended), "duplicate original node")
    for n in nodes:
        m = by_source[n["source_id"]]
        require(all(n[k] == m[k] for k in ("actor", "board", "pot", "combos")),
                f"previous strategy/EV changed at source {n['source_id']}")
        for a, b in zip(n["actions"], m["actions"], strict=True):
            require((a["label"], a["to"]) == (b["label"], b["to"]), "action changed")
            if a["child"] is not None:
                require(b["child"] is not None and nodes[a["child"]]["source_id"] ==
                        extended[b["child"]]["source_id"], "child changed")
            elif a.get("needs_card"):
                require(b["child"] is None and len(b["runouts"]) == 1, "missing draw")
            else:
                require(b["child"] is None and len(a["runouts"]) == len(b["runouts"]),
                        "new branch on a terminal action")
                for x, y in zip(a["runouts"], b["runouts"], strict=True):
                    require(x["card"] == y["card"] and nodes[x["child"]]["source_id"] ==
                            extended[y["child"]]["source_id"], "existing draw changed")


def disjoint_weights(weights):
    """Card inclusion-exclusion, independent of the API's reported reach."""
    single, pairs = defaultdict(list), {}
    for h, w in weights.items():
        single[h[:2]].append(w)
        single[h[2:]].append(w)
        pairs[frozenset((h[:2], h[2:]))] = w
    total = fsum(weights.values())
    mass = {c: fsum(v) for c, v in single.items()}

    def compatible(h):
        key = frozenset((h[:2], h[2:]))
        v = fsum((total, -mass.get(h[:2], 0.), -mass.get(h[2:], 0.), pairs.get(key, 0.)))
        if v <= total * 1e-10:
            return fsum(w for cards, w in pairs.items() if key.isdisjoint(cards))
        return v
    return compatible


def verify_tree(request, result):
    """Trace commitments, blockers and posterior ranges over all three streets."""
    nodes = result["nodes"]
    counts, errors = Counter(), Counter()
    board = request["board"] + result["export_runout"]
    pot, stack = request["pot"], request["stack"]
    require(len(board) == len(set(board)) == 5, "bad runout")
    weights = {s: {h["combo"]: h["weight"] for h in request[s]} for s in SIDES}
    zero = dict.fromkeys(SIDES, 0)
    pending = {0: ("oop", board[:3], zero, zero, weights, result["oop_ev"])}

    def near(k, got, want):
        require(isinstance(got, (int, float)) and isfinite(got) and abs(got - want) <= 1e-8,
                f"{k} at node {i}: {got} vs {want}")
        errors[k] = max(errors[k], abs(got - want))

    for i, n in enumerate(nodes):
        side, cards, paid, bets, weights, expected = pending.pop(i)
        opp = "ip" if side == "oop" else "oop"
        require(n["id"] == i and n["actor"] == side and n["board"] == cards
                and n["pot"] == pot + sum(paid.values()), f"node {i} wrong board, seat or pot")
        street = STREETS[len(cards)]
        counts[street + "_nodes"] += 1
        rows, actions = n["combos"], n["actions"]
        require([h["combo"] for h in rows] == list(weights[side]), f"node {i} missing combos")
        legal = disjoint_weights(weights[opp])
        reach = [w * legal(h) for h, w in weights[side].items()]
        z = fsum(reach)
        near("reach_total", fsum(h["reach"] for h in rows), float(z > 0))
        labels = [a["label"] for a in actions]
        require(len(set(labels)) == len(labels) >= 2, "invalid action menu")
        for w, h in zip(reach, rows, strict=True):
            p, ev = h["strategy"], h["action_ev"]
            require(not h["locked"] and len(p) == len(ev) == len(actions)
                    and all(0 <= x <= 1 + 1e-12 for x in p), f"node {i} invalid policy")
            near("strategy", fsum(p), 1.)
            near("reach", h["reach"], w / z if z else 0.)
            if not w:
                require(h["reach"] == 0 and h["ev"] is None and all(v is None for v in ev),
                        "unreachable hand carries EV")
                counts["unreachable"] += 1
                continue
            require(h["reach"] > 0 and all(-stack - 1e-8 <= v <= pot + stack + 1e-8 for v in ev),
                    f"node {i} invalid utility")
            near("hand_ev", h["ev"], fsum(f*v for f, v in zip(p, ev, strict=True)))
            counts[street + "_hands"] += 1
            counts[street + "_actions"] += len(ev)
            if "Fold" in labels:
                near("fold_ev", ev[labels.index("Fold")] + paid[side], 0.)
                counts["folds"] += 1
                counts["folds_after_payment"] += int(paid[side] > 0)
        if expected is not None:
            require(z > 0, "edge lost its positive support")
            near("edge_ev", fsum(w*h["ev"] for w, h in zip(reach, rows) if w)/z, expected)

        for j, a in enumerate(actions):
            if a["label"] == "Fold":
                require(a["child"] is None and not a["runouts"], "fold has a child")
                continue
            target = a["to"]
            next_paid = {**paid, side: paid[side] + target - bets[side]}
            require(target >= bets[opp] >= bets[side] and next_paid[side] <= stack,
                    f"node {i} invalid payment")
            deal = a["runouts"]
            if not deal and a["child"] is None:
                require(next_paid[side] == paid[opp] and (len(cards) == 5 or paid[opp] == stack),
                        f"node {i} premature terminal")
                if len(cards) == 5 and z:
                    showdown(rows, j, weights[opp], tuple(cards), next_paid[side], pot, near, counts)
                continue
            child = a["child"]
            new_weights = {**weights, side: {h["combo"]: weights[side][h["combo"]] * h["strategy"][j]
                                            for h in rows}}
            edge_ev = None
            if deal:
                require(child is None and len(deal) == 1 and deal[0]["card"] == board[len(cards)]
                        and next_paid[side] == paid[opp], "incorrect draw or unsettled pot")
                child, card = deal[0]["child"], deal[0]["card"]
                new_weights = {s: {h: w for h, w in items.items() if card not in (h[:2], h[2:])}
                               for s, items in new_weights.items()}
                nxt = ("oop", cards + [card], next_paid, zero, new_weights, None)
            else:
                # Only same-board edges conserve conditional expected payoffs.
                # A chosen turn cannot replace the average over all possible turns.
                edge = [w*h["strategy"][j] for w, h in zip(reach, rows)]
                if fsum(edge):
                    edge_ev = pot - fsum(w*h["action_ev"][j] for w, h in zip(edge, rows) if w)/fsum(edge)
                nxt = (opp, cards, next_paid, {**bets, side: target}, new_weights, edge_ev)
            require(i < child < len(nodes) and child not in pending, "invalid edge")
            pending[child] = nxt
    require(not pending and all(counts[s + "_hands"] for s in STREETS.values())
            and counts["river_showdowns"] > 0, "incomplete street coverage")
    return dict(counts), dict(errors)


def showdown(rows, action, opponents, board, investment, initial, near, counts):
    # Verify the best-supported two hands on each terminal river edge.
    # Integrate compatible opponents, including ties, using five-card ranking.
    for row in sorted(rows, key=lambda r: -r["reach"])[:2]:
        if not row["reach"]:
            continue
        h = row["combo"]
        cards = {h[:2], h[2:]}
        strength = rank(board, h)
        samples = [(rank(board, v), w) for v, w in opponents.items()
                   if w and cards.isdisjoint((v[:2], v[2:]))]
        mass = fsum(w for _, w in samples)
        equity = fsum(w * (1 if strength > v else .5 if strength == v else 0)
                      for v, w in samples) / mass
        near("river_showdown", row["action_ev"][action], equity*(initial + 2*investment) - investment)
        counts["river_showdowns"] += 1


def verify_entry(conn, folder, record, packed):
    info = record["info"]
    require(all(info[k] == packed[k] for k in IDENTITY), "embedded entry differs")
    sel = dict(entry=info["entry"], line=info["line"], runout=[])
    expected = api(conn, PACK + "/flop", sel)
    start = perf_counter()
    flop = api(conn, LIB + "/flop", sel)
    flop_seconds = elapsed(start)
    req, original = flop["request"], flop["result"]
    require(req == dict(expected["request"], save_checkpoint=True) and
            expected["request"]["save_checkpoint"] is False and req["export_runout"] == [],
            "flop request drift")
    require(original["nodes"] == expected["result"]["nodes"], "embedded strategy or EV differs")
    metrics = ("gap", "mean_gap_pct", "iterations", "node_count", "oop_ev", "ip_ev",
               "strategy_cells", "pairs", "algorithm")
    require(all(original[k] == expected["result"][k] for k in metrics), "embedded summary drift")
    # Use the historical reference path when possible. The fallback cards
    # only apply where the new paired flops already contain Ac or Kd.
    path = [c for c in ("Ac", "Kd", "9h", "5s", "2d") if c not in info["board"]][:2]
    prev, views = original, []
    for i in (1, 2):
        runout = path[:i]
        start = perf_counter()
        doc = api(conn, LIB + "/view", dict(sel, runout=runout))
        seconds = elapsed(start)
        r, io = doc["result"], doc["io"]
        require(doc["request"] == dict(req, export_runout=runout) and r["export_runout"] == runout
                and r["exported_nodes"] == len(r["nodes"]) > len(prev["nodes"])
                and all(r[k] == original[k] for k in metrics), "projection drift")
        require(io["archive_bytes"] == info["bytes"] and 0 < io["read_bytes"] < info["bytes"] // 10
                and io["spans"] >= 3, "expected selective read")
        prefix(prev, r)
        views.append(dict(runout=runout, seconds=seconds, nodes=len(r["nodes"]),
                          sha256=digest(r["nodes"]), **io))
        prev = r
    counts, errors = verify_tree(req, prev)
    quality = check_rivers(prev)
    require(quality and quality["decisions"] == counts["river_nodes"], "missing quality information")
    return dict(entry=info["entry"], line=info["line"], flop_sha256=digest(original["nodes"]),
                flop_seconds=flop_seconds, views=views, counts=counts, max_abs=errors,
                river_quality=quality, files=files(folder, record))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--binary", type=Path, required=True)
    parser.add_argument("--directory", type=Path, required=True)
    parser.add_argument("--report", type=Path, required=True)
    parser.add_argument("--partial", action="store_true", help="allow a non-empty subset of the 120 entries")
    args = parser.parse_args()
    folder = args.directory.resolve(strict=True)
    require(not args.report.resolve().is_relative_to(folder), "report must be outside the library")
    records, index_sha = catalog(folder)
    require(records and (args.partial or len(records) == 120), "expected all 120 entries")
    results, counts, worst = [], Counter(), Counter()
    started = perf_counter()
    with local_server(args.binary, "--workstation", "--no-preflop-library",
                      "--practice-library", str(folder), timeout=120) as c:
        health = api(c, "/api/health")
        require(health["workstation"] and not health.get("high_memory"), "ordinary workstation required")
        installed, embedded = api(c, LIB), api(c, PACK)
        library = {r["entry"]: r for r in installed["entries"]}
        lessons = {r["entry"]: r for r in embedded["entries"]}
        require(installed["enabled"] and embedded["enabled"] and len(embedded["entries"]) == len(lessons) == 120
                and len(installed["entries"]) == len(records) and library == {k: r["info"] for k, r in records.items()}
                and records.keys() <= lessons.keys(), "unexpected inventory")
        for key, record in records.items():
            try:
                entry = verify_entry(c, folder, record, lessons[key])
            except Exception as error:
                raise ValueError(f"{key} {record['info']['line']}: {error}") from error
            results.append(entry)
            counts.update(entry["counts"])
            worst |= Counter(entry["max_abs"])
            print(len(results), "/", len(records), key, entry["views"][-1]["runout"],
                  [v["seconds"] for v in entry["views"]], flush=True)
        require(sha(folder / "practice.rri") == index_sha, "library changed during verification")
    views = [v for entry in results for v in entry["views"]]
    summary = dict(version=health["version"], binary_sha256=sha(args.binary), index_sha256=index_sha,
                   complete=len(records) == 120, entries_checked=len(records), elapsed_s=elapsed(started),
                   profile="workstation", counts=dict(counts), max_abs=dict(worst),
                   indexed_views=len(views), view_seconds=sum(v["seconds"] for v in views),
                   max_view_seconds=max(v["seconds"] for v in views),
                   total_request_bytes=sum(v["read_bytes"] for v in views),
                   max_fraction=max(v["read_bytes"]/v["archive_bytes"] for v in views),
                   archive_bytes={ext: sum(r["files"][ext]["bytes"] for r in results)
                                  for ext in ("rrcp", "seek", "flop")})
    report = dict(**summary, entries=results)
    args.report.write_text(json.dumps(report, indent=2, allow_nan=False) + "\n", encoding="utf-8")
    print("PASS", json.dumps(summary, allow_nan=False))


if __name__ == "__main__":
    main()
