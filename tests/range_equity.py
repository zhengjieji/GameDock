#!/usr/bin/env python3
"""Exact heads-up range equities over HTTP, independent of the Rust solver.

Small cases explicitly permute the turn and river. --full also counts every
legal pair of live hands on every final board using Python integer bit sets.
"""
import argparse
from collections import defaultdict
from fractions import Fraction
from functools import lru_cache
from hashlib import sha256
from itertools import combinations, permutations, product
import json
from math import comb, factorial, fsum, isfinite, lcm
import os
from pathlib import Path
from time import perf_counter

from showdown import DECK, five, local_server, require

SIDES = ("oop", "ip")


def post(conn, request, status=200):
    body = json.dumps(request, separators=(",", ":"), allow_nan=False)
    conn.request("POST", "/api/study/range-equity", body, {"Content-Type": "application/json"})
    response = conn.getresponse()
    raw = response.read()
    require(response.status == status, f"{body[:130]}: HTTP {response.status} {raw[:256]!r}")
    # Typed Axum request decoding can reject a field before entering the
    # handler. Semantic checks inside the study queue return a JSON error.
    if status == 422 and response.headers.get_content_type() == "text/plain":
        require(raw.strip(), "expected validation detail")
        return
    require(response.headers.get_content_type() == "application/json", "expected JSON")
    result = json.loads(raw)
    if status == 422:
        require(isinstance(result, dict) and result.get("error"), "expected error detail")
    return result


def label(row):
    return row if isinstance(row, str) else row["combo"]


def holes(row):
    h = label(row)
    return h[:2], h[2:]


def masses(rows):
    """Convert decimal JSON weights to proportional integers before multiplying."""
    weights = [Fraction(1) if isinstance(r, str) else Fraction(str(r["weight"])) for r in rows]
    scale = lcm(*(w.denominator for w in weights))
    return [int(w*scale) for w in weights]


def ranker(board):
    # For a fixed flop there are only C(49,4) different sets of seven cards.
    # No need to know which two extra cards were held and which were dealt.
    @lru_cache(maxsize=None)
    def score(extras):
        return max(map(five, combinations(tuple(board) + extras, 5)))

    return score


def outcome(d, win, tie):
    if not d:
        return dict(equity=None, win=None, tie=None)
    return dict(equity=(2*win+tie)/(2*d), win=win/d, tie=tie/d)


def pack(q, pairs, totals, seen):
    """Each accumulator stores integer deal weight, wins and ties in that order."""
    result = dict(board=q["board"], pairs=pairs, runouts=comb(48-len(q["board"]), 5-len(q["board"])))
    for side in SIDES:
        rows = totals[side]
        all_w, win, tie = map(sum, zip(*rows))
        result[side] = dict(**outcome(all_w, win, tie), combos=[
            dict(combo=label(h), reach=d/all_w, **outcome(d, w, t))
            for h, (d, w, t) in zip(q[side], rows, strict=True)])
    next_mass = sum(x[0] for x in seen.values())
    result["next"] = []
    for card in DECK:
        if card in seen:
            d, w, t = seen[card]
            result["next"].append(dict(card=card, probability=d/next_mass,
                                       oop=(2*w+t)/(2*d), ip=(2*(d-w)-t)/(2*d)))
    return result


def oracle(q):
    board = q["board"]
    rank = ranker(board)
    k = 5-len(board)
    weights = {s: masses(q[s]) for s in SIDES}
    totals = {s: [[0, 0, 0] for _ in q[s]] for s in SIDES}
    seen = defaultdict(lambda: [0, 0, 0])
    pairs = 0
    for (i, left), (j, right) in product(enumerate(q["oop"]), enumerate(q["ip"])):
        a, b = holes(left), holes(right)
        used = set(board).union(a, b)
        if len(used) != len(board)+4:
            continue
        pairs += 1
        mass = weights["oop"][i]*weights["ip"][j]
        deck = [c for c in DECK if c not in used]
        for extra in permutations(deck, k):
            x = rank(tuple(sorted(a + extra)))
            y = rank(tuple(sorted(b + extra)))
            for target, won in ((totals["oop"][i], x > y), (totals["ip"][j], y > x)):
                target[0] += mass
                target[1] += mass*won
                target[2] += mass*(x == y)
            if extra:
                bucket = seen[extra[0]]
                bucket[0] += mass
                bucket[1] += mass*(x > y)
                bucket[2] += mass*(x == y)
    rank.cache_clear()
    return pack(q, pairs, totals, seen)


def full_ranges():
    board = ["Kd", "8h", "7d"]
    live = [c for c in DECK if c not in board]
    hands = [a+b for a, b in combinations(live, 2)]
    return dict(board=board, oop=hands, ip=[h[2:]+h[:2] for h in reversed(hands)])


def full_oracle(q):
    """Exact uniform all-vs-all check, including every individual hand's values.

    For each final board, a bit represents one possible IP holding. Intersect
    weaker/tied masks with a specific hero hand's legal IP mask. Popcount
    then counts opponents directly without subtracting blocker weights.
    """
    board = q["board"]
    rank = ranker(board)
    live = [c for c in DECK if c not in board]
    hands = list(combinations(live, 2))
    require(len(hands) == 1176 and q == full_ranges(), "requires every hand once per side")
    blocked = defaultdict(int)
    for i, (a, b) in enumerate(hands):
        blocked[a] |= 1 << i
        blocked[b] |= 1 << i
    legal = [((1 << len(hands))-1) ^ (blocked[a] | blocked[b]) for a, b in hands]
    pairs = sum(bits.bit_count() for bits in legal)
    rows = [[0, 0, 0] for _ in hands]
    seen = defaultdict(lambda: [0, 0, 0])
    for final, available in zip(hands, legal, strict=True):
        groups = defaultdict(list)
        for i, hand in enumerate(hands):
            if available & (1 << i):
                groups[rank(tuple(sorted(final + hand)))].append(i)
        weaker = 0
        d = w = t = 0
        for value in sorted(groups):
            equal = sum(1 << i for i in groups[value])
            for i in groups[value]:
                opponents = available & legal[i]
                count = opponents.bit_count()
                wins = (opponents & weaker).bit_count()
                ties = (opponents & equal).bit_count()
                rows[i][0] += count
                rows[i][1] += wins
                rows[i][2] += ties
                d += count
                w += wins
                t += ties
            weaker |= equal
        # Each unordered completion occurs in exactly two turn/river orders.
        require(d == 1081*990 and 2*w+t == d, "full board count or hand exchange")
        for c in final:
            seen[c][0] += d
            seen[c][1] += w
            seen[c][2] += t
    require(rank.cache_info().misses == comb(49, 4), "seven-card coverage")
    rank.cache_clear()
    require(pairs == 1271256 and all(r[0] == 1081*990 for r in rows), "full deal count")
    return pack(q, pairs, dict(oop=rows, ip=rows[::-1]), seen)


def compare(got, want, stats, where):
    if isinstance(want, dict):
        require(isinstance(got, dict) and got.keys() == want.keys(), f"wrong keys at {where}")
        for key in want:
            compare(got[key], want[key], stats, f"{where}.{key}")
    elif isinstance(want, list):
        require(isinstance(got, list) and len(got) == len(want), f"wrong length at {where}")
        for i, value in enumerate(want):
            compare(got[i], value, stats, f"{where}[{i}]")
    elif isinstance(want, float):
        require(type(got) in (int, float) and isfinite(got) and 0 <= got <= 1 + 1e-12,
                f"invalid probability {where}: {got}")
        error = abs(got-want)
        require(error < 1e-9, f"{where}: {got} != {want}")
        if 0 < want < 1e-8:
            require(error/want < 1e-7, f"tiny probability lost at {where}: {got} != {want}")
            stats["tiny_values"] += 1
        stats["max_abs"] = max(stats["max_abs"], error)
        stats["values"] += 1
    else:
        require(type(got) is type(want) and got == want, f"{where}: {got} != {want}")


def laws(r, stats):
    compare(r["oop"]["equity"] + r["ip"]["equity"], 1., stats, "complement")
    compare(r["oop"]["tie"], r["ip"]["tie"], stats, "tie symmetry")
    if r["next"]:
        compare(fsum(x["probability"] for x in r["next"]), 1., stats, "next mass")
    for side in SIDES:
        rows = r[side]["combos"]
        compare(fsum(x["reach"] for x in rows), 1., stats, "hand mass")
        for field in ("win", "tie", "equity"):
            avg = fsum(x["reach"]*x[field] for x in rows if x["reach"])
            compare(avg, r[side][field], stats, f"hand average {side}.{field}")
        if r["next"]:
            avg = fsum(x["probability"]*x[side] for x in r["next"])
            compare(avg, r[side]["equity"], stats, f"next average {side}")


def weighted(combo, weight):
    return dict(combo=combo, weight=weight)


def examples():
    # A sole remaining opponent, with wheel and paired-board runouts.
    yield "wheel", dict(board="Ac 2h 3s".split(), oop=["4s5s"], ip=["AsAd"])
    yield "overlap", dict(board="Kd 8h 7d".split(),
                          oop=["Qc7h", weighted("TsTh", .125), weighted("AdQs", .45)],
                          ip=[weighted("KhQs", .375), "8s8d", "ThTs", "AcJs"])
    # AsAd conflicts with every IP hand, and AsAc with every OOP hand.
    turn = "Kh 9s 4c 2d".split()
    yield "only_pair", dict(board=turn, oop=["AsAd", "AcJs"], ip=["AsAc", "AdTc"])
    yield "thin", dict(board=turn, oop=["AsAd", "JsJd"], ip=["AsKs", weighted("QcQd", 1e-15)])
    # Both top-weight hands collide. The probability of the next As is
    # tiny but representable even though its unnormalized mass is 1e-400.
    yield "tiny_joint", dict(board=turn, oop=["AsAd", weighted("QhQd", 1e-200)],
                             ip=["AsKs", weighted("JsJd", 1e-200)])
    for name, scale in [("unit", 1.), ("scaled_down", 1e-200), ("scaled_up", 1e200)]:
        yield name, dict(board=turn,
                         oop=[weighted("JcAs", scale), weighted("9c9d", .5*scale)],
                         ip=[weighted("AdJd", .25*scale), weighted("TdAs", scale)])
    yield "chop", dict(board="As Ks Qs Js Ts".split(), oop=["KdAd", "4h2c"],
                       ip=["Qh6d", weighted("2cKc", .0625)])
    yield "mixed_river", dict(board="3d 4d 5s 6c 7h".split(), oop=["2dAc", "8s2c", "9c8d"],
                              ip=[weighted("8s9h", .25), "9c8c", "ThTd", "2cAs"])


def invalid():
    base = dict(board="Kh 9s 4c 2d".split(), oop=["AsAd"], ip=["QsQh"])
    for name, updates in [
        ("preflop", dict(board=[])), ("short_board", dict(board=["3c", "Ad"])),
        ("long_board", dict(board="Ks Js 2c 3h Td Tc".split())),
        ("repeated_board", dict(board=["2d", "3c", "2d"])),
        ("bad_card", dict(board=["2d", "3c", "Xh"])),
        ("board_blocker", dict(oop=["9sQc"])), ("one_card_twice", dict(ip=["AcAc"])),
        ("reversed_duplicate", dict(oop=["AsAd", weighted("AdAs", .5)])),
        ("bad_suit", dict(ip=["QxQh"])), ("bad_label", dict(ip=["AKs"])),
        ("no_pairs", dict(ip=["AsAc", "AdAc"])), ("empty_oop", dict(oop=[])),
        ("empty_ip", dict(ip=[])), ("zero", dict(oop=[weighted("AsAd", 0)])),
        ("negative", dict(ip=[weighted("AsAd", -1)])),
        ("null", dict(ip=[weighted("KsTd", None)])),
        ("string", dict(ip=[weighted("KsTd", "0.5")])),
        ("boolean", dict(oop=[weighted("TdKs", True)])),
        ("missing_weight", dict(oop=[dict(combo="AsAd")])),
        ("unknown_combo_field", dict(oop=[dict(combo="AsAd", weight=1., reach=.8)])),
        ("unknown_field", dict(stacks=[100, 100])),
        ("unrepresentable", dict(oop=[weighted("AsAd", 1e-200), weighted("JdJh", 1e200)])),
    ]:
        yield name, dict(base, **updates)
    yield "missing_ip", dict(board=base["board"], oop=base["oop"])


def projection(conn, q, row, stats):
    card = row["card"]
    follow = {s: [entry for entry in q[s] if card not in holes(entry)] for s in SIDES}
    reply = post(conn, dict(board=q["board"] + [card], **follow))
    for side in SIDES:
        compare(reply[side]["equity"], row[side], stats, f"redeal {card} {side}")


def run(conn, full):
    stats = dict(values=0, tiny_values=0, max_abs=0., redeals=0)
    cases = []
    requests = list(examples())
    if full:
        requests.append(("all_live_flop", full_ranges()))
    for name, q in requests:
        broad = name == "all_live_flop"
        start = perf_counter()
        actual = post(conn, q)
        http_ms = round((perf_counter()-start)*1000, 3)
        expected = full_oracle(q) if broad else oracle(q)
        compare(actual, expected, stats, name)
        laws(actual, stats)
        if name == "unit":
            unit = actual
            # Direct checks against hand-calculated equities.
            compare(unit["oop"]["equity"], 6/7, stats, "example equity")
            compare(unit["oop"]["tie"], 2/7, stats, "example tie")
            compare(unit["oop"]["combos"][0]["reach"], 2/7, stats, "example AJ")
            ace = next(x for x in unit["next"] if x["card"] == "As")
            compare(ace, dict(card="As", probability=1/308, oop=1., ip=0.), stats, "example river")
        if name in ("scaled_down", "scaled_up"):
            compare(actual, unit, stats, "scale invariance")
        if name == "overlap":
            explicit = {s: [weighted(x, 1.) if isinstance(x, str) else x for x in q[s]] for s in SIDES}
            compare(post(conn, dict(board=q["board"], **explicit)), expected, stats, "weighted labels")
            # Also check a seat swap, keeping the original labels and row ordering.
            swap = dict(board=q["board"], oop=q["ip"], ip=q["oop"])
            compare(post(conn, swap), oracle(swap), stats, "swapped")
        if name in ("overlap", "thin", "tiny_joint"):
            for row in actual["next"]:
                projection(conn, q, row, stats)
                stats["redeals"] += 1
        count = expected["pairs"]*expected["runouts"]
        brief = {s: {k: actual[s][k] for k in ("equity", "win", "tie")} for s in SIDES}
        brief["combos"] = {s: len(q[s]) for s in SIDES}
        brief["unreachable"] = sum(r["reach"] == 0 for s in SIDES for r in actual[s]["combos"])
        brief["next_count"] = len(actual["next"])
        if actual["next"]:
            brief["least_likely"] = min(actual["next"], key=lambda x: x["probability"])
            brief["most_likely"] = max(actual["next"], key=lambda x: x["probability"])
        cases.append(dict(case=name, request=q if not broad else "full_ranges()",
                          pairs=actual["pairs"], runouts=actual["runouts"], deals=count,
                          ordered_deals=count*factorial(5-len(q["board"])), http_ms=http_ms, **brief))
    rejected = []
    for name, q in invalid():
        post(conn, q, 422)
        rejected.append(name)
    return dict(**stats, cases=cases, rejected=rejected, full=full,
                deals=sum(x["deals"] for x in cases))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--binary", type=Path,
                        default=Path(os.getenv("POKERLAB_BIN", "target/release/pokerlab")))
    parser.add_argument("--report", type=Path)
    parser.add_argument("--full", action="store_true", help="include 1176 x 1176 uniform flop ranges")
    args = parser.parse_args()
    with local_server(args.binary, timeout=60) as conn:
        result = run(conn, args.full)
    result["binary_sha256"] = sha256(args.binary.read_bytes()).hexdigest()
    if args.report:
        args.report.write_text(json.dumps(result, indent=2, allow_nan=False) + "\n", encoding="utf-8")
    print("PASS independent range equity:", len(result["cases"]), "cases,", result["deals"],
          "deals,", result["values"], "values, max error", result["max_abs"],
          "and", len(result["rejected"]), "rejected requests")
