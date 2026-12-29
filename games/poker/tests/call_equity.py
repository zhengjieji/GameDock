#!/usr/bin/env python3
"""Check call/fold EV over HTTP using a Python ranker and independent river formulas."""
import argparse
from collections import Counter
from fractions import Fraction
from itertools import combinations, product
import json
from math import comb, isclose, log, prod, sqrt
import os
from pathlib import Path
from random import Random

from showdown import DECK, compare, five, local_server, require


def post(c, request, expected=200):
    c.request("POST", "/api/study/call-equity", json.dumps(request), {"Content-Type": "application/json"})
    reply = c.getresponse()
    result = json.loads(reply.read())
    require(reply.status == expected, f"{request}: HTTP {reply.status} {str(result)[:500]}")
    if expected == 200:
        require(result.pop("elapsed_ms") >= 0, "invalid elapsed time")
        require(result["model"] == request["model"] and result["seed"] == request.get("seed", 42),
                "model or seed mismatch")
    return result


def scenario(hole, board, paid, call, ranges, *, viewer=0, button=0, folded=(), bps=0, cap=0):
    table = dict(hole=[hole[:2], hole[2:]], board=board.split(), viewer=viewer,
                 button=button, call_add=call, rake_bps=bps, rake_cap=cap,
                 seats=[dict(paid=p, folded=i in folded) for i, p in enumerate(paid)])
    return dict(model="uniform", scenario=table, ranges=ranges)


def layers(s):
    """Sum occupied chip levels. A folded stack adds cash but cannot set eligibility."""
    hero = s["viewer"]
    paid = [seat["paid"] + (s["call_add"] if i == hero else 0) for i, seat in enumerate(s["seats"])]
    live = [i for i, seat in enumerate(s["seats"]) if not seat["folded"]]
    ceiling = sorted(paid)[-2]
    refund = max(paid) - ceiling
    paid = [min(p, ceiling) for p in paid]
    pots = []
    top = 0
    for level in sorted(set(paid)):
        eligible = [i for i in live if paid[i] >= level]
        if not pots or pots[-1]["eligible"] != eligible:
            pots.append(dict(gross=0, eligible=eligible))
        pots[-1]["gross"] += (level - top) * sum(p >= level for p in paid)
        top = level
    billed = gross = 0
    for pot in pots:
        gross += pot["gross"]
        total_fee = min(s["rake_cap"], gross * s["rake_bps"] // 10000)
        pot["rake"] = total_fee - billed
        billed = total_fee
    contestable = sum(p["gross"] - p["rake"] for p in pots if hero in p["eligible"])
    return pots, dict(viewer=hero, call_add=s["call_add"], refund=refund,
                      pot=gross, rake=billed, contestable=contestable)


def oracle(q, weights):
    """Weights use integer units. Condition on disjoint assignments just once."""
    s = q["scenario"]
    pots, answer = layers(s)
    hero, cost, net = answer["viewer"], answer["call_add"], answer["contestable"]
    seats = s["seats"]
    blocked = set(s["hole"] + s["board"])
    opponents = {}
    ranges = []
    for i, seat in enumerate(seats):
        if i == hero:
            source, count = "viewer", 1
        elif seat["folded"]:
            source, count = "uniform", comb(52 - len(blocked), 2)
        else:
            opponents[i] = [([h[:2], h[2:]], mass) for h, mass in weights[i].items()
                            if h[:2] not in blocked and h[2:] not in blocked]
            source, count = "custom", len(opponents[i])
        ranges.append(dict(source=source, combos=count, folded=seat["folded"]))
    counts = [Counter() for _ in pots]
    boards = total = 0
    for pairings in product(*opponents.values()):
        holes = {hero: s["hole"], **{i: item[0] for i, item in zip(opponents, pairings)}}
        used = set(s["board"] + sum(holes.values(), []))
        if len(used) != len(s["board"]) + 2 * len(holes):
            continue
        mass = prod(w for _, w in pairings)
        for rest in combinations([c for c in DECK if c not in used], 5 - len(s["board"])):
            board = s["board"] + list(rest)
            ranks = {i: max(map(five, combinations(cards + board, 5))) for i, cards in holes.items()}
            total += mass
            boards += 1
            for pot, tally in zip(pots, counts):
                best = max(ranks[i] for i in pot["eligible"])
                winners = [i for i in pot["eligible"] if ranks[i] == best]
                if hero not in winners:
                    continue
                winners.sort(key=lambda i: (i - s["button"] - 1) % len(seats))
                k = len(winners)
                tally["win" if k == 1 else "tie"] += mass
                tally["share"] += Fraction(mass, k)
                tally["payout"] += mass * len(range(winners.index(hero), pot["gross"] - pot["rake"], k))
    prizes = sum(t["payout"] for t in counts)
    for pot, tally in zip(pots, counts):
        pot.update({key: float(tally[key] / total) for key in ("win", "tie", "share", "payout")})
    delta = prizes - cost * total
    return dict(answer, method="exact", samples=0, seed=q.get("seed", 42), model=q["model"],
                boards=boards, pots=pots, ranges=ranges, payout=prizes / total,
                required_share=cost / net if net else None, received_share=prizes / (total * net) if net else None,
                call_ev=delta / total, fold_ev=0, se=0, margin95=0,
                verdict="call" if delta > 0 else "fold" if delta < 0 else "tie")


ROYAL = "As Ks Qs Js Ts"
EXAMPLES = Path(__file__).resolve().parents[1] / "sdk" / "examples"


def exact_cases():
    sdk = json.loads((EXAMPLES / "call-equity.json").read_text(encoding="utf-8"))
    weights = {a+b: 4 for rank in "K863" for a, b in combinations([rank+s for s in "cdhs"], 2)}
    weights.update({"Q"+s+"J"+s: 2 for s in "cdhs"})
    weights.update({"J"+s+"T"+s: 1 for s in "cdhs"})
    yield "sdk-weighted", sdk, {1: weights}
    # Block one explicit hand, retain a tiny positive factor, and refund a covering shove.
    yield "flop", scenario("QdQs", "Js 8h 4c", [35, 150], 65,
                           [None, "JcJh:.35 8s8d Ts9s:.8 Qd4d 4h4s:.000001"], bps=375, cap=6), {
        1: {"JcJh": 350000, "8s8d": 1000000, "Ts9s": 800000, "Qd4d": 1000000, "4h4s": 1}}
    # Matching a short caller cannot grant access to an opponent-only side pot.
    yield "turn", scenario("QdQh", "As Kh 7h 4d", [110, 20, 60, 220, 8], 70, [
        "AcKd:.25 AcKs JcTc:.125", None, "AcQc Kh2d Ts9s:.333333",
        "AcKs:1 JcTc:0.5 6h5h:0.25", None], viewer=1, button=4, folded=[4], bps=375, cap=13), {
        0: {"AcKd": 2, "AcKs": 8, "JcTc": 1}, 2: {"AcQc": 1000000, "Kh2d": 1000000, "Ts9s": 333333},
        3: {"AcKs": 4, "JcTc": 2, "6h5h": 1}}
    # Class weights apply per suit combination; an ace is blocked by the hero.
    combos = {a + b: 1 for rank in "KA" for a, b in combinations([rank + s for s in "cdhs"], 2)}
    combos.update({"A" + s + r + s: 3 for r in "TQ" for s in "cdhs"})
    yield "classes", scenario("Ac9s", "4c 3s 7h 6c 2d", [120, 210], 90,
                              [None, "KK+:0.125 ATs:.375 AQs:.375"]), {1: combos}
    # Moving the button moves the odd chip. The exact verdict changes from tie to call.
    for button in (0, 1):
        yield f"odd-{button}", scenario("2c3h", ROYAL, [0, 101, 1], 101,
                                       [None, "4c5h", None], folded=[2], button=button), {1: {"4c5h": 1}}
    yield "no-prize", scenario("2c3h", ROYAL, [31, 60], 29, [None, "4c5h"],
                               bps=10000, cap=120), {1: {"4c5h": 1}}
    # Only a one-in-a-million hand can change the sign of this EV.
    yield "rare", scenario("7s8s", "As Ks Qs Js 9s", [0, 101], 101,
                           [None, "2d3d Ts2h:.000001"]), {1: {"2d3d": 1000000, "Ts2h": 1}}


def river_checks(c):
    """Only the T of spades can improve the board. Hero wins 100 on a chop, 0 otherwise."""
    examples = []
    for n, cost, samples in [(3, 25, 32768), (4, 87, 32768), (5, 82, 32768),
                             (5, 25, 131072), (9, 87, 32768)]:
        q = scenario("2c3d", "As Ks Qs Js 9s", [100-cost] + [100]*(n-1), cost, [None]*n)
        # Of the 45 remaining cards, exactly 2*(n-1) belong to opponents.
        probability = 1 - 2*(n-1)/45
        count = prod(comb(45-2*k, 2) for k in range(n-1)) if n <= 4 else None
        examples.append((dict(q, samples=samples, seed=30301), probability, count))
    # The first two seats have four legal pairings of total mass 1.25.
    # Only (Ac4h,KcQc) leaves Ts in play. Among the remaining 41 cards,
    # four or six go to the other opponents. Resampling just the colliding seat
    # rather than the entire tuple yields a different answer.
    for extra in [2, 3]:
        q = scenario("2c3d", "As Ks Qs Js 9s", [85] + [100]*(2+extra), 15,
                     [None, "Ts8s:.25 Ac4h", "Ts3c Ac5h:.5 KcQc:.1"] + [None]*extra)
        count = 4*comb(41, 2)*comb(39, 2) if extra == 2 else None
        examples.append((dict(q, samples=131072, seed=1127), .1 / 1.25 * (41-2*extra)/41, count))
    summary = []
    for q, p, count in examples:
        n = len(q["ranges"])
        r = post(c, q)
        require(r == post(c, q), "fixed-seed replay differs")
        prize, se = r["payout"], r["se"]
        table = r["pots"][0]
        require(table["win"] == 0 and abs(table["tie"] - prize/100) < 1e-11 and
                abs(table["share"] - prize/(100*n)) < 1e-11 and abs(table["payout"]-prize) < 1e-10,
                "river probabilities mismatch")
        require(abs(r["call_ev"] - (prize - q["scenario"]["call_add"])) < 1e-10, "incorrect call EV")
        if count is not None:
            require(r["method"] == "exact" and r["boards"] == count
                    and abs(prize - 100*p) < 1e-9 and r["margin95"] == se == 0, "river enumeration")
        else:
            k = q["samples"]
            require(r["method"] == "sampled" and r["boards"] == r["samples"] == k, "wrong sample budget")
            require(isclose(se, sqrt(prize*(100-prize)/(k-1)), abs_tol=1e-9), "sample standard error")
            require(abs(prize - 100*p) < 6*se, f"sample bias {n}: {prize} vs {100*p}")
            margin = r["margin95"]
            require(isclose(margin, 100*n*sqrt(log(40)/(2*k)), abs_tol=1e-10), "uncertainty radius")
            expected = "uncertain" if abs(r["call_ev"]) <= margin else "call" if r["call_ev"] > 0 else "fold"
            require(r["verdict"] == expected, "weak evidence treated as a settled answer")
        summary.append(dict(players=n, method=r["method"], boards=r["boards"], expected_payout=100*p,
                            actual_payout=prize, se=se, margin95=r["margin95"], verdict=r["verdict"]))
    return summary


def tiny_remaining_mass(c):
    # Force the last range's entire high-weight part to collide with seat 1.
    # The only two surviving combinations carry identical tiny weights. A
    # cancellation in subtracting blocker masses can reverse the decision.
    blocked = "As Ks Qs Js 9s 2c 3d 7s 8d".split()
    dead = [a+b for a in ("7s", "8d") for b in DECK if b not in blocked]
    outcomes = []
    for k in (62, 70):
        large = " ".join(dead[:k]) + " "
        rows = [None, "8d7s"] + [large + v for v in ["4s5d", "4h5h", "3h2h", "Ts6d:.000001 3s5c:.000001"]]
        r = post(c, scenario("2c3d", "As Ks Qs Js 9s", [50] + [100]*5, 50, rows))
        require(r["method"] == "exact" and r["boards"] == 2 and r["verdict"] == "tie"
                and abs(r["call_ev"]) < 1e-10 and abs(r["pots"][0]["tie"] - .5) < 1e-12,
                f"tiny equal masses after card removal: {k}, {r['call_ev']}, {r['verdict']}")
        outcomes.append(dict(blocked_per_range=k, call_ev=r["call_ev"], verdict=r["verdict"]))
    return outcomes


def sdk_review(c):
    q = json.loads((EXAMPLES / "call-review.json").read_text(encoding="utf-8"))
    p = q["position"]
    board, hole = p["board"], p["hole"]
    live = [card for card in DECK if card not in board + hole]
    # River + two opposing cards determine the same seven-card opponent
    # rank whichever of the three is the river. Rank each triple only once.
    ranks = {r: max(map(five, combinations(board + hole + [r], 5))) for r in live}
    wins = ties = 0
    for three in combinations(live, 3):
        other = max(map(five, combinations(board + list(three), 5)))
        for r in three:
            wins += ranks[r] > other
            ties += ranks[r] == other
    count = 3 * comb(len(live), 3)
    uniform = post(c, dict(q, model="uniform"))
    fitted = post(c, q)
    require(count == 45540 and all(r["method"] == "exact" and r["boards"] == count
            and r["call_add"] == 213 and r["contestable"] == 746 for r in (uniform, fitted)),
            "SDK turn replay geometry")
    require(abs(uniform["call_ev"] - (746 * (wins + ties/2) / count - 213)) < 1e-9,
            "uniform turn replay EV")
    require(uniform["verdict"] == "call" and fitted["verdict"] == "fold"
            and fitted["ranges"][1]["source"] == "conditioned_v2", "V2 model not applied")
    override = post(c, dict(q, ranges=[None, "*"]))
    require(override["ranges"][1]["source"] == "custom" and override["pots"] == uniform["pots"],
            "manual override retained historical factors")
    return dict(boards=count, wins=wins, ties=ties, uniform_ev=uniform["call_ev"], fitted_ev=fitted["call_ev"])


def short_blind(c):
    # After a 36 ante, the BB can post just four. BTN calls all-in for four.
    # The only remaining stack is the SB, already covering both opponents.
    p = dict(button=0, viewer=0, board=[], hole=["As", "Ks"], stacks=[40, 120, 40],
             sb=10, bb=20, ante=36, rake_bps=0, rake_cap=0, history=[])
    q = dict(position=p, model="conditioned_v2", ranges=[None, "AdKd", "AhKh"])
    r = post(c, q)
    # Every player has AK suited. Exchanging suits maps winners bijectively,
    # and 120 splits evenly when two or all three players tie.
    require(r["method"] == "exact" and r["boards"] == comb(46, 5) and r["call_add"] == 4
            and r["refund"] == 6 and r["pot"] == r["contestable"] == 120
            and abs(r["call_ev"] - 36) < 1e-9, "short blind closing call")
    # BTN can match the posted ten exactly. Both players have half of the
    # 12-chip side pot in expectation. A single chip more reopens action.
    edge = post(c, dict(q, position=dict(p, stacks=[46, 120, 40])))
    require(edge["method"] == "exact" and edge["boards"] == r["boards"] and edge["call_add"] == 10
            and edge["refund"] == 0 and edge["pot"] == edge["contestable"] == 132
            and [pot["gross"] for pot in edge["pots"]] == [120, 12]
            and abs(edge["call_ev"] - 36) < 1e-9, "exact short blind match")
    post(c, dict(q, position=dict(p, stacks=[47, 120, 40])), 422)
    return [{k: s[k] for k in ["boards", "call_add", "refund", "pot", "call_ev"]} for s in (r, edge)]


def replay_checks(c):
    history = [dict(seat=i, street=street, action=action, to=amount) for i, street, action, amount in [
        (0, "preflop", "fold", 0), (1, "preflop", "raise_to", 6), (2, "preflop", "call", 0),
        (1, "flop", "check", 0), (2, "flop", "check", 0), (1, "turn", "check", 0),
        (2, "turn", "check", 0), (1, "river", "all_in", 0)]]
    position = dict(button=0, viewer=2, board=ROYAL.split(), hole=["2c", "3d"], stacks=[100, 150, 80],
                    sb=1, bb=2, ante=0, rake_bps=0, rake_cap=0, history=history)
    q = dict(position=position, model="conditioned_v2", ranges=[None]*3)
    for model in ["uniform", "conditioned_v2"]:
        r = post(c, dict(q, model=model))
        require(r["method"] == "exact" and r["call_add"] == 74 and r["refund"] == 70 and
                r["pot"] == r["contestable"] == 160 and abs(r["call_ev"] - 6) < 1e-9, "replay accounting")
        require([a["source"] for a in r["ranges"]] == [model, model, "viewer"] and
                r["ranges"][0]["folded"], "missing folded factor")
    # This preflop call does not close betting, as the big blind can still act.
    invalid = dict(position, history=history[:1], viewer=1, board=[])
    post(c, dict(q, position=invalid), 422)
    post(c, dict(q, position=dict(position, history=history[:-1])), 422)
    post(c, dict(q, position=dict(position, other_hole=["3h", "7s"])), 422)
    post(c, dict(q, position=dict(position, history=history[:-1] + [dict(history[-1], street="turn")])), 422)
    return 4


def random_rivers(c):
    """Compare varied side pots, seat orders and colliding exact holdings."""
    stats = dict(seed=336441, cases=140, boards=0, values=0, max_abs=0.)
    rng = Random(stats["seed"])
    for j in range(stats["cases"]):
        n = rng.randint(2, 9)
        viewer, bettor = rng.sample(range(n), 2)
        button = rng.randrange(n)
        top = rng.randint(2, 5000)
        paid = [rng.randint(1, top) for _ in range(n)]
        paid[bettor] = top
        paid[viewer] = rng.randrange(top)
        cost = rng.randint(1, top - paid[viewer])
        folded = [i for i in range(n) if i not in (bettor, viewer) and rng.random() < .3]
        deck = rng.sample(DECK, 52)
        board, hole, rest = deck[:5], deck[5:7], deck[7:]
        weights, ranges = {}, [None]*n
        for i in range(n):
            if i == viewer or i in folded:
                continue
            # The first option for each seat guarantees a legal joint assignment.
            options = {tuple(sorted(rest[2*i:2*i+2])), tuple(sorted(rng.sample(rest, 2)))}
            weights[i] = {"".join(pair): rng.choice([1, 500000, 333333, 999999, 1000000])
                          for pair in sorted(options)}
            ranges[i] = " ".join(f"{pair}:{v/1000000:.6f}" for pair, v in weights[i].items())
        q = scenario("".join(hole), " ".join(board), paid, cost, ranges,
                     viewer=viewer, button=button, folded=folded,
                     bps=rng.randint(1, 10000), cap=rng.randint(1, 6000))
        want = oracle(q, weights)
        stats["boards"] += want["boards"]
        compare(post(c, q), want, stats, f"river-{j}")
    return stats


def run(c):
    stats = dict(max_abs=0., values=0, cases=[])
    for name, q, weights in exact_cases():
        want = oracle(q, weights)
        response = post(c, q)
        compare(response, want, stats, name)
        stats["cases"].append(dict(case=name, boards=want["boards"], call_ev=want["call_ev"],
                                   pot=want["pot"], refund=want["refund"], verdict=want["verdict"]))
    stats["river"] = river_checks(c)
    stats["sdk_review"] = sdk_review(c)
    stats["short_blind"] = short_blind(c)
    stats["tiny_remaining"] = tiny_remaining_mass(c)
    stats["random_rivers"] = random_rivers(c)
    # Swapping diamonds and spades preserves the deck and swaps the two players.
    pre = post(c, scenario("AdKd", "", [38, 100], 62, [None, "AsKs"]))
    require(pre["method"] == "exact" and pre["boards"] == comb(48, 5)
            and pre["call_ev"] == 38 and pre["received_share"] == .5, "preflop symmetry")
    stats["preflop"] = dict(boards=pre["boards"], call_ev=pre["call_ev"])
    # A flopped royal cannot be outdrawn. Count every ordered pair of
    # opponent holdings and each unordered turn/river once.
    nuts = post(c, scenario("AsKs", "Qs Js Ts", [40, 100, 100], 60, [None]*3))
    totals = comb(47, 2) * comb(45, 2) * comb(43, 2)
    require(nuts["method"] == "exact" and nuts["boards"] == totals and
            abs(nuts["call_ev"] - 240) < 1e-9 and nuts["verdict"] == "call", "flop integration")
    stats["three_way_flop"] = dict(boards=totals, call_ev=nuts["call_ev"])
    q = scenario("2c3d", ROYAL, [10, 100, 100], 90, [None, "AcKd", "4d4h"])
    bad = [dict(q, ranges=[None, "AcKd AcKh", "AcQc AcQh"]), dict(q, model="conditioned_v2"),
           dict(q, ranges=[None, "3d8s", None]), dict(q, ranges=[None, "KK KdKh", None]),
           dict(q, ranges=["AA", None, None]), dict(q, ranges=[]), dict(q, seed=2**53),
           dict(q, samples=1), dict(q, scenario=dict(q["scenario"], call_add=91)),
           dict(q, scenario=dict(q["scenario"], board=["2c", "3h", "4h"]))]
    for request in bad:
        post(c, request, 422)
    stats["rejected"] = len(bad) + replay_checks(c) + 1  # plus the open short-blind action
    return stats


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--binary", type=Path, default=Path(os.getenv("POKERLAB_BIN", "target/release/pokerlab")))
    parser.add_argument("--report", type=Path)
    args = parser.parse_args()
    with local_server(args.binary, timeout=60) as conn:
        report = run(conn)
    if args.report:
        args.report.write_text(json.dumps(report, indent=2, allow_nan=False) + "\n", encoding="utf-8")
    print("PASS independent call equity:", len(report["cases"]), "exact cases,", report["values"],
          "values, max error", report["max_abs"], "and", len(report["river"]), "closed-form rivers")
