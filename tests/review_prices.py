"""Validate adaptive integer wager comparison on a fresh loopback server.

Compare every held-out payoff with an ordinary review of the same amounts.
No real accounts, histories or online games are required.
"""
import argparse
import hashlib
import json
import math
import os
from pathlib import Path
import subprocess
from urllib.parse import urlsplit

from review_explanation import ROOT, check, check_ranges, comparison, post


def query(stacks, **options):
    return dict(dict(stacks=stacks, button=0, viewer=3 % len(stacks) if len(stacks) > 2 else 0,
                     sb=1, bb=2, ante=0, rake_bps=500, rake_cap=5, history=[],
                     board=[], hole=["As", "Kd"], seed=17, budget_ms=2000,
                     max_samples=256, include_to=[]), **options)


def verify_explanation(name, detail, weights, expected_hash):
    """Check the archived fingerprint with only independently verified masses restored."""
    # The model uses exp and log, then subtracts adjacent cumulative masses.
    # An ULP of the total probability can span many ULPs of a small combo.
    # Bound each difference and also bound drift across the whole seat.
    unit = math.ulp(1.0)
    ranges = []
    check(len(detail["ranges"]) == len(weights), f"{name}: range count changed")
    for row, baseline in zip(detail["ranges"], weights, strict=True):
        seat = row["seat"]
        check(len(row["combos"]) == len(baseline), f"{name}: seat {seat} range size changed")
        errors, combos = [], []
        for (cards, actual), expected in zip(row["combos"], baseline, strict=True):
            error = abs(actual - expected)
            check(type(actual) is float and error <= unit,
                  f"{name}: seat {seat} {cards} probability changed from {expected} to {actual}")
            errors.append(error)
            combos.append([cards, expected])
        check(math.fsum(errors) <= 32 * unit, f"{name}: seat {seat} range drift")
        ranges.append(dict(row, combos=combos))
    # Keep seat and card order, every response count, branch EV and all other
    # metadata from the live solver. The original binary's SHA covers them all.
    raw = json.dumps(dict(detail, ranges=ranges), sort_keys=True, separators=(",", ":"),
                     allow_nan=False).encode()
    check(hashlib.sha256(raw).hexdigest() == expected_hash,
          f"{name}: range structure or reply frequencies changed")
    return ranges


def check_range_guard(detail, weights, expected_hash):
    """Shift probability between two combos without changing a seat's total."""
    def shifted(delta):
        first, *others = detail["ranges"]
        (a, x), (b, y), *rest = first["combos"]
        row = dict(first, combos=[[a, x + delta], [b, y - delta], *rest])
        return dict(detail, ranges=[row, *others])

    verify_explanation("roundoff", shifted(math.ulp(1.0) / 2), weights, expected_hash)
    try:
        verify_explanation("drift", shifted(1e-12), weights, expected_hash)
    except AssertionError as error:
        check("probability changed" in str(error), str(error))
    else:
        raise AssertionError("redistributing combo mass bypassed the range check")


def run(port):
    summary = []

    def evaluate(label, q, status):
        data = post(port, dict(q, optimize_sizes=True))
        chosen = data["sizing"]
        check(chosen["status"] == status, f'{label} got {chosen["status"]}')
        public = data["position"]
        actor, seats = q["viewer"], public["seats"]
        legal = public["legal"]
        lo, hi = legal["min_raise_to"], legal["max_raise_to"]
        check((chosen["min_to"], chosen["max_to"]) == (lo, hi), "legal range drift")
        current = seats[actor]["bet"] + legal["call_add"]
        cap = max([current] + [s["stack"] + s["bet"] for i, s in enumerate(seats)
                                if i != actor and s["state"] == "active"])
        check(chosen["effective_to"] == (min(cap, hi) if hi else None), "wrong callable sum")
        check_ranges(q, data)
        reference = post(port, q)
        check("sizing" not in reference, "unsolicited exploration")
        check(comparison(reference, data)["exact"], "discovery samples leaked into validation")
        check(reference["explanation"]["ranges"] == data["explanation"]["ranges"],
              "changed opponent weights")
        fixed = chosen["fixed_to"]
        totals = [a["to"] for a in data["actions"] if a["action"] == "raise_to"]
        added = [v for v in totals if v not in fixed and v not in q["include_to"]]
        check(len(added) <= 2, "too many challengers")
        rounds = chosen["rounds"]
        all_prices = set()
        if status == "validated":
            check(q["max_samples"] >= 128 and lo < min(hi, cap), "unverified comparison")
            check(len(rounds) == (2 if min(hi, cap)-lo < 24 else 3), "round count")
            if min(hi, cap)-lo < 24:
                check(set(range(lo, min(hi, cap)+1)) <= set(rounds[0]["amounts"]),
                      "skipped an attainable integer")
            check(chosen["reference_to"] in fixed, "customized fixed menu")
            for b in rounds:
                values = b["amounts"]
                check(sorted(set(values)) == values and lo <= min(values) and max(values) <= hi,
                      "non-canonical trial menu")
                check(set(fixed + q["include_to"]) <= set(values), "missing initial controls")
                check(b["samples"] == min(384, q["max_samples"]//4), "partial pilot")
                all_prices.update(values)
            check(chosen["candidate_to"] in rounds[-1]["amounts"], "non-frozen challenger")
            check(chosen["candidate_to"] in [*totals, hi], "unverified challenger")
            check(set(added) <= all_prices, "undiscovered validation row")
            # Replay without optimization. Match the supplied branch order so
            # both axes of paired errors and all seat/class histograms align.
            explicit = list(dict.fromkeys(q["include_to"] + added))
            if len(explicit) <= 8:
                frozen = post(port, dict(q, include_to=explicit))
                check(data["actions"] == frozen["actions"], "independent replay changed estimates")
                check(data["explanation"] == frozen["explanation"], "independent replay changed replies")
            else:
                for extra in added:
                    check(comparison(post(port, dict(q, include_to=[extra])), data)["exact"],
                          "challenger changed EV at custom input limit")
        else:
            check(not rounds and not added, "no-choice/low-budget started a search")
            check(chosen["candidate_to"] is None and chosen["reference_to"] is None, "unsafe candidate")
        if hi and cap < hi:
            over = [a for a in data["actions"] if a["action"] == "all_in" or
                    (a["action"] == "raise_to" and a["to"] >= cap)]
            check(len({(a["ev"], a["se"]) for a in over}) == 1, "unmatched chips changed EV")
        summary.append(dict(label=label, sizing=chosen, distinct_tested=len(all_prices),
                            validated=data["samples"], seed=q["seed"], plus=added,
                            stage=public["street"], elapsed_ms=data["elapsed_ms"],
                            actions=[{k:a[k] for k in ("action","to","ev","se")} for a in data["actions"]]))
        return data

    demo = json.loads((ROOT/"docs/benchmarks/review-0140.json").read_bytes())["example"]
    r = evaluate("four-flop", dict(demo["q"], budget_ms=2000), "validated")
    # The short blind has put in 8 + 22. Raising creates a side pot.
    # The 0.41 continuation policy prices it separately. Retain the old
    # observation, require the original ranges, and check a control with
    # equal stacks against the actual pre-change binary's full fixed menu.
    controls = json.loads(Path(__file__).with_name("review-prices-layers.json").read_bytes())
    def verify_control(name, stacks, weights):
        reference = controls[name]
        q = dict(demo["q"], stacks=stacks, budget_ms=2000)
        got = post(port, q)
        check(comparison(reference, got)["exact"] and reference["actions"] == got["actions"],
              f"{name}: EV, paired errors or action order changed")
        check_ranges(q, got)
        ranges = verify_explanation(name, got["explanation"], weights, reference["explanation_sha256"])
        return got, ranges
    verify_control("equal_200_v040", [200]*4, controls["equal_200_v040"]["range_weights"])
    original = demo["result"]["explanation"]["ranges"]
    weights = [[mass for _, mass in row["combos"]] for row in original]
    short, archived = verify_control("short_v041", [200, 30, 180, 150], weights)
    check(comparison(short, r)["exact"], "search changed fixed-price results")
    check(original == archived, "starting ranges changed since 0.14.0")
    check(short["explanation"]["ranges"] == r["explanation"]["ranges"],
          "search changed the starting ranges")
    check_range_guard(dict(short["explanation"], ranges=archived), weights,
                      controls["short_v041"]["explanation_sha256"])
    old_replies = demo["result"]["explanation"]["responses"]
    new_replies = short["explanation"]["responses"]
    for action, old, new in zip(short["actions"], old_replies, new_replies, strict=True):
        # V2 draws the same hands. It may play them differently when
        # the 30-chip all-in player is excluded from a side pot.
        for a, b in zip(old["by_class"], new["by_class"], strict=True):
            check(a["seat"] == b["seat"] and len(a["counts"]) == len(b["counts"]) == 169,
                  "different opponent or class order")
            check(list(map(sum, a["counts"])) == list(map(sum, b["counts"])),
                  "conditional deal stream changed")
            if a["seat"] == 0 and action["action"] in ("fold", "call"):
                check(a == b, "first response changed in a single pot")
        if action["action"] == "raise_to" and action["to"] == 44:
            calls = [next(x["call"] for x in reply["seats"] if x["seat"] == 0)
                     for reply in (old, new)]
            check(calls == [809, 897], "unexpected side-pot response")
    change = comparison(demo["result"], r)
    check(change == controls["old_to_new"], "unaccounted change in the short-stack replay")
    check(all(max(doc["actions"], key=lambda a:a["ev"])["action"] == "fold"
              for doc in (demo["result"], r)), "archived best action changed")
    check(r["sizing"]["reference_to"] == 44 and r["sizing"]["candidate_to"] == 44, "seed drift")
    manual = dict(demo["q"], budget_ms=2000, include_to=[49, 55, *summary[0]["plus"], 88])
    probe = post(port, manual)
    check(comparison(r, probe)["exact"], "new price changed the originals")
    for seats in range(2, 10):
        stacks = [60 + 19 * i for i in range(seats)]
        evaluate(f"{seats}-seat-ante", query(stacks, sb=2, bb=5, ante=1, include_to=[13, 27, 45],
                                           seed=3020+seats, max_samples=128), "validated")
    evaluate("eight-manual", query([20, 100], include_to=[7,8,9,10,11,12,13,20]), "validated")
    evaluate("short-raiser", query([3, 100]), "no_choice")
    evaluate("only-one-full-raise", query([4, 100]), "no_choice")
    evaluate("low-budget", query([90, 140], max_samples=127), "insufficient_samples")
    evaluate("cannot-cover-minimum", query([200, 3], include_to=[4, 7, 90]), "no_choice")
    evaluate("opponent-covers-exactly-minimum", query([200, 4], include_to=[4, 5, 7]), "no_choice")
    evaluate("refund", query([200, 30], include_to=[29, 30, 31, 70, 199, 200]), "validated")
    # A player who folded cannot contribute any more to the pot.
    evaluate("deep-player-folded", query([300, 80, 17], viewer=1,
             history=[dict(seat=0,street="preflop",action="fold",to=0)],include_to=[17, 18, 41]), "validated")
    return dict(cases=summary, count=len(summary), archive_identical=change["exact"],
                archive_difference=change, equal_stacks_identical=True,
                probe_88=next(a["ev"] for a in probe["actions"] if a["to"] == 88))


def main():
    parser=argparse.ArgumentParser()
    parser.add_argument("--output",type=Path)
    args=parser.parse_args()
    exe=Path(os.environ["POKERLAB_BIN"]).resolve()
    with subprocess.Popen([str(exe),"--bind","127.0.0.1:0"],stdout=subprocess.PIPE,text=True,
                          creationflags=getattr(subprocess,"CREATE_NO_WINDOW",0),
                          env={k:v for k,v in os.environ.items() if not k.startswith("POKERLAB_")}) as p:
        try:
            server=urlsplit(p.stdout.readline().split()[1])
            check(server.hostname=="127.0.0.1" and server.port,"invalid test server")
            report=run(server.port)
        finally:
            p.terminate()
    report["binary_sha256"]=hashlib.sha256(exe.read_bytes()).hexdigest()
    if args.output:
        args.output.write_text(json.dumps(report,indent=2,allow_nan=False)+"\n",encoding="utf-8")
    print(report["count"],"price checks passed, including independent replay, effective stacks and eight custom inputs.")


if __name__=="__main__":
    main()
