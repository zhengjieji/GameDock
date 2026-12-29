"""Offline, fixed-sample acceptance checks for POST /api/study/review explanations."""
import argparse
import hashlib
import http.client
import json
import math
import os
from pathlib import Path
import platform
import subprocess
from urllib.parse import urlsplit


ROOT = Path(__file__).resolve().parents[1]
ARCHIVE = ROOT / "docs/benchmarks/review-0130.json"
BRANCHES = ("raise", "call", "fold", "check", "none")
FIRST = ("raise", "call", "fold", "check", "unreached")
CLASS_COLUMNS = ("fold", "check", "call", "raise", "unreached")


def check(ok, message):
    if not ok:
        raise AssertionError(message)


def post(port, query, explain=True):
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=6)
    try:
        conn.request("POST", "/api/study/review", json.dumps(dict(query, explain=explain)),
                     {"Content-Type": "application/json"})
        reply = conn.getresponse()
        check(reply.status == 200, f"review HTTP {reply.status}")
        result = json.load(reply)
    finally:
        conn.close()
    check(result["seed"] == query["seed"] and result["method"] == "paired_rollout", "wrong study")
    check(result["samples"] == query["max_samples"] and result["stop_reason"] == "samples",
          f"fixed comparison incomplete: {result['samples']}/{query['max_samples']}")
    check(result["position"]["actor"] == query["viewer"], "wrong position")
    check(result["range_model"] == "conditioned_v2", "unexpected model")
    ready = result["samples"] >= 8
    check(result["review_ready"] is ready, "wrong readiness")
    check(("explanation" in result) == (ready and explain), "unexpected explanation availability")
    if not ready:
        check(result["review_status"] == "insufficient_samples" and not result["actions"],
              "partial estimates were published")
    return result


def index(report):
    keys = {(a["action"], a["to"]): i for i, a in enumerate(report["actions"])}
    check(len(keys) == len(report["actions"]), "duplicate candidate")
    return keys


def comparison(before, after):
    """Compare only matched actions, remapping both axes of each paired statistic."""
    left, right = index(before), index(after)
    check(left.keys() <= right.keys(), "missing candidate")
    check(before["position"] == after["position"] and before["samples"] == after["samples"]
          and before["seed"] == after["seed"], "mismatched reference")
    errors = dict(ev=0.0, se=0.0, difference_se=0.0, difference_loo=0.0)
    for key, i in left.items():
        a, b = before["actions"][i], after["actions"][right[key]]
        for metric in ("ev", "se"):
            errors[metric] = max(errors[metric], abs(a[metric] - b[metric]))
        for other, j in left.items():
            k = right[other]
            for metric in ("difference_se", "difference_loo"):
                x, y = a[metric][j], b[metric][k]
                gap = (max(abs(x[0]-y[0]), abs(x[1]-y[1])) if metric == "difference_loo"
                       else abs(x-y))
                errors[metric] = max(errors[metric], gap)
    return dict(exact=all(v == 0 for v in errors.values()), max_absolute_errors=errors)


def check_ranges(q, result):
    detail = result["explanation"]
    check(detail["range_method"] in ("exact", "conditional"), "unknown range integration")
    seats = result["position"]["seats"]
    opponents = {i for i, s in enumerate(seats) if i != q["viewer"] and s["state"] != "folded"}
    cards = {r + s for r in "23456789TJQKA" for s in "cdhs"} - set(q["hole"] + q["board"])
    count = math.comb(len(cards), 2)
    summary = []
    for seat in detail["ranges"]:
        check(seat["seat"] in opponents, "folded, own or duplicated range")
        opponents.remove(seat["seat"])
        combos = seat["combos"]
        seen = set()
        for name, weight in combos:
            pair = frozenset((name[:2], name[2:]))
            check(len(pair) == 2 and pair <= cards and pair not in seen, "bad card support")
            check(0 <= weight <= 1, "invalid probability")
            seen.add(pair)
        mass = math.fsum(w for _, w in combos)
        check(len(seen) == count and abs(mass - 1) < 1e-10, "incomplete range")
        summary.append(dict(seat=seat["seat"], combos=len(combos), mass=mass))
    check(not opponents, "missing live or all-in seat range")
    return summary


def check_classes(reaction, n, class_samples):
    """Validate each seat's columns and action-independent hand-class totals."""
    eligible = {s["seat"]: s for s in reaction["seats"] if s["unreached"] < n}
    summary = []
    for entry in reaction["by_class"]:
        check(set(entry) == {"seat", "counts"}, "unexpected class data")
        seat, counts = entry["seat"], entry["counts"]
        check(seat in eligible, "viewer, inactive, unreached or duplicated class row")
        totals = eligible.pop(seat)
        check(len(counts) == 169 and all(len(row) == len(CLASS_COLUMNS) for row in counts),
              "incorrect class matrix dimensions")
        check(all(type(v) is int and 0 <= v <= n for row in counts for v in row),
              "invalid class counts")
        for key, column in zip(CLASS_COLUMNS, zip(*counts)):
            check(sum(column) == totals[key], f"seat {seat} {key} class column does not add up")
        draws = tuple(map(sum, counts))
        check(sum(draws) == n, "wrong hand-class sample size")
        check(class_samples.setdefault(seat, draws) == draws,
              f"seat {seat} hand classes depend on candidate")
        summary.append(dict(seat=seat, samples=sum(draws),
                            sampled_classes=sum(v > 0 for v in draws),
                            reached_classes=sum(any(row[:4]) for row in counts)))
    check(not eligible, "missing class data for opponent that acted")
    return summary


def check_responses(result):
    n = result["samples"]
    position = result["position"]
    others = [i for i in range(len(position["seats"])) if i != position["actor"]]
    responses = result["explanation"]["responses"]
    check(len(responses) == len(index(result)), "response alignment")
    checked, class_samples = [], {}
    for a, reaction in zip(result["actions"], responses):
        seats, branches = reaction["seats"], reaction["branches"]
        check([s["seat"] for s in seats] == others, "wrong seat enumeration")
        for s in seats:
            check(all(type(s[k]) is int and 0 <= s[k] <= n for k in FIRST), "bad count")
            check(sum(s[k] for k in FIRST) == n, "first replies do not partition draws")
            if position["seats"][s["seat"]]["state"] in ("folded", "all_in"):
                check(s["unreached"] == n, "inactive opponent acted")
            if a["action"] in ("raise_to", "all_in"):
                check(s["check"] == 0, "checked facing a raise")
        check(sorted(b["response"] for b in branches) == sorted(BRANCHES), "branch labels")
        for b in branches:
            c, ev = b["count"], b["mean_ev"]
            check(type(c) is int and 0 <= c <= n, "bad branch count")
            check(math.isfinite(ev) if c else ev is None, "empty branch or invalid mean")
        check(sum(b["count"] for b in branches) == n, "branch counts do not sum to draws")
        means = (b["count"] * b["mean_ev"] for b in branches if b["count"])
        recomputed = math.fsum(means) / n
        delta = abs(recomputed - a["ev"])
        check(delta < 1e-9, f"weighted EV mismatch: {delta}")
        classes = check_classes(reaction, n, class_samples)
        checked.append(dict(action=a["action"], to=a["to"], ev=a["ev"], se=a["se"],
                            weighted_ev=recomputed, error=delta, seats=seats, branches=branches,
                            class_summary=classes))
    return checked


def check_street_boundary(port, q):
    # Seat 3 folded preflop. The button closes the flop by checking.
    # Opponents do act on the turn, but none can still act on this flop.
    # All four aces are visible to the viewer, blocking the entire first
    # row and first column of every opponent's A-to-2 hand matrix.
    def move(seat, action, street="preflop"):
        return dict(seat=seat, street=street, action=action, to=0)

    close = dict(q, viewer=0, max_samples=64, include_to=[17],
                 hole=["As", "Ah"], board=["Ad", "Ac", "9d"],
                 history=[move(3, "fold"), move(0, "call"), move(1, "call"), move(2, "check"),
                          move(1, "check", "flop"), move(2, "check", "flop")])
    result = post(port, close)
    check_ranges(close, result)
    rows = check_responses(result)
    check(result["position"]["seats"][3]["state"] == "folded", "expected preflop fold")
    check_row = rows[index(result)[("check", 0)]]
    n = result["samples"]
    check(all(v["unreached"] == n for v in check_row["seats"]), "next street contaminated check")
    check(any(b["response"] == "none" and b["count"] == n for b in check_row["branches"]),
          "check failed to close flop")
    bet_row = rows[index(result)[("raise_to", 17)]]
    check(all(v["unreached"] == 0 for v in bet_row["seats"] if v["seat"] != 3),
          "the two live seats must respond to this bet")
    for response in result["explanation"]["responses"]:
        for entry in response["by_class"]:
            for i, counts in enumerate(entry["counts"]):
                if i < 13 or i % 13 == 0:
                    check(not any(counts), "simulated an ace despite all four being blocked")
    return dict(samples=n, check=check_row, bet=bet_row, blocked_ace_classes=25)


def check_sparse_history(port, q):
    """An independent blocker calculation for exact sparse four-seat ranges."""
    summary = []
    for steps, viewer in ((0, 3), (1, 0)):
        pre = dict(q, viewer=viewer, board=[], history=q["history"][:steps],
                   include_to=[], max_samples=32)
        result = post(port, pre)
        check_ranges(pre, result)
        check_responses(result)
        detail = result["explanation"]
        error = None
        if detail["range_method"] == "exact":
            error = 0.0
            ranges = {s["seat"]: {frozenset((c[:2], c[2:])): p for c, p in s["combos"]}
                      for s in detail["ranges"]}
            # Once the opener's cards are fixed, each unobserved opponent
            # is uniform over C(48, 2) pairs. Average over compatible openers.
            prior = ranges.pop(3) if steps else {}
            mass = {}
            for hand, weight in prior.items():
                for card in hand:
                    mass[card] = mass.get(card, 0.) + weight
            for combos in ranges.values():
                for pair, weight in combos.items():
                    a, b = sorted(pair)
                    compatible = 1 - mass.get(a, 0.) - mass.get(b, 0.) + prior.get(pair, 0.)
                    expected = compatible / math.comb(50 - 2 * steps, 2)
                    error = max(error, abs(weight - expected))
            check(error < 1e-12, "incorrect exact range for an unobserved seat")
        summary.append(dict(opponents_with_history=steps, method=detail["range_method"],
                            exact_max_error=error))
    return summary


def run(port):
    archive = json.loads(ARCHIVE.read_text(encoding="utf-8"))["example"]
    q = dict(archive["q"], budget_ms=2000)
    check(q["max_samples"] == 2000 and q["include_to"] == [49, 55], "unexpected archive")
    plain = post(port, q, False)
    explained = post(port, q)
    repeated = post(port, q)
    check(repeated["explanation"] == explained["explanation"] and
          repeated["actions"] == explained["actions"], "same seed changed breakdown or estimates")
    live = comparison(plain, explained)
    check(live["exact"] and plain["actions"] == explained["actions"], "explain changed estimates")
    # Old releases on another CPU may use slightly different floating-point
    # arithmetic. Report that drift separately from the same-binary invariant.
    reference = comparison(archive["result"], explained)
    check(index(archive["result"]) == index(explained), "reference menu drift")
    detail = explained["explanation"]
    check(detail["range_method"] == "conditional", "expected multiple observed opponents")
    ranges = check_ranges(q, explained)
    rows = check_responses(explained)
    check(explained["position"]["seats"][1]["state"] == "all_in", "expected all-in seat")

    # Insert amounts before the originally played raise, including a duplicate
    # and the all-in total. The same draws must support the expanded menu.
    more = dict(q, include_to=[73, 55, 49, 63, 49, 55, 142])
    extended = post(port, more)
    extra = comparison(explained, extended)
    check(extra["exact"], "existing estimates changed in expanded menu")
    check(extended["explanation"]["ranges"] == detail["ranges"], "candidate-dependent prior")
    expanded = check_responses(extended)
    original, current = index(explained), index(extended)
    check(current.keys() == original.keys() | {("raise_to", 73), ("raise_to", 63)}, "wrong menu")
    for key, i in original.items():
        check(rows[i] == expanded[current[key]], f"misaligned explanation at {key}")
        check(detail["responses"][i]["by_class"] ==
              extended["explanation"]["responses"][current[key]]["by_class"],
              f"expanded menu changed hand-class reactions at {key}")
    curve = []
    for (action, to), i in current.items():
        if action in ("raise_to", "all_in"):
            amount = to if action == "raise_to" else extended["position"]["legal"]["max_raise_to"]
            curve.append(dict(amount=amount, index=i, ev=expanded[i]["ev"], se=expanded[i]["se"]))
    curve.sort(key=lambda v: v["amount"])
    check(len(curve) == len({v["amount"] for v in curve}), "duplicate wager")
    check(set(more["include_to"]) <= {v["amount"] for v in curve}, "missing exact wager")

    boundary = check_street_boundary(port, q)
    partial = post(port, dict(q, max_samples=7))
    return dict(source=ARCHIVE.relative_to(ROOT).as_posix(), samples=explained["samples"],
                seed=q["seed"], range_method=detail["range_method"], ranges=ranges,
                class_columns=CLASS_COLUMNS, repeat_identical=True,
                elapsed_ms=dict(plain=plain["elapsed_ms"], explained=explained["elapsed_ms"],
                                repeated=repeated["elapsed_ms"],
                                expanded=extended["elapsed_ms"]),
                precision=dict(same_binary=live, archive=reference, expanded_menu=extra,
                               max_branch_error=max(r["error"] for r in rows + expanded)),
                actions=rows, expanded_curve=curve, street_boundary=boundary,
                sparse_history=check_sparse_history(port, q),
                insufficient_samples=partial["review_status"])


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, help="Write the compact JSON report instead of stdout")
    args = parser.parse_args()
    binary = Path(os.environ["POKERLAB_BIN"]).resolve()
    env = {k: v for k, v in os.environ.items() if not k.startswith("POKERLAB_")}
    proc = subprocess.Popen([str(binary), "--bind", "127.0.0.1:0"], env=env,
                            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
                            stdout=subprocess.PIPE, text=True)
    try:
        url = urlsplit(proc.stdout.readline().split()[1])
        check(url.hostname == "127.0.0.1" and url.port, "expected loopback server")
        report = run(url.port)
    finally:
        proc.terminate()
        proc.wait(timeout=5)
        proc.stdout.close()
    report["binary_sha256"] = hashlib.sha256(binary.read_bytes()).hexdigest()
    report["platform"] = [platform.system(), platform.machine()]
    data = json.dumps(report, indent=2, allow_nan=False)
    if args.output:
        args.output.write_text(data + "\n", encoding="utf-8")
    else:
        print(data)


if __name__ == "__main__":
    main()
