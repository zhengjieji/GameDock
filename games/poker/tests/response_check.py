"""HTTP acceptance and paired sensitivity audit for postflop hand review.

python -B tests/response_check.py --binary path/to/pokerlab [--report out.json]

The sample counts are fixed. No timing-based cutoff is accepted as a
statistical result. Only artificial hands on a fresh loopback server are used.
"""
import argparse
from contextlib import contextmanager
import hashlib
import http.client
import json
import math
import os
from pathlib import Path
import platform
from statistics import stdev
import subprocess
from urllib.parse import urlsplit


RULES = ("base", "price", "guarded")
REACTIONS = ("none", "check", "fold", "call", "raise")
ROYAL = ["Qs", "Js", "Ts", "2h", "3c"]
FIELD = ["6s", "Tc", "9d", "3c", "8h"]
MATRICES = ("difference_se", "difference_loo")


def check(condition, why):
    if not condition:
        raise AssertionError(why)


def near(a, b):
    check(math.isclose(a, b, rel_tol=1e-10, abs_tol=1e-9), f"{a} != {b}")


@contextmanager
def server(exe):
    env = {k: v for k, v in os.environ.items() if not k.startswith("POKERLAB_")}
    with subprocess.Popen([str(exe), "--bind", "127.0.0.1:0"], env=env, text=True,
                          creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
                          stdout=subprocess.PIPE) as process:
        try:
            addr = urlsplit(process.stdout.readline().split()[1])
            check(addr.hostname == "127.0.0.1" and addr.port, "expected loopback server")
            yield addr.port
        finally:
            process.terminate()


def post(port, q, expected=(200,)):
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=8)
    try:
        conn.request("POST", "/api/study/review", json.dumps(q), {"Content-Type": "application/json"})
        resp = conn.getresponse()
        body = resp.read()
        check(resp.status in expected, f"HTTP {resp.status}: {body[:240]!r} for {q}")
        if resp.status != 200:
            return resp.status
        return json.loads(body)
    finally:
        conn.close()


def move(seat, action, to=0, street="preflop"):
    return dict(seat=seat, action=action, to=to, street=street)


def query(stacks, viewer, board, history, **extra):
    q = dict(stacks=stacks, viewer=viewer, board=board, history=history, hole=["As", "Ks"],
             button=0, sb=2, bb=5, ante=0, rake_bps=0, rake_cap=0, include_to=[],
             budget_ms=2000, max_samples=128, seed=45193)
    return dict(q, **extra)


def checked(stacks, board, **extra):
    """All players limp. Postflop action checks to the button."""
    n = len(stacks)
    pre = [(i + 3) % n for i in range(n)] if n > 2 else [0, 1]
    line = [move(i, "check" if i == pre[-1] else "call") for i in pre]
    for length, street in enumerate(("flop", "turn", "river"), 3):
        if length <= len(board):
            line += [move(i % n, "check", street=street)
                     for i in range(1, n + int(length < len(board)))]
    return query(stacks, 0, board, line, **extra)


def multiway():
    # Seat 1 has put in 8 before the flop and shoved its remaining 22.
    history = [move(3, "raise_to", 7), move(0, "call"), move(1, "call"), move(2, "call"),
               move(1, "raise_to", 22, "flop"), move(2, "call", street="flop")]
    return query([200, 30, 180, 150], 3, FIELD[:3], history, sb=1, bb=2, ante=1,
                 hole=["Jd", "As"], rake_bps=500, rake_cap=6, seed=1718231948,
                 include_to=[49, 55], max_samples=192)


def key(row):
    return row["action"], row["to"]


def profiles(doc):
    return [p["actions"] for p in doc["response_check"]["profiles"]]


def validate_rows(rows, original, n):
    check(list(map(key, rows)) == list(map(key, original)), "action order changed")
    for i, (row, base) in enumerate(zip(rows, original)):
        ev, se, delta, err = (row[k] for k in ("ev", "se", "shift", "shift_se"))
        check(all(type(x) in (int, float) and math.isfinite(x) for x in (ev, se, delta, err)),
              "non-numeric action")
        check(se >= 0 and err >= 0, "negative standard error")
        near(delta, ev - base["ev"])
        check(abs(se - base["se"]) - 1e-9 <= err <= se + base["se"] + 1e-9, "bad paired shift SE")
        replies = row["replies"]
        check(set(replies) == set(REACTIONS) and all(type(x) is int and x >= 0 for x in replies.values())
              and sum(replies.values()) == n, "responses do not partition the draws")
        if row["action"] == "fold":
            check((ev, se, delta, err) == (0, 0, 0, 0), "sunk chips counted as a fold loss")
        if row["action"] in ("raise_to", "all_in"):
            check(not (replies["none"] or replies["check"]), "bet did not face a legal response")
        check(all(len(row[k]) == len(rows) for k in MATRICES), "wrong matrix size")
        for j, other in enumerate(rows):
            d = row["difference_se"][j]
            lo, hi = row["difference_loo"][j]
            check(all(math.isfinite(v) for v in (d, lo, hi)) and d >= 0, "invalid pair")
            check(d == other["difference_se"][i] and [-hi, -lo] == other["difference_loo"][i],
                  "pair symmetry")
            check(abs(se - other["se"]) - 1e-9 <= d <= se + other["se"] + 1e-9, "bad paired action SE")
            check(lo - 1e-9 <= ev - other["ev"] <= hi + 1e-9, "mean outside deletion range")
            if i == j:
                check((lo, hi, d) == (0, 0, 0), "nonzero diagonal")
            if other["se"] == 0:
                near(d, se)


def review(port, q):
    doc = post(port, dict(q, response_check=True))
    n = q["max_samples"]
    check(doc["samples"] == n and doc["stop_reason"] == "samples", f"incomplete: {doc['samples']}/{n}")
    check(doc["seed"] == q["seed"] and doc["method"] == "paired_rollout"
          and doc["range_model"] == "conditioned_v2", "different run")
    check(doc["position"]["actor"] == q["viewer"] and doc["position"]["board"] == q["board"],
          "wrong public prefix")
    check(("explanation" in doc) == (n >= 8 and q.get("explain", False)), "explain flag")
    if n < 8:
        check(doc["review_ready"] is False and doc["review_status"] == "insufficient_samples"
              and "response_check" not in doc and doc["actions"] == [], "partial sample published")
        return doc
    check(doc["review_ready"] is True and doc["review_status"] == "ready", "missing review")
    chk = doc["response_check"]
    check(chk["method"] == "paired_call_thresholds" and (chk["samples"], chk["seed"]) == (n, q["seed"])
          and tuple(p["rule"] for p in chk["profiles"]) == RULES, "profile header")
    orig = doc["actions"]
    check(len(set(map(key, orig))) == len(orig) >= 2, "duplicate or missing actions")
    for rows in profiles(doc):
        validate_rows(rows, orig, n)
    for i, row in enumerate(profiles(doc)[0]):
        check(all(row[k] == v for k, v in orig[i].items()), "base is not the original V2")
        check(row["shift"] == row["shift_se"] == 0, "base did not use the same hands")
        if "explanation" in doc:
            bs = doc["explanation"]["responses"][i]["branches"]
            check(row["replies"] == {b["response"]: b["count"] for b in bs}, "different branch counts")
            near(math.fsum(b["count"] * b["mean_ev"] for b in bs if b["count"]) / n, row["ev"])
    return doc


def same_controls(a, b):
    """Compare shared rows, remapping both axes of action-paired diagnostics."""
    check((a["samples"], a["seed"], a["position"]) == (b["samples"], b["seed"], b["position"]),
          "changed study")
    for before, after in zip(profiles(a), profiles(b)):
        pos = {key(r): i for i, r in enumerate(after)}
        order = [pos[key(r)] for r in before]
        for old, idx in zip(before, order):
            new = dict(after[idx])
            for matrix in MATRICES:
                new[matrix] = [new[matrix][i] for i in order]
            check(old == new, f"old action {key(old)} changed with menu")


def unchanged(port, q, doc, flag=None):
    old = post(port, q if flag is None else dict(q, response_check=flag))
    check("response_check" not in old, "unsolicited profiles")
    def core(obj):
        return {k: v for k, v in obj.items() if k not in ("elapsed_ms", "response_check")}
    check(core(doc) == core(old), "response check changed ordinary review output")


def guarded_gate(port):
    """A different wager reproduces the treatment in the unmodified model."""
    # Pot 10, opponent stack 13. For the same V2 equity and noise, moving
    # from 5 to 8 increases the uncapped base threshold by exactly 0.075:
    #   8/26 - 5/20 + .075*(8-5)/13 = .075.
    # Neither gate reaches .5 even at the largest noise (+.045). Value
    # raises remain fixed, and a raise at either price already goes all-in.
    q = checked([100, 18], ROYAL, include_to=[7, 8, 9], max_samples=2048)
    doc = review(port, q)
    old, _, guarded = profiles(doc)
    before = {a["to"]: a["replies"] for a in old if a["action"] == "raise_to"}
    after = next(a["replies"] for a in guarded if key(a) == ("raise_to", 5))
    check(before[7]["call"] > before[8]["call"] > before[9]["call"], "insensitive controls")
    check(before[8] == after, "guarded did not add 7.5 percentage points")
    return dict(request=q, base_bet_8=before[8], guarded_bet_5=after)


def exact_river(port):
    """Reconstruct joint payoffs without the simulator's RNG or hidden hands.

    Hero has the unique royal flush. Pot 10, opponent has 30 behind.
    Facing at least 10, their only raise is all-in and hero always calls.
    In heads-up V2 the value-raise gate here is independent of size and
    policy. The same equity draw and noise face monotone fold gates. Thus
    common raises, then calls, then folds give a valid common ordering of
    all payoffs, including across the three rules. At a bet >=30 the
    raising group merely calls and still contributes the same 30 chips.
    """
    q = checked([100, 35], ROYAL, include_to=[13, 14, 15, 16, 25, 30, 31, 86],
                max_samples=1024, rake_bps=500, rake_cap=4, explain=True)
    result = review(port, q)
    no_rake = review(port, dict(q, rake_bps=0, rake_cap=0, explain=False))
    n = q["max_samples"]
    check(result["position"]["pot"] == 10, "controlled starting pot")
    stakes = [10] + q["include_to"] + [95]
    columns = []
    initial = {}
    peak_error = 0.0

    def test(actual, expected):
        nonlocal peak_error
        near(actual, expected)
        peak_error = max(peak_error, abs(actual-expected))

    def difference(a, b):
        return [x-y for x, y in zip(a, b)]

    for rule, rows, untaxed in zip(RULES, profiles(result), profiles(no_rake)):
        check([(key(r), r["replies"]) for r in rows] == [(key(r), r["replies"]) for r in untaxed],
              "rake changed the gross-price gate")
        ids = {95 if r["action"] == "all_in" else r["to"]: i for i, r in enumerate(rows)}
        check(rows[ids[0]]["replies"]["none"] == n, "check did not close the action")
        values = {0: [10]*n}
        counts = {}
        for size in stakes:
            r = rows[ids[size]]
            f, c, j = (r["replies"][k] for k in ("fold", "call", "raise"))
            check(f+c+j == n and (0 < j == rows[ids[10]]["replies"]["raise"] if size < 30 else j == 0),
                  "unexpected value-raise threshold")
            x = min(size, 30)
            # Uncalled excess is returned before the rake calculation.
            net = 10+x-min(4, (10+2*x)*500//10_000)
            values[size] = [37]*j + [net]*c + [10]*f
            counts[size] = c+j
            test(untaxed[ids[size]]["ev"], 10+(30*j+x*c)/n)
        check(list(counts.values()) == sorted(counts.values(), reverse=True), "call price not monotone")
        check(len({counts[x] for x in (30, 31, 86, 95)}) == 1, "uncalled overbet changed model")
        if rule == "price":
            # Twelve HU probes score wins and half-ties in units of 1/24.
            # Thresholds round up to 8, 9, 9, 9, 10, 10, 11 units respectively.
            check(counts[10] > counts[13] == counts[14] == counts[15]
                  > counts[16] == counts[25] > counts[30], "wrong gross pot price or boundary tie")
        else:
            check(counts[25] == counts[30], "failed to cap the base gate at fair share")
        if rule == "base":
            initial = values
        for x, deals in values.items():
            row = rows[ids[x]]
            test(row["ev"], sum(deals)/n)
            test(row["se"], stdev(deals)/math.sqrt(n))
            gap = difference(deals, initial[x])
            test(row["shift"], sum(gap)/n)
            test(row["shift_se"], stdev(gap)/math.sqrt(n))
            for y, other in values.items():
                d = difference(deals, other)
                test(row["difference_se"][ids[y]], stdev(d)/math.sqrt(n))
                lo, hi = row["difference_loo"][ids[y]]
                test(lo, (sum(d)-max(d))/(n-1))
                test(hi, (sum(d)-min(d))/(n-1))
        columns.append(dict(rule=rule, continued=[counts[x] for x in stakes],
                            raise_below_cap=rows[ids[10]]["replies"]["raise"],
                            shove={k: v for k, v in rows[ids[95]].items() if k not in MATRICES}))
    for b, p, g in zip(*(c["continued"] for c in columns)):
        check(0 < g < b < p < n, "expected strictly nested calling samples")
    check(len({c["raise_below_cap"] for c in columns}) == 1, "changed raise rule")
    return dict(request=q, wager_totals=stakes, profiles=columns, peak_absolute_error=peak_error,
                paired_action_cells=3*len(values)**2)


def terminal(port):
    """No subsequent choice by an opponent, including all-in runouts."""
    side = [move(0, "all_in"), move(1, "call"), move(2, "call")]
    side += [move(i, "check", street=s) for s in ("flop", "turn") for i in (1, 2)]
    side += [move(1, "raise_to", 40, "river")]
    pots = query([20, 60, 100], 2, ROYAL, side, rake_bps=500, rake_cap=6)
    blind = checked([100, 30], ROYAL)
    last = blind["history"] + [move(0, "all_in", street="river")]
    capped = dict(blind, viewer=1, history=last, rake_bps=500, rake_cap=6)
    tie = dict(capped, board=["As", "Ks", "Qs", "Js", "Ts"], hole=["2h", "3c"])
    low = dict(capped, board=["Ah", "Kd", "8c", "7d", "9c"], hole=["2h", "3d"])
    shove = checked([100, 30], FIELD[:3])
    flop = dict(shove, viewer=1, history=shove["history"] + [move(0, "all_in", street="flop")])
    cases = {}
    for name, q, expected in (
        ("side_pots", pots, 60+80-6-40),
        ("no_rake", dict(pots, rake_bps=0, rake_cap=0), 60+80-40),
        ("refund", capped, 60-3-25),
        ("odd_chip", tie, 29-25),
        ("losing_call", low, None),
        ("eight_runouts_per_sample", flop, None),
    ):
        doc = review(port, q)
        base, price, guard = profiles(doc)
        check(base == price == guard and all(a["replies"]["none"] == doc["samples"] for a in base),
              "replayed an opponent action when everyone else was all-in")
        check([key(a) for a in base] == [("fold", 0), ("call", 0)], "expected closed action")
        call = base[1]
        if expected is not None:
            check((call["ev"], call["se"]) == (expected, 0), "incorrect deterministic settlement")
        elif name == "losing_call":
            check(call["ev"] < -20, "failed to preserve negative call EV")
        else:
            check(call["se"] > 0 and call["shift_se"] == 0, "not sharing all-in boards")
        cases[name] = dict(request=q, call_ev=call["ev"], call_se=call["se"], expected=expected)
    return cases


def contracts(port):
    q = multiway()
    plain = review(port, q)
    unchanged(port, q, plain)
    unchanged(port, q, plain, False)
    check(plain["position"]["seats"][1]["state"] == "all_in", "expected a live short stack")
    check(review(port, q)["response_check"] == plain["response_check"], "fixed seed drift")
    explained = review(port, dict(q, explain=True))
    check(explained["response_check"] == plain["response_check"], "explain changed comparison")
    more = review(port, dict(q, include_to=[73, 55, 49, 63, 49, 55, 142]))
    same_controls(plain, more)
    present = set(map(key, more["actions"]))
    check(present == set(map(key, plain["actions"])) | {("raise_to", 63), ("raise_to", 73)}
          and ("all_in", 0) in present, "wrong expanded menu")
    opt = dict(q, explain=True, optimize_sizes=True)
    sized = review(port, opt)
    unchanged(port, opt, sized)
    same_controls(plain, sized)
    check(sized["sizing"]["status"] == "validated", "sizing pilots incomplete")
    added = [r["to"] for r in sized["actions"] if key(r) not in set(map(key, plain["actions"]))]
    check(added, "expected independently priced sizes")
    frozen = review(port, dict(q, include_to=q["include_to"] + added))
    check(frozen["response_check"] == sized["response_check"], "pilot contamination")
    for n in (1, 7, 8):
        review(port, dict(q, max_samples=n, explain=True))
    invalid = {k: dict(q, **{k: v}) for k, v in dict(stress=True, adaptive=True, robust=True,
               branch_check=True, training_seed=0, range_samples=256, include_to=[43]).items()}
    invalid["preflop"] = query([20, 20], 0, [], [])
    rejected = {k: post(port, dict(req, response_check=True), (422,)) for k, req in invalid.items()}
    for v in (None, 0, "true"):
        rejected["type_" + type(v).__name__] = post(port, dict(q, response_check=v), (400, 422))
    return dict(request=q, extra_sizes=added, statuses=rejected, old_review_unchanged=True,
                replayed_without_pilots=True, insufficient_samples=[1, 7], minimum_ready=8)


def prefixes(port):
    """Each longer simulation adds exactly one complete paired deal.

    Infer that deal's net stack deltas from successive means. Validate SE
    updates for marginal, pairwise and cross-policy differences, alongside
    the leave-one-deal-out extrema and same-street branch increments.
    """
    def increment(mean, se, x, new_se, n):
        old_ss = (n-1)*(n-2)*se**2
        new_ss = old_ss + (x-mean)**2 * (n-1)/n
        near(new_se, math.sqrt(new_ss / (n*(n-1))))

    q = multiway()
    before = profiles(review(port, dict(q, max_samples=8)))
    updates = changed = 0
    for n in range(9, 25):
        after = profiles(review(port, dict(q, max_samples=n)))
        baseline = []
        for rule, old, new in zip(RULES, before, after):
            check(list(map(key, old)) == list(map(key, new)), "prefix action drift")
            deals = [b["ev"]*n - a["ev"]*(n-1) for a, b in zip(old, new)]
            if rule == "base":
                baseline = deals
            for i, (a, b) in enumerate(zip(old, new)):
                bumps = [b["replies"][k]-a["replies"][k] for k in REACTIONS]
                check(sorted(bumps) == [0, 0, 0, 0, 1], "not one new branch per deal")
                # Eight inner all-in runouts count as one outer deal.
                near(8*deals[i], round(8*deals[i]))
                increment(a["ev"], a["se"], deals[i], b["se"], n)
                shift = deals[i]-baseline[i]
                increment(a["shift"], a["shift_se"], shift, b["shift_se"], n)
                changed += int(abs(shift) > 1e-7)
                for j, x in enumerate(deals):
                    d = deals[i]-x
                    mean = a["ev"]-old[j]["ev"]
                    increment(mean, a["difference_se"][j], d, b["difference_se"][j], n)
                    lo, hi = a["difference_loo"][j]
                    low, high = b["difference_loo"][j]
                    near(low, min(mean, ((n-2)*lo+d)/(n-1)))
                    near(high, max(mean, ((n-2)*hi+d)/(n-1)))
                    updates += 1
        before = after
    check(changed, "no treatment effect in the prefix test")
    return dict(first=8, last=24, paired_cell_updates=updates, changed_payoffs=changed)


def field_checks(port):
    summary = []
    later = {"flop": 0, "turn": 0}
    for count in range(2, 10):
        start = 30 if count == 3 else 1000 if count == 7 else 65
        q = checked([start+21*i for i in range(count)], FIELD[:3+count % 3], ante=1,
                    include_to=[7, 18], max_samples=64, seed=27180+count)
        doc = review(port, q)
        unchanged(port, q, doc)
        checks = [a[0] for a in profiles(doc)]
        check(all(key(r) == ("check", 0) and r["replies"]["none"] == doc["samples"] for r in checks),
              "next street counted as present-street replies")
        shifts = [r["shift"] for r in checks]
        street = doc["position"]["street"]
        if street == "river":
            check(all(r["shift_se"] == r["shift"] == 0 for r in checks), "river check went past showdown")
        else:
            later[street] += int(any(abs(x) > 1e-7 for x in shifts))
        summary.append(dict(players=count, street=street, request=q, closing_check_shifts=shifts))
    check(all(later.values()), "the change never took effect on a subsequent street")
    # On this river a check lets the opponent check behind or bet all-in.
    # Only the viewer might have to call, so varying opponents' call rules
    # must have zero effect even when that bet really occurs.
    q = checked([10, 10], ROYAL, hole=["Kh", "8c"], max_samples=1024, seed=42)
    q = dict(q, history=q["history"][:-1], viewer=1)
    doc = review(port, q)
    rows = profiles(doc)
    checks = [a[0] for a in rows]
    for r in checks:
        check(key(r) == ("check", 0) and r["replies"]["raise"] and r["replies"]["check"]
              and r["replies"] == checks[0]["replies"] and r["shift"] == r["shift_se"] == 0,
              "the viewer or a free check was perturbed")
    calls = [a[1]["replies"]["call"] for a in rows]
    check(calls[2] < calls[0] < calls[1], "threshold test missing")
    return dict(fields=summary, viewer_control=dict(request=q, after_check=checks[0]["replies"],
                                                   calls_facing_jam=calls))


def fixture(port):
    """Replay every decision in the synthetic example against the engine."""
    path = Path(__file__).resolve().parents[1] / "docs/examples/river-response.json"
    doc = json.loads(path.read_bytes())
    frames, viewer = doc["replay"], doc["me"]
    final = frames[-1]
    check(viewer == 0 and len(frames) == 14 and final["street"] == "finished", "wrong fixture")
    check(final["board"] == ROYAL and [s["cards"] for s in final["seats"]] == [["Kh", "8c"], ["Ac", "Td"]]
          and [s["rank"] for s in final["seats"]] == [[0, 13, 12, 11, 10, 8], [1, 10, 14, 12, 11, 0]]
          and final["payouts"] == [0, 30] and [s["stack"] for s in final["seats"]] == [5, 35],
          "expected tens to beat king high")
    check(final["pot"] == 30 and final["rake"] == 0 and sum(s["paid"] for s in final["seats"]) == 30,
          "wrong final pot")
    line = []
    for i, frame in enumerate(frames[:-1]):
        check(frame["seats"][1]["cards"] == [] and frame["seats"][0]["cards"] == ["Kh", "8c"],
              "early reveal")
        check(frame["pot"] == sum(s["paid"] for s in frame["seats"])
              and all(s["paid"]+s["stack"] == 20 for s in frame["seats"]), "unbalanced stacks")
        actor = frame["actor"]
        if actor is None:
            continue
        # For each synthetic seat use only its own cards and the public prefix.
        q = query([20, 20], actor, frame["board"], line.copy(), max_samples=8,
                  hole=final["seats"][actor]["cards"])
        event, = frames[i+1]["events"]
        check(event["seat"] == actor and event["street"] == frame["street"], "wrong actor")
        bet = event["kind"] == "bet"
        if bet:
            q["include_to"] = [event["to"]]
        position = post(port, q)["position"]
        for k in ("actor", "board", "pot", "street"):
            check(position[k] == frame[k], "wrong replay state")
        for seen, seat in zip(position["seats"], frame["seats"]):
            check(all(seen[k] == seat[k] for k in ("bet", "paid", "stack", "state")), "seat mismatch")
        if actor == viewer:
            check(frame["legal"] == position["legal"], "illegal hero menu")
        if i == 10:
            decision = q
        line.append(move(actor, "raise_to" if bet else event["kind"], event["to"] if bet else 0,
                         event["street"]))
    check(len(line) == 9 and line[-2:] == [move(0, "raise_to", 10, "river"), move(1, "call", street="river")],
          "wrong river action")
    check(decision == checked([20, 20], ROYAL, hole=["Kh", "8c"], include_to=[10], max_samples=8),
          "synthetic hand differs from study")
    return decision


def examples(port):
    """Two selected cases. Recheck the observed ranking with new seeds."""
    decision = fixture(port)
    cases = {}
    for name, hole, leaders in [
        ("reversal", ["Kh", "8c"], [("raise_to", 10), ("check", 0), ("raise_to", 10)]),
        ("stable", ["As", "Ks"], [("all_in", 0)]*3),
    ]:
        runs = []
        for seed, n in [(42, 1024), (20261226, 2000), (54815013, 4096), (7753149, 4096), (0, 2048)]:
            q = dict(decision, hole=hole, seed=seed, max_samples=n)
            data = review(port, q)
            details = []
            for rule, actions, expected in zip(RULES, profiles(data), leaders):
                i, j = sorted(range(len(actions)), key=lambda t: -actions[t]["ev"])[:2]
                top, second = actions[i], actions[j]
                gap = top["ev"]-second["ev"]
                se = top["difference_se"][j]
                check(key(top) == expected and gap > 3*se and top["difference_loo"][j][0] > 0,
                      f"{name}: fixed-seed ordering failed for {rule}, seed {seed}")
                bet = next(r for r in actions if key(r) == ("raise_to", 10))
                details.append(dict(rule=rule, leader=key(top), leader_ev=top["ev"],
                                    runner_up=key(second), gap=gap, paired_se=se,
                                    gap_loo=top["difference_loo"][j], bet_10_ev=bet["ev"],
                                    bet_10_shift=bet["shift"], bet_10_shift_se=bet["shift_se"],
                                    bet_10_replies=bet["replies"]))
            runs.append(dict(seed=seed, samples=n, profiles=details))
        cases[name] = dict(hole=hole, runs=runs)
    return dict(source="docs/examples/river-response.json", frame=11,
                scope="Two selected cases. Seed 42 was exploratory. Gaps compare the two largest "
                      "sample means and are descriptive, with no coverage or equilibrium claim.",
                **cases)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--binary", type=Path, required=True)
    parser.add_argument("--report", type=Path)
    args = parser.parse_args()
    exe = args.binary.resolve()
    digest = hashlib.sha256(exe.read_bytes()).hexdigest()
    with server(exe) as port:
        report = dict(binary_sha256=digest, platform=[platform.system(), platform.machine()],
                      method="paired_call_thresholds", rules=RULES, contract=contracts(port),
                      guarded_gate=guarded_gate(port), controlled_river=exact_river(port),
                      terminal=terminal(port), prefix=prefixes(port),
                      controls=field_checks(port), examples=examples(port))
    check(digest == hashlib.sha256(exe.read_bytes()).hexdigest(), "binary changed during the run")
    if args.report:
        args.report.write_text(json.dumps(report, indent=2, allow_nan=False)+"\n", encoding="utf-8")
    print("PASS response_check: 2-9 seats, 3 streets, original V2, paired thresholds, sizes, "
          "terminal payouts, 5 seeds per example.")
    print("Royal flush oracle:", report["controlled_river"]["paired_action_cells"],
          "paired cells, peak absolute error",
          report["controlled_river"]["peak_absolute_error"])


if __name__ == "__main__":
    main()
