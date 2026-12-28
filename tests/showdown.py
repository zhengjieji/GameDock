#!/usr/bin/env python3
"""Audit public all-in EV via HTTP. No Rust evaluators or room state used by the oracle."""
import argparse
from collections import Counter, defaultdict
from itertools import combinations, permutations
import json
from math import comb, fsum, isfinite
import os
from pathlib import Path
import sys
from time import perf_counter

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scripts"))
from build_practice_library import five, local_server, require  # noqa: E402

DECK = [r + s for r in "23456789TJQKA" for s in "cdhs"]
EXAMPLE = json.loads((ROOT / "sdk/examples/showdown.json").read_text(encoding="utf-8"))


def post(conn, q, expected=200):
    conn.request("POST", "/api/study/showdown", json.dumps(q), {"Content-Type": "application/json"})
    r = conn.getresponse()
    v = json.loads(r.read())
    require(r.status == expected, f"{q}: {r.status} {v}")
    return v


def oracle(q):
    """Deal ordered streets. Settle one chip at a time for unequal splits."""
    seats = q["seats"]
    n = len(seats)
    live = {i: s["cards"] for i, s in enumerate(seats) if s["cards"]}
    used = set(q["board"] + sum(live.values(), []))
    deck = [c for c in DECK if c not in used]
    remaining = 5 - len(q["board"])
    rows = [Counter() for _ in seats]
    pots, height, gross, fee = [], 0, 0, 0
    for level in sorted({seats[i]["paid"] for i in live}):
        layer = sum(max(0, min(level, s["paid"]) - height) for s in seats)
        gross += layer
        total_fee = min(q.get("rake_cap", 0), gross * q.get("rake_bps", 0) // 10000)
        pots.append(dict(gross=layer, rake=total_fee - fee, seats=[Counter() for _ in seats],
                         eligible=[i for i in live if seats[i]["paid"] >= level]))
        fee, height = total_fee, level
    next_cards = defaultdict(Counter)
    count = 0
    for extras in permutations(deck, remaining):
        count += 1
        board = q["board"] + list(extras)
        ranks = {i: max(map(five, combinations(board + hole, 5))) for i, hole in live.items()}
        prizes = Counter()
        won = set()
        for pot in pots:
            high = max(ranks[i] for i in pot["eligible"])
            winners = [i for i in pot["eligible"] if ranks[i] == high]
            winners.sort(key=lambda i: (i - q["button"] - 1) % n)
            net = pot["gross"] - pot["rake"]
            if net:
                won.update(winners)
            for j, i in enumerate(winners):
                award = len(range(j, net, len(winners)))
                row = pot["seats"][i]
                row["tie" if len(winners) > 1 else "win"] += 1
                row["share"] += 1 / len(winners)
                row["payout"] += award
                prizes[i] += award
        for i in range(n):
            rows[i]["cash"] += int(prizes[i] > 0)
            rows[i]["scoop"] += int(won == {i})
            rows[i]["payout"] += prizes[i]
            rows[i]["net"] += prizes[i] - seats[i]["paid"]
        if extras:
            next_cards[extras[0]].update(prizes)

    def avg(items, fields):
        return [{k: row[k] / count for k in fields.split()} for row in items]

    for p in pots:
        p["seats"] = avg(p["seats"], "win tie share payout")
    after = count // len(deck)
    nxt = [dict(card=c, boards=after, payouts=[v[i] / after for i in range(n)])
           for c, v in next_cards.items()]
    return dict(boards=comb(len(deck), remaining), pot=gross, rake=fee, pots=pots, next=nxt,
                seats=avg(rows, "payout net cash scoop")), count


def compare(actual, ref, stats, path=""):
    if isinstance(ref, dict):
        require(actual.keys() == ref.keys(), f"keys differ at {path}")
        for k in ref:
            compare(actual[k], ref[k], stats, path + "/" + str(k))
    elif isinstance(ref, list):
        require(len(actual) == len(ref), f"length differs at {path}")
        for j, want in enumerate(ref):
            compare(actual[j], want, stats, path + "/" + str(j))
    elif isinstance(ref, float):
        error = abs(actual - ref)
        require(isfinite(actual) and error < 1e-9, f"{path}: {actual} vs {ref}")
        stats["max_abs"] = max(stats["max_abs"], error)
        stats["values"] += 1
    else:
        require(actual == ref, f"{path}: {actual} vs {ref}")


def verify_tables(c):
    """Play real hands, with a covering shove on each street in turn."""
    def api(path, body=None, who=None):
        headers = {"Content-Type": "application/json"}
        if who:
            headers.update({"X-Room": who["room"], "X-Token": who["token"]})
        c.request("POST" if body is not None else "GET", "/api/" + path,
                  json.dumps(body) if body is not None else None, headers)
        r = c.getresponse()
        v = json.loads(r.read())
        require(r.status == 200, f"{path}: {r.status} {v}")
        return v

    checks = []
    for n, lock in [(2, 0), (3, 3), (6, 4), (9, 5)]:
        # With the first button at seat zero, seat one acts first postflop.
        stacks = [230 + 30*i for i in range(n)]
        stacks[1 if lock else 0] = 660
        host = api("create", dict(name="Dealer", capacity=n, bots=0, sb=5, bb=10, ante=2,
                                  buy_in=stacks[0], min_buy_in=20, max_buy_in=700,
                                  rake_bps=375, rake_cap=22))
        players = [host] + [api("join", dict(room=host["room"], name=f"P{i}", buy_in=stack))
                            for i, stack in enumerate(stacks[1:], 1)]
        game = api("command", dict(seq=api("state", who=host)["seq"], action="start"), host)
        jammed = False
        for _ in range(4*n+1):
            h = game["hand"]
            if h["street"] == "finished":
                break
            require("locked_board" not in h, "live lock")
            actor = h["seats"][h["actor"]]["roster_index"]
            who = players[actor]
            legal = api("state", who=who)["hand"]["legal"]
            if len(h["board"]) == lock and not jammed:
                action, jammed = "all_in", True
            elif jammed and actor == 0 and n > 3:
                action = "fold"
            else:
                action = "check" if legal["check"] else "call"
            game = api("command", dict(seq=game["seq"], action=action), who)
        require(h["street"] == "finished" and h["locked_board"] == lock, "incorrect lock")
        require(any(e["kind"] == "return" for e in h["events"]), "missing refund")
        for seat in players:
            replay = api("state", who=seat)["replay"]
            require(replay[-1]["locked_board"] == lock and
                    all("locked_board" not in f for f in replay[:-1]), "wrong replay projection")
        q = dict(button=h["button"], rake_bps=h["rake_bps"], rake_cap=h["rake_cap"],
                 seats=[dict(paid=s["paid"], cards=[] if s["state"] == "folded" else s["cards"])
                        for s in h["seats"]], board=h["board"])
        paid = post(c, q)
        require([s["payout"] for s in paid["seats"]] == h["payouts"] and
                paid["pot"] == h["pot"] and paid["rake"] == h["rake"], "final hand mismatch")
        before = post(c, dict(q, board=h["board"][:lock]))
        require(abs(fsum(s["net"] for s in before["seats"]) + h["rake"]) < 1e-9, "lost chips")
        checks.append(dict(players=n, locked_board=lock, boards=before["boards"], pots=len(paid["pots"])))
    return checks


def run(c):
    spec = json.loads((ROOT / "apps/arena-server/openapi.json").read_text(encoding="utf-8"))
    study = spec["paths"]["/study/{kind}"]["post"]
    ex = study["requestBody"]["content"]["application/json"]["examples"]["showdown"]["value"]
    require(ex == EXAMPLE, "examples disagree")
    base = dict(button=0, board=["Ac", "2h", "3s"], seats=[
        dict(paid=44, cards=["4s", "5s"]), dict(paid=44, cards=["As", "Ad"])])
    tied = dict(button=1, board=["Ah", "Kh", "Qh", "Jh", "Th"],
                seats=base["seats"] + [dict(paid=1, cards=[])])
    many = dict(button=6, board=["Jc", "Ts", "8s"], rake_bps=375, rake_cap=16, seats=[
        dict(paid=amount, cards=cards.split()) for amount, cards in zip(
            [21, 48, 70, 95, 71, 100, 110, 120, 120],
            ["Js Jh", "Qh 9h", "Qc Kc", "As Ah", "", "7s 6s", "5h 4s", "5d 4d", "8c 8h"])])
    cases = [EXAMPLE, base, many, tied, dict(tied, button=0),
             dict(many, board=many["board"] + ["9s"]),
             dict(tied, rake_bps=10000, rake_cap=1000),
             dict(base, board=["Ac", "2h", "3s", "4c", "5h"], rake_bps=375, rake_cap=2)]
    stats = dict(max_abs=0, values=0, ordered_deals=0, next_cards=0, cases=len(cases))
    for i, q in enumerate(cases):
        result = post(c, q)
        expected, count = oracle(q)
        stats["ordered_deals"] += count
        compare(result, expected, stats)
        if i == 0:
            stats["example"] = dict(request=q, **{k: v for k, v in result.items() if k != "next"})
        for entry in result["next"]:
            follow = post(c, dict(q, board=q["board"] + [entry["card"]]))
            compare([r["payout"] for r in follow["seats"]], entry["payouts"], stats)
            require(follow["boards"] == entry["boards"], "conditional count")
            stats["next_cards"] += 1
    invalid = [dict(base, **kw) for kw in [
        dict(board=["As", "4c", "5c"]), dict(board=["2s"]), dict(button=2),
        dict(rake_bps=100), dict(rake_bps=10001, rake_cap=10), dict(seats=base["seats"][:1]),
        dict(seats=[base["seats"][0], dict(paid=45, cards=["Kh", "Ks"])]),
        dict(seats=[base["seats"][0], dict(paid=44, cards=[])]),
        dict(seats=[dict(paid=2**52, cards=s["cards"]) for s in base["seats"]]),
        dict(room="ignored"), dict(seats=base["seats"] + [dict(paid=0, cards=[])] * 8)]]
    for q in invalid:
        post(c, q, 422)
    stats["rejected"] = len(invalid)
    stats["preflop"] = []
    for n in [2, 3, 6, 9]:
        q = dict(button=n - 1, board=[], seats=[
            dict(paid=100, cards=[DECK[i], DECK[51-i]]) for i in range(n)])
        start = perf_counter()
        r = post(c, q)
        ms = round(1000 * (perf_counter() - start), 3)
        require(not r["next"] and r["boards"] == comb(52 - 2*n, 5), "preflop boards")
        require(abs(fsum(s["net"] for s in r["seats"])) < 1e-8, "preflop net")
        moved = post(c, dict(q, seats=q["seats"][1:] + q["seats"][:1], button=n-2))
        require(r["seats"][1:] + r["seats"][:1] == moved["seats"], "rotated seats")
        stats["preflop"].append(dict(players=n, boards=r["boards"], single_http_ms=ms))
    stats["live_tables"] = verify_tables(c)
    return stats


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--binary", type=Path, default=Path(os.getenv("POKERLAB_BIN", "target/release/pokerlab")))
    parser.add_argument("--report", type=Path)
    args = parser.parse_args()
    with local_server(args.binary, timeout=60) as conn:
        results = run(conn)
    if args.report:
        args.report.write_text(json.dumps(results, indent=2, allow_nan=False) + "\n", encoding="utf-8")
    print("PASS independent showdown:", {k: v for k, v in results.items() if k != "example"})
