#!/usr/bin/env python3
"""Read and audit all 120 embedded flops over HTTP, without mounting a library.

--directory optionally compares the responses with the original v0.38 .flop
files. Python only reads that directory. The server is started in a fresh
temporary directory and never receives the archive path or any file content.
--paired-directory also compares the 80 generator .flop and .json files.
--offline checks the source assets only. It neither starts nor contacts a
server, and reports no HTTP results. Neither mode submits a solver job.
"""
import argparse
from collections import Counter
from contextlib import nullcontext
from hashlib import sha256
import json
from math import fsum, isfinite
import os
from pathlib import Path
import sys

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scripts"))
from build_preflop_library import local_server, require  # noqa: E402
from flop_vectors import Responses, assess, ASSET_SHA  # noqa: E402

PACK = "/api/study/practice-pack"
LIBRARY = "/api/study/practice-library"
ORIGINAL = ROOT / "docs" / "benchmarks" / "practice-build-0380.json"
PAIRED_REPORT = ROOT / "docs" / "benchmarks" / "paired-flops-0480.json"
ASSETS = ROOT / "apps/arena-server/src/jobs/practice/pack"

# Original .flop files in the published build report's order. Canonical
# JSON is checked even on CI machines that do not have the original files.
RAW_SHA = "d921edf716bb60a5263dacce8a42e292a654f3caa72d2b95c1352e1f8baa2589"
CANONICAL_SHA = "a50b50e3eb8ea66be17cc5c35d5a77b5aeb4fa587cefdba1b79ad73f2088440b"
PAIRED_SHA = "015766ef3a2907b347d6f6ce9f904d67e88123bc3aca9207caeef9d06f058039"

# Deliberately independent of the generator. Each group must contain the
# same 40 actual boards, in order. No suit relabelling or shared solution.
BOARDS = """
AsKh7d AsKs7d AsKh7h AsKs7s AdQh3c AdQd3c AdQh3d AdQd3d
KcQhJd KcQcJd KcQhJh KcQcJc Qs9h5d Qs9s5d Qs9h5h Qs9s5s
JdTh7c JdTd7c JdTh7h JdTd7d Ts9h8d Ts9s8d Ts9h8h Ts9s8s
7s6h5d 7s6s5d 7s6h5h 7s6s5s 6d4s2c 6d4d2c 6d4s2s 6d4d2d
AsAhKd AsAhKs Kh5s5c Kh5s5h QsQh2c QsQh2s 7h7s7d 2s2d2c
""".split()
ROUTES = {
    # n, opener, three-bettor, sb, bb, buy-in, ante, open to, raise to
    "six": (6, 1, 3, 5, 10, 1000, 0, 25, 83),
    "short": (9, 4, 6, 10, 20, 400, 2, 40, 116),
}
BOOK = "rrbook-1-8d736a0c7c6cbf62"


def canonical(obj):
    return json.dumps(obj, sort_keys=True, separators=(",", ":"), allow_nan=False).encode()


def api(c, path, body=None, status=200):
    c.request("POST" if body is not None else "GET", path,
              None if body is None else canonical(body), {"Content-Type": "application/json"})
    reply = c.getresponse()
    raw = reply.read()
    require(reply.status == status, f"{path}: expected {status}, HTTP {reply.status} {raw[:200]!r}")
    if status == 200:
        require(reply.headers.get_content_type() == "application/json", "expected JSON")
        return json.loads(raw)
    require(raw.strip(), f"{path} empty error")


def select(row):
    return dict(entry=row["entry"], line=row["line"], runout=[])


def rejected(c, entries):
    chosen = select(entries[0])
    missing = "0"*32
    require(all(e["entry"] != missing for e in entries), "invalid test ID")
    trials = [
        (404, dict(chosen, entry=missing)),
        (409, dict(chosen, line=entries[1]["line"])),
        (422, dict(chosen, runout=["As"])),
        (422, dict(chosen, runout=None)),
        (422, dict(chosen, entry=1)),
        (422, dict(chosen, line=False)),
        (422, dict(chosen, source="pack")),
        (422, dict(chosen, request={})),
        (422, dict(entry=chosen["entry"], request={})),
        (413, dict(chosen, line="x"*8192)),
    ]
    trials.extend((422, {k: v for k, v in chosen.items() if k != key}) for key in chosen)
    codes = {}
    for status, body in trials:
        api(c, PACK + "/flop", body, status)
        codes[str(status)] = codes.get(str(status), 0)+1
    return codes


def finite(v):
    return type(v) in (int, float) and isfinite(v)


def bit(card):
    r, s = card
    return 1 << (4*"23456789TJQKA".index(r) + "cdhs".index(s))


def card_mask(hand):
    require(isinstance(hand, str) and len(hand) == 4 and hand[:2] != hand[2:], "invalid hand")
    return bit(hand[:2]) | bit(hand[2:])


def verify(entry, doc, worst, *, legacy=True):
    """Reconstruct paths and posterior ranges without using exported reach."""
    def near(kind, x, y):
        require(finite(x) and finite(y) and abs(x-y) < 1e-8,
                f"{entry['entry']} {kind}: {x} differs from {y}")
        worst[kind] = max(worst.get(kind, 0.), abs(x-y))

    require(set(doc) == {"request", "result"}, "unexpected response keys")
    q, result = doc["request"], doc["result"]
    require(q["save_checkpoint"] is False and q["export_runout"] == result["export_runout"] == []
            and not result["root_only"] and "river_quality" not in result, "not a flop projection")
    require(all(q[k] == entry[k] for k in ("board", "pot", "stack"))
            and all(result[k] == entry[k] for k in ("iterations", "mean_gap_pct")), "catalog mismatch")
    nodes = result["nodes"]
    require(len(nodes) == result["exported_nodes"] == len(entry["spots"]), "wrong node count")
    require(result["node_count"] > len(nodes), "expected a projection")
    near("root_pot", result["oop_ev"]+result["ip_ev"], q["pot"])
    near("mean_gap_pct", result["mean_gap_pct"], 50*result["gap"]/q["pot"])
    require(len(q["board"]) == len(set(q["board"])) == 3, "invalid public cards")
    dead = sum(map(bit, q["board"]))
    mass = {s: [(card_mask(h["combo"]), h["weight"]) for h in q[s]] for s in ("oop", "ip")}
    for s in mass:
        require(len(mass[s]) == entry[s] == len({m for m, _ in mass[s]}) and
                all(not mask & dead and finite(w) and w > 0 for mask, w in mass[s]), "invalid starting range")
    # Expected utility for the incoming actor follows from constant-sum play.
    pending = {0: ("oop", [], mass, {"oop": 0, "ip": 0}, result["oop_ev"], False)}
    rare = hands = actions = edges = unreachable = 0
    common = common_scored = 0
    common_weight = common_scored_weight = 0.
    spots = []
    scoring = []
    for i, n in enumerate(nodes):
        side, path, weights, paid, ev, rare_action = pending.pop(i)
        opp = "ip" if side == "oop" else "oop"
        require(n["id"] == i and n["actor"] == side and n["board"] == q["board"]
                and n["pot"] == q["pot"] + sum(paid.values()), f"bad node {i}")
        # Integrate actual disjoint two-hand assignments at this node.
        legal = [w*fsum(v for other, v in weights[opp] if not (mask & other))
                 for mask, w in weights[side]]
        if not i:
            require(sum(not (a & b) for a, _ in mass["oop"] for b, _ in mass["ip"]) == result["pairs"],
                    "legal pair count")
        z = fsum(legal)
        if not i:
            root_mass = z
        # On a single public board the mass of this path is also its
        # unnormalized compatible hand-pair mass divided by the root mass.
        probability = z/root_mass
        rows = n["combos"]
        require(z > 0 and len(rows) == len(legal) and
                [h["combo"] for h in rows] == [h["combo"] for h in q[side]], "missing hands")
        labels = [a["label"] for a in n["actions"]]
        require(len(set(labels)) == len(labels) >= 2, "bad action menu")
        live = eligible = scoreable = path_veto = 0
        for k, (h, w) in enumerate(zip(rows, legal, strict=True)):
            p, values = h["strategy"], h["action_ev"]
            require(h["locked"] is False and len(p) == len(values) == len(labels), "hand menu mismatch")
            require(all(finite(f) and 0 <= f <= 1+1e-12 for f in p), "bad action probability")
            near("strategy", fsum(p), 1)
            near("reach", h["reach"], w/z)
            if not w and not legacy:
                require(h["reach"] == 0 and h["ev"] is None and all(v is None for v in values),
                        "unreachable row must not carry any utility")
                unreachable += 1
                continue
            require(w > 0 and h["reach"] > 0, "lost positive hand from the reference set")
            require(all(finite(v) and -q["stack"]-1e-8 <= v <= q["pot"]+q["stack"]+1e-8
                        for v in values), "invalid action EV")
            near("hand_ev", h["ev"], fsum(f*v for f, v in zip(p, values, strict=True)))
            if "Fold" in labels:
                near("fold_ev", values[labels.index("Fold")], -paid[side])
            hands += 1
            live += 1
            rare += h["reach"] <= 1e-8
            actions += len(labels)
            # All archived rows are unlocked, with valid strategies and EVs.
            # Being present in a spot does not imply an answer can be graded.
            if w/z > 1e-8:
                eligible += 1
                conflict = any(f >= .01 and (max(values)-v)/n["pot"] > .005 for f, v in zip(p, values))
                good = not conflict and not rare_action and result["mean_gap_pct"] <= .5
                if good:
                    if weights[side][k][1]/mass[side][k][1] < 1e-4:
                        path_veto += 1
                    else:
                        scoreable += 1
                if probability > .005:
                    common += 1
                    common_weight += w/root_mass
                    if good:
                        common_scored += 1
                        common_scored_weight += w/root_mass
        scoring.append(dict(id=i, eligible=eligible, scoreable=scoreable, path_veto=path_veto))
        spots.append(dict(id=i, actor=side, path=path, combos=live))
        near("node_reach", fsum(h["reach"] for h in rows), 1)
        near("root_ev" if not i else "edge_ev", fsum(w*h["ev"] for w, h in zip(legal, rows) if w)/z, ev)
        for j, a in enumerate(n["actions"]):
            require(not a["runouts"], "unexpected later street")
            child = a["child"]
            if child is None:
                continue
            require(i < child < len(nodes) and child not in pending, "invalid decision edge")
            edge = [w*h["strategy"][j] for w, h in zip(legal, rows)]
            require(fsum(edge) > 0, "unreachable decision")
            value = fsum(w*h["action_ev"][j] for w, h in zip(edge, rows) if w)/fsum(edge)
            path_weights = [(m, w*h["strategy"][j]) for (m, w), h in zip(weights[side], rows)]
            pending[child] = (opp, path + [a["label"]], {**weights, side: path_weights},
                              {**paid, side: a["to"]}, q["pot"]-value, rare_action or fsum(edge)/z < 1e-6)
            edges += 1
    require(not pending and spots == entry["spots"], "published spot path, hand count or actor differs")
    pool = dict(eligible=common, scoreable=common_scored,
                coverage_pct=round(100 * common_scored/common, 6) if common else None,
                weighted_coverage_pct=round(100 * common_scored_weight/common_weight, 6) if common else None)
    return dict(scoring=scoring, nodes=len(nodes), hands=hands, actions=actions, edges=edges, rare=rare,
                unreachable=unreachable, build_pool=pool,
                node_sha256=sha256(canonical(nodes)).hexdigest())


def original_index(directory):
    # Do not start a server on the original directory, acquire its file lock,
    # change permissions or load checkpoints. Only the index and .flop files
    # are needed to verify full JSON equality with the released exercises.
    contents = (directory/"practice.rri").read_bytes()
    require(contents[:8] == b"RRPI\x01\r\n\x1a" and sha256(contents[40:]).digest() == contents[8:40],
            "invalid practice.rri")
    records = json.loads(contents[40:])["records"]
    by_id = {r["info"]["entry"]: r for r in records}
    require(len(records) == len(by_id) == 40, "expected the 40 original exercises")
    return by_id


def asset_rows(data_name, manifest_name, count):
    """Read physical boundaries independently of the HTTP entry lookup."""
    data = (ASSETS / data_name).read_bytes()
    manifest = json.loads((ASSETS / manifest_name).read_bytes())
    require(len(manifest) == count, f"{manifest_name}: wrong number of records")
    start, records = 0, []
    for row in manifest:
        require(set(row) == {"info", "spots", "sha256"}, "unexpected manifest keys")
        info = row["info"]
        require(set(info) == {"entry", "line", "board", "bytes", "oop", "ip", "stack", "pot",
                              "iterations", "mean_gap_pct"}, "unexpected catalog fields")
        size = info["bytes"]
        require(type(size) is int and 0 < size <= len(data)-start, "bad record length")
        raw = data[start:start+size]
        require(sha256(raw).hexdigest() == row["sha256"], f"{info['entry']} file digest")
        records.append((dict(info, source="pack", spots=row["spots"]), raw))
        start += size
    require(start == len(data), "unindexed trailing bytes")
    return records, sha256(data).hexdigest()


def route_line(group, board):
    suffix = {"six": "~m13.33.75.1.0", "short": "~m13.33..1.1!4.50..0.1!5...0.1"}[group]
    return "b2-" + "-".join(map(str, ROUTES[group])) + "-" + "".join(board) + "-" + BOOK + suffix


def tree_signature(doc):
    # Only cards and weights vary for these two fixed public histories. Pin
    # the actual flop menus (including branch destinations and chip totals)
    # to the published v0.38 solves, not to the extension's own manifest.
    settings = {k: v for k, v in doc["request"].items() if k not in ("board", "oop", "ip")}
    shape = [{k: v for k, v in n.items() if k not in ("board", "combos")}
             for n in doc["result"]["nodes"]]
    return settings, shape, doc["result"]["node_count"]


def verify_blockers(group, requests):
    # A public action line has one preflop range. Pool the earlier v0.38
    # holdings and all new boards, including hands absent from the previous
    # three diagrams. In these broad ranges no hand is isolated. Filtering
    # the pool by the three dead cards must reproduce every complete list.
    counts = {}
    for side in ("oop", "ip"):
        weights = {}
        for q in requests:
            for h in q[side]:
                hand, weight = h["combo"], h["weight"]
                require(weights.setdefault(hand, weight) == weight, f"{group} {side} {hand} weight drift")
        full = sorted(weights, key=card_mask, reverse=True)
        for q in requests:
            expected = [hand for hand in full if hand[:2] not in q["board"] and hand[2:] not in q["board"]]
            require(expected == [h["combo"] for h in q[side]], f"{group} {side} {q['board']} blocked range or order")
        counts[side] = len(weights)
    return counts


def verify_pair(group, board, entry, doc, reference, c):
    line = route_line(group, board)
    key = sha256(line.encode("ascii")).hexdigest()[:32]
    q, result = doc["request"], doc["result"]
    n, opener, reraiser, sb, bb, buy, ante, first, last = ROUTES[group]
    require(entry["entry"] == key and entry["line"] == line and q["board"] == board,
            f"{group} {board}: identity, deal order or public history mismatch")
    require(q["pot"] == n*ante + sb + bb + 2*last and q["stack"] == buy-ante-last
            and q["min_bet"] == bb, f"{key}: blinds, dead money or effective stack")
    require(tree_signature(doc) == reference, f"{key} changed menu or solver inputs")
    require(result["algorithm"] == "dcfr" and result["backend"] in ("cuda", "cpu")
            and result["lock_count"] == 0 and result["stop_reason"] == "target"
            and 0 < result["iterations"] <= 650 and 0 <= result["mean_gap_pct"] <= .1
            and 0 <= result["gap"] <= q["target_gap"] == .002*q["pot"], f"{key} solver or stopping rule")
    curve = result["curve"]
    require([step["iterations"] for step in curve] == list(range(25, result["iterations"]+1, 25))
            and curve and curve[-1] == {k: result[k] for k in ("iterations", "gap", "mean_gap_pct")},
            f"{key} missing or incomplete convergence curve")
    for i, step in enumerate(curve):
        require(finite(step["gap"]) and step["gap"] >= 0 and
                abs(step["mean_gap_pct"]-50*step["gap"]/q["pot"]) < 1e-9 and
                (step["gap"] <= q["target_gap"]) == (i == len(curve)-1), f"{key} invalid checkpoint")
    if result["backend"] == "cuda":
        gpu = result["gpu"]
        require(gpu["iterations"] == result["iterations"] and gpu["precision"] == "f64", f"{key} GPU metadata")
    if c is not None:
        actions = [{"action": "fold"} for _ in range(n)]
        actions[opener] = dict(action="raise_to", to=first)
        actions[reraiser] = dict(action="raise_to", to=last)
        actions.append(dict(action="call"))
        book = api(c, "/api/study/book_ranges", dict(players=n, sb=sb, bb=bb, buy_in=buy,
                                                    ante=ante, history=actions, board=board))
        require(book["version"] == BOOK and [book["oop_seat"], book["ip_seat"]] == [opener, reraiser]
                and all(book[k] == q[k] for k in ("oop", "ip", "pot", "stack", "min_bet", "board")),
                f"{key} range differs from the public book")
    return group + "_" + "".join(board)


def totals(rows):
    counts = {k: sum(row[k] for row in rows) for k in ("bytes", "nodes", "hands", "edges", "actions", "rare")}
    spots = [s for row in rows for s in row["scoring"]]
    counts.update({k: sum(s[k] for s in spots) for k in ("eligible", "scoreable", "path_veto")})
    counts["unscored_nodes"] = sum(not s["scoreable"] for s in spots)
    return counts


def verify_generator(directory, name, data, result, fields, meta):
    if directory:
        require((directory / (name + ".flop")).read_bytes() == data and
                json.loads((directory / (name + ".json")).read_bytes()) == meta, f"{name} source files differ")
    require(meta["case"] == name and meta["sha256"] == sha256(data).hexdigest()
            and meta["nodes_sha256"] == fields["node_sha256"] and
            all(meta[k] == result[k] for k in ("backend", "iterations", "mean_gap_pct")),
            f"{name} differs from generated projection")
    # The build statistics predate the trainer's additional veto for a
    # particular hand with own path probability below 1e-4. Do not silently
    # count those as gradeable work in our independent report.
    score = meta["scoring"]
    require(score["board"] == result["nodes"][0]["board"]
            and score["eligible"] == sum(s["eligible"] for s in fields["scoring"])
            and score["scoreable"] == sum(s["scoreable"]+s["path_veto"] for s in fields["scoring"])
            and score["coverage_pct"] == round(100*score["scoreable"]/score["eligible"], 6)
            and score["default_pool"] == fields["build_pool"],
            f"{name} generation-time scoring mismatch")


def run(binary, directory, paired_directory=None, *, offline=False):
    vectors = Responses(ASSETS / "responses.bin")
    decisions, snapshots = Counter(), {}
    source = json.loads(ORIGINAL.read_bytes())
    original = original_index(directory) if directory else {}
    old, original_sha = asset_rows("flops.bin", "manifest.json", 40)
    pairs, pairs_sha = asset_rows("pairs.bin", "pairs.json", 80)
    release = json.loads(PAIRED_REPORT.read_bytes())
    reports = release["entries"]
    require(release["book"] == BOOK and release["boards"] == BOARDS and len(reports) == release["count"] == len(pairs)
            and release["sha256"] == pairs_sha == PAIRED_SHA
            and release["bytes"] == sum(len(chunk) for _, chunk in pairs)
            and release["index_sha256"] == sha256((ASSETS / "pairs.json").read_bytes()).hexdigest()
            and release["max_mean_gap_pct"] == max(r["mean_gap_pct"] for r in reports)
            and all(r["version"] == release["solver"] and r["binary_sha256"] == release["binary_sha256"]
                    for r in reports), "paired release provenance differs")
    require(original_sha == RAW_SHA and len(source) == len(old), "original pack differs from release")
    entries = [info for info, _ in old+pairs]
    require(len({e["entry"] for e in entries}) == len({e["line"] for e in entries}) == 120,
            "missing, repeated or unexpected exercises")
    flops = [[code[:2], code[2:4], code[4:]] for code in BOARDS]
    require(len(set(map(frozenset, flops))) == 40 and
            not set(map(frozenset, flops)).intersection(frozenset(e["board"]) for e, _ in old),
            "repeated flop or overlap with original release")
    expected = [(group, board) for group in ROUTES for board in flops]
    catalog = dict(enabled=True, entries=entries)
    rows, worst, reference = [], {}, {}
    ranges = {group: [] for group in ROUTES}
    normalized, raw, full = sha256(), sha256(), sha256()
    health, errors = {}, None
    server = nullcontext(None) if offline else local_server(binary, "--no-preflop-library", timeout=60)
    with server as c:
        if c is not None:
            health = api(c, "/api/health")
            require(not health.get("workstation"), "ordinary server expected")
            require(api(c, LIBRARY) == dict(enabled=False, entries=[]), "local library unexpectedly loaded")
            books = api(c, "/api/study/preflop_library", {})
            require(books["count"] == 0 and not books["entries"], "external preflop library loaded")
            require(api(c, PACK) == catalog, "catalog differs from the two manifests")
            errors = rejected(c, entries)
            api(c, LIBRARY + "/flop", select(entries[0]), 403)
            # The standalone binary ships the flop values only. A request
            # for the next street must not silently return the flop tree.
            for item in (entries[0], entries[-1]):
                card = next(s for s in ("Ac", "Ad", "Ah", "As") if s not in item["board"])
                api(c, PACK + "/view", dict(select(item), runout=[card]), 404)
                api(c, PACK + "/view", select(item), 422)
                api(c, PACK + "/view", dict(select(item), runout=[card], path="other.zip"), 422)
            for i, j in [(0, 40), (40, 80), (80, 40), (119, 0)]:
                api(c, PACK + "/flop", dict(select(entries[i]), line=entries[j]["line"]), 409)
                api(c, PACK + "/flop", dict(select(entries[i]), runout=["4c"]), 422)
                errors["409"] += 1
                errors["422"] += 1
        for i, (entry, data) in enumerate(old+pairs):
            key, request, result = json.loads(data)
            require(entry["entry"] == key and "save_checkpoint" not in request, "wrong record or checkpoint")
            doc = dict(request=dict(request, save_checkpoint=False), result=result)
            quality = vectors.take(data, result)
            snapshots[key] = quality
            if c is not None:
                response = api(c, PACK + "/flop", select(entry))
                require(response["result"].pop("flop_quality") == quality, "incorrect response projection")
                require(canonical(response) == canonical(doc), f"{key} HTTP payload differs from file")
                doc = response
            graded = assess(doc, quality)
            decisions.update(graded)
            legacy = i < len(old)
            fields = verify(entry, doc, worst, legacy=legacy)
            normalized_record = canonical([key, request, doc["result"]])
            full.update(normalized_record)
            if legacy:
                ref = source[i]
                name = ref["case"]
                require(entry == dict(ref["entry"], source="pack", spots=entry["spots"], bytes=entry["bytes"])
                        and 0 < entry["bytes"] < ref["entry"]["bytes"], "catalog metadata differs")
                require(fields["node_sha256"] == ref["flop_sha256"] == ref["after"][0]["sha256"],
                        f"{key} differs from the published full solve")
                require(all(request[k] == v for k, v in ref["saved_settings"].items()), "settings drift")
                normalized.update(normalized_record)
                if directory:
                    archive = (directory/(key+".flop")).read_bytes()
                    item = original[key]
                    require(item["info"] == ref["entry"] and
                            len(archive) == entry["bytes"] == item["flop"]["bytes"] and
                            sha256(archive).digest() == bytes(item["flop"]["sha256"]), f"{key} source mismatch")
                    require(normalized_record == canonical(json.loads(archive)), f"{key} payload mismatch")
                    raw.update(archive)
                for group in ROUTES:
                    if entry["line"] == route_line(group, request["board"]):
                        reference.setdefault(group, tree_signature(doc))
                        ranges[group].append(request)
            else:
                group, board = expected[i-len(old)]
                name = verify_pair(group, board, entry, doc, reference[group], c)
                ranges[group].append(request)
                require(normalized_record == data, f"{name} unexpected serialization")
                verify_generator(paired_directory, name, data, result, fields, reports[i-len(old)])
            rows.append(dict(case=name, entry=key, bytes=entry["bytes"], backend=result["backend"],
                             iterations=result["iterations"], mean_gap_pct=result["mean_gap_pct"], grading=graded, **fields))
        if c is not None:
            require(api(c, PACK) == catalog, "reading a flop changed the catalog")
        require(normalized.hexdigest() == CANONICAL_SHA, "original pack differs from release")
        if directory:
            require(raw.hexdigest() == RAW_SHA, "wrong v0.38 .flop bytes")

    # The workstation gets a new empty subdirectory under local_server's
    # temporary cwd. No request to the writable catalog may read the pack.
    if not offline:
        with local_server(binary, "--workstation", "--practice-library", "empty-library", timeout=60) as c:
            empty = dict(enabled=True, entries=[])
            require(api(c, LIBRARY) == empty and api(c, PACK) == catalog, "catalog isolation")
            for entry, data in (old[-1], pairs[0], pairs[-1]):
                selected = select(entry)
                api(c, LIBRARY + "/flop", selected, 404)
                key, q, result = json.loads(data)
                result["flop_quality"] = snapshots[key]
                require(api(c, PACK + "/flop", selected) == dict(request=dict(q, save_checkpoint=False),
                        result=result), "workstation override of the pack")
            require(api(c, LIBRARY) == empty, "pack read persisted a writable entry")

    vectors.done()
    legacy_totals, pair_totals = totals(rows[:40]), totals(rows[40:])
    previous = totals(rows)
    require(decisions["eligible"] == previous["eligible"] and
            decisions["previously_scoreable"] == previous["scoreable"] and
            decisions["checked_values"] == previous["actions"] and
            decisions["scoreable"] + decisions["comparison_only"] == decisions["eligible"], "grading totals")
    require(legacy_totals == dict(bytes=8295215, nodes=238, hands=39686, edges=198, actions=91394,
                                  rare=13, eligible=39673, scoreable=31898, path_veto=130, unscored_nodes=4),
            f"original coverage changed: {legacy_totals}")
    require(pair_totals["nodes"] == 560 and pair_totals["edges"] == 480, "missing paired decisions")
    require(all(len(requests) == 43 for requests in ranges.values()), "missing matching historical ranges")
    support = {group: verify_blockers(group, requests) for group, requests in ranges.items()}
    totals_now = dict(previous, scoreable=decisions["scoreable"], unscored_nodes=decisions["no_scored_hands"])
    return dict(version=health.get("version"), binary_sha256=None if offline else sha256(binary.read_bytes()).hexdigest(),
                cases=len(rows), totals=totals_now, grading=decisions, responses_sha256=ASSET_SHA,
                generation_totals=previous, max_abs=worst, rejected=errors,
                preflop_entries=None if offline else 0, disabled_local_status=None if offline else 403,
                empty_local_status=None if offline else 404, http_cases=0 if offline else len(rows),
                canonical_sha256=full.hexdigest(), original_files=len(original), legacy_totals=legacy_totals,
                legacy_canonical_sha256=normalized.hexdigest(), original_sha256=raw.hexdigest() if directory else None,
                paired=dict(cases=len(pairs), totals=pair_totals, sha256=pairs_sha,
                            six=totals(rows[40:80]), short=totals(rows[80:]),
                            unreachable=sum(r["unreachable"] for r in rows[40:]),
                            backend=Counter(r["backend"] for r in rows[40:]),
                            max_gap_pct=max(r["mean_gap_pct"] for r in rows[40:]),
                            book_checks=0 if offline else len(pairs), support=support,
                            compared_files=len(pairs) if paired_directory else 0), entries=rows)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--binary", type=Path,
                        default=Path(os.getenv("POKERLAB_BIN", "target/release/pokerlab")))
    parser.add_argument("--directory", type=Path, help="read-only v0.38 practice-library directory")
    parser.add_argument("--paired-directory", type=Path, help="read-only paired generator work directory")
    parser.add_argument("--offline", action="store_true", help="verify assets without HTTP or a server process")
    parser.add_argument("--report", type=Path)
    args = parser.parse_args()
    if args.report and any(path and args.report.resolve().is_relative_to(path.resolve())
                           for path in (args.directory, args.paired_directory, ASSETS)):
        parser.error("please save the report outside the input directories")
    report = run(args.binary, args.directory, args.paired_directory, offline=args.offline)
    if args.report:
        args.report.write_text(json.dumps(report, indent=2, allow_nan=False) + "\n", encoding="utf-8")
    print("PASS", "offline assets" if args.offline else "embedded flop pack", report["cases"], "cases,", report["totals"],
          "max error", max(report["max_abs"].values()), "original files", report["original_files"])
