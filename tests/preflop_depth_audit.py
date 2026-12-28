"""Frozen deep-stack holdout. Compare two root policies on identical prices.

  python -B tests/preflop_depth_audit.py --current NEW --previous OLD --output audit.json
  python -B tests/preflop_depth_audit.py --current OLD --legacy-smoke --cases D01 --repeat 2 --samples 64

Each requested position, training seed and evaluation seed is kept. Adaptive
and baseline rollout comparisons have separate scorecards. Neither is a
ground-truth strategy, and a more stable policy can lose EV.
"""
import argparse
import hashlib
import json
import math
import os
from pathlib import Path
from statistics import fmean

from preflop_policy import ROOT, check, key, near, server, stacks
from preflop_reliability import (average, cross_scores, observe, stability, summarize, variation)
from preflop_seed_audit import contrast


PATH = ROOT / "docs/examples/preflop-depth.json"
FROZEN = "bf2bee79b2afc76d106308236f10657c8ca8a4df248d9b485abf6bcf20db034c"
OUTCOMES = ("fold", "uncontested", "runout", "postflop")


def fixtures(selection):
    raw = PATH.read_bytes().replace(b"\r\n", b"\n")
    check(hashlib.sha256(raw).hexdigest() == FROZEN, "frozen holdout changed")
    data = {f"D{i:02d}": q for i, q in enumerate(json.loads(raw), 1)}
    check(len(data) == 12 and all(min(stacks(q)) >= 150*q["bb"] for q in data.values()), "depth panel")
    if not selection:
        return data
    if selection.isdigit() and 1 <= int(selection) <= len(data):
        return dict(list(data.items())[:int(selection)])
    ids = [s.strip().upper() for s in selection.split(",")]
    check(len(set(ids)) == len(ids) and set(ids) <= data.keys(), "choose D01 through D12 or first N cases")
    return {tag: data[tag] for tag in ids}


def verify_price(case):
    """Independent arithmetic for the frozen prefixes: no short stacks or skipped turns."""
    q, spot = case["input"], case["spot"]
    n, pos = q["players"], spot["position"]
    bets = [0] * (n - 2) + [q["sb"], q["bb"]]
    seats = [i % n for i in range(len(q["history"]))]
    actor = len(seats) % n
    check(spot["actors"] == seats and pos["actor"] == actor, "prefix order")
    for i, move in zip(seats, q["history"], strict=True):
        if move["action"] == "raise_to":
            bets[i] = move["to"]
        elif move["action"] == "call":
            bets[i] = max(bets)
        else:
            check(move["action"] == "fold", "unexpected prefix action")
    for bet, start, seat in zip(bets, stacks(q), pos["seats"], strict=True):
        paid = bet + q["ante"]
        check((seat["bet"], seat["paid"], seat["stack"]) == (bet, paid, start-paid), "wrong blind or ante")
    check(pos["pot"] == sum(bets) + n*q["ante"] and
          pos["legal"]["call_add"] == max(bets)-bets[actor], "wrong pot or call")
    check(q["answer"] in case["menu"] and ("all_in", 0) in map(key, case["menu"]), "missing price")


def trace(row, pos, n, bb):
    b = row["breakdown"]
    outcomes = b["outcomes"]
    check([o["kind"] for o in outcomes] == list(OUTCOMES), "outcome order or coverage")
    counts = [o["count"] for o in outcomes]
    decisions, missing, jams = b["decisions"], b["untrained"], b["opponent_jams"]
    check(all(type(v) is int and v >= 0 for v in (*counts, decisions, missing, jams)), "bad count")
    check(sum(counts) == n and jams <= min(n, decisions) and missing <= decisions, "trace denominators")
    check(near(counts[1]/n, row["all_fold_frequency"]), "uncontested count disagrees")
    actor = pos["actor"]
    hero = pos["seats"][actor]
    cap = hero["paid"] + hero["stack"]
    # Even winning all side pots cannot transfer excess chips to a shorter hero.
    upper = sum(min(cap, s["stack"]+s["paid"]) for s in pos["seats"]) - hero["stack"]
    between = 0.
    for o in outcomes:
        count, ev, contribution = o["count"], o["ev"], o["contribution"]
        if not count:
            check(ev is None and contribution == 0, "empty branch given value")
            continue
        check(ev is not None and -hero["stack"]-1e-7 <= ev <= upper+1e-7, "impossible branch EV")
        check(near(ev*count/n, contribution), "conditional mean confused with EV contribution")
        if o["kind"] == "fold":
            check(ev <= 0, "profitable preflop fold")
        if o["kind"] == "uncontested":
            check(ev >= pos["pot"]-1e-7, "uncontested win missed committed chips")
            if row["action"] == "all_in":
                check(near(ev, pos["pot"]), "uncontested shove value")
        between += count * (ev-row["ev"])**2
    check(near(math.fsum(o["contribution"] for o in outcomes), row["ev"]), "branch contributions disagree")
    # Total sum of squares cannot be smaller than its between-group component.
    total = row["se"]**2 * n * (n-1)
    check(between <= total or near(between, total), "branch means incompatible with paired sample SE")
    if row["action"] == "fold":
        check(counts[0] == n and not decisions, "fold generated subsequent decisions")
    elif row["action"] == "all_in":
        check(not counts[0], "hero folded after shoving")
        # A shorter hero may still watch two deeper players play a side pot.
        deeper = sum(s["state"] == "active" and s["stack"]+s["paid"] > cap for s in pos["seats"])
        if deeper < 2:
            check(not counts[3], "postflop action without two covering opponents")
    return dict(rate=[c/n for c in counts], contribution_bb=[o["contribution"]/bb for o in outcomes],
                opponent_jam_rate=jams/n, decisions=decisions, untrained=missing,
                untrained_rate=missing/decisions if decisions else None)


def trial(post, case, seed, training_seed, samples, require_trace):
    # Reuse all preflop_reliability checks, including exact set equality for
    # the menu and reindexing BOTH axes of the paired uncertainty matrices.
    reply = {}

    def request(path, query):
        raw, elapsed = post(path, dict(query, training_seed=training_seed))
        reply.update(raw)
        return raw, elapsed

    q = case["input"]
    t = observe(request, case["id"], q, seed, samples, case)
    verify_price(case)
    model, baseline = reply["adaptive"], reply["evaluation"]
    check(model["training_seed"] == training_seed and baseline["seed"] == seed, "changed seed")
    check(reply["hero"] == q["hero"], "changed hand")
    idx = {key(a): i for i, a in enumerate(model["actions"])}
    ids = [idx[key(a)] for a in case["menu"]]
    rows = [model["actions"][i] for i in ids]
    base = [baseline["actions"][i] for i in ids]
    supplied = ["breakdown" in a for a in rows]
    check(all(supplied) or (not require_trace and not any(supplied)), "missing adaptive breakdown")
    bb = q["bb"]
    t.update(training_seed=training_seed, model_ms=model["elapsed_ms"],
             all_fold_frequency=[a["all_fold_frequency"] for a in rows],
             rollout=dict(range_model=baseline["range_model"], ev_bb=[a["ev"]/bb for a in base],
                          difference_se_bb=[[a["difference_se"][i]/bb for i in ids] for a in base]))
    if all(supplied):
        t["branches"] = [trace(a, reply["position"], samples, bb) for a in rows]
    return t


def rollout_cross(case):
    # Hold each learned root strategy unchanged. Substitute a common base
    # rollout value vector for both roots at each reference version/seed.
    views = {}
    for name, version in case["versions"].items():
        views[name] = dict(trials=[dict(t, **t["rollout"]) for t in version["trials"]])
    return cross_scores(dict(versions=views))


def action_means(metrics, menu):
    rows = []
    trials = metrics["trials"]
    check(len({"branches" in t for t in trials}) == 1, "inconsistent branch coverage across seeds")
    for i, move in enumerate(menu):
        summary = dict(**move, frequency=fmean(t["weights"][i] for t in trials),
                       ev_bb=fmean(t["ev_bb"][i] for t in trials),
                       rollout_ev_bb=fmean(t["rollout"]["ev_bb"][i] for t in trials),
                       all_fold_frequency=fmean(t["all_fold_frequency"][i] for t in trials))
        if "branches" in trials[0]:
            parts = [t["branches"][i] for t in trials]
            for field in ("rate", "contribution_bb"):
                summary[field] = [fmean(p[field][j] for p in parts) for j in range(len(OUTCOMES))]
            summary["opponent_jam_rate"] = average(parts, "opponent_jam_rate")
            decisions = sum(p["decisions"] for p in parts)
            summary["untrained_rate"] = sum(p["untrained"] for p in parts)/decisions if decisions else None
        rows.append(summary)
    return rows


def finish(case, seeds, tables):
    versions = case["versions"]
    case["cross"] = cross_scores(case)
    case["rollout_cross"] = rollout_cross(case)
    if "previous" in versions:
        pairs = zip(versions["previous"]["trials"], versions["current"]["trials"], strict=True)
        case["paired_tv"] = [variation(a, b) for a, b in pairs]
        if len(seeds) >= 3:
            case["sensitivity"] = contrast(case, seeds)
            case["rollout_sensitivity"] = contrast(dict(case, cross=case["rollout_cross"]), seeds)
    if not tables:
        for version in versions.values():
            for t in version["trials"]:
                data = json.dumps(t.pop("table"), sort_keys=True, separators=(",", ":"))
                t["table_sha256"] = hashlib.sha256(data.encode()).hexdigest()


def scorecard(cases, binaries):
    result = summarize(cases, binaries)
    rollout = summarize([dict(c, cross=c["rollout_cross"]) for c in cases], binaries)
    result["rollout_cross"] = rollout["cross"]
    result["rollout_cross_by_reference"] = rollout["cross_by_reference"]
    for name, summary in result["versions"].items():
        summary["breakdown"] = all("branches" in t for c in cases for t in c["versions"][name]["trials"])
        for field in ("mean_hero_tv", "mean_loss_bb", "mean_http_ms"):
            worst = max(cases, key=lambda c: c["versions"][name][field])
            summary["max_"+field] = dict(id=worst["id"], value=worst["versions"][name][field])
    if "previous" in binaries:
        for field in ("cross", "rollout_cross"):
            rows = [dict(id=c["id"], **c[field]["pooled"]) for c in cases]
            result[field]["worst_case"] = min(rows, key=lambda row: row["delta_ev_bb"])
            result[field]["lower_ev_count"] = sum(r["delta_ev_bb"] < 0 for r in rows)
            for name, summary in result[field+"_by_reference"].items():
                worst = min(cases, key=lambda c: c[field]["by_reference"][name]["delta_ev_bb"])
                summary["worst_case"] = dict(id=worst["id"], **worst[field]["by_reference"][name])
        result["paired_hero_tv"] = fmean(p["hero_tv"] for c in cases for p in c["paired_tv"])
        result["paired_combo_tv"] = fmean(p["combo_tv"] for c in cases for p in c["paired_tv"])
        result["opposite_model_signs"] = [c["id"] for c in cases if
            c["cross"]["pooled"]["delta_ev_bb"] * c["rollout_cross"]["pooled"]["delta_ev_bb"] < 0]
    return result


def main():
    p = argparse.ArgumentParser(description=__doc__)
    default = ROOT / "target/release" / ("pokerlab.exe" if os.name == "nt" else "pokerlab")
    p.add_argument("--current", type=Path, default=Path(os.environ.get("POKERLAB_BIN", default)))
    p.add_argument("--previous", type=Path, help="Reference build, normally v0.18.0")
    p.add_argument("--cases", help="D01,D05,... or first N positions")
    p.add_argument("--samples", default=2000, type=int, help="Independent holdout deals per training run")
    p.add_argument("--repeat", default=3, type=int, help="Number of training/evaluation seed pairs")
    p.add_argument("--seed-offset", default=0, type=int, help="Skip N pairs for an independent follow-up")
    p.add_argument("--tables", action="store_true", help="Retain all 169 policy rows in addition to distances")
    p.add_argument("--output", type=Path, help="New JSON file, never overwritten")
    p.add_argument("--legacy-smoke", action="store_true", help="Permit a standalone pre-breakdown build")
    args = p.parse_args()
    if args.repeat < 2 or args.seed_offset < 0 or not 8 <= args.samples <= 10000:
        p.error("need >=2 seed pairs, nonnegative offset and 8..10000 samples")
    if args.output and args.output.exists():
        p.error("select a new output file")
    if args.legacy_smoke and args.previous:
        p.error("--legacy-smoke is for a single old build")
    binaries = {"current": args.current.resolve()}
    if args.previous:
        binaries["previous"] = args.previous.resolve()
    ids = range(args.seed_offset, args.seed_offset+args.repeat)
    seeds = [58001 + 104729*i for i in ids]
    training = [159853 + 104729*i for i in ids]
    check(len(set(seeds+training)) == 2*args.repeat and training[-1] < 2**53, "invalid seeds")
    cases = [dict(id=tag, input=q, versions={}) for tag, q in fixtures(args.cases).items()]
    report = dict(cases=cases, seeds=seeds, training_seeds=training, samples=args.samples, budget_ms=2000,
                  fixture_sha256=FROZEN, outcomes=OUTCOMES,
                  binary_sha256={name: hashlib.sha256(path.read_bytes()).hexdigest()
                                 for name, path in binaries.items()},
                  interpretation=[
                      "Frozen panel. Individual positions, seeds and reference versions have equal weight.",
                      "All action vectors follow menu order. Branch vectors follow outcomes order.",
                      "Rate and contribution use all evaluation deals. Untrained rate is per later decision.",
                      "TV is half the L1 distance. Shared classes use 6/4/12 pair/suited/offsuit combinations.",
                      "Cross uses adaptive EV on other seed pairs. Rollout_cross uses baseline EV instead.",
                      "Delta = current minus previous root value in BB on the same reference vector.",
                      "Loss = highest sampled EV minus weighted root EV, subject to selection bias.",
                      "Rows share seeds. Conditional SE describes sampling of fixed reference policies only.",
                      "Leave-one-seed-out removes each pair on both axes. This does not remove model bias.",
                      "Timings include HTTP and server work. These models do not establish equilibrium or profit."])
    for name, binary in binaries.items():
        with server(binary) as post:
            for case in cases:
                trials = [trial(post, case, s, t, args.samples, name == "current" and not args.legacy_smoke)
                          for s, t in zip(seeds, training, strict=True)]
                version = case["versions"][name] = stability(trials)
                version["actions"] = action_means(version, case["menu"])
                print(f"{case['id']} {name}   hero TV {version['mean_hero_tv']:.4f}"
                      f"   combo TV {version['mean_combo_tv']:.4f}   HTTP {version['mean_http_ms']:.0f} ms",
                      flush=True)
    for case in cases:
        finish(case, seeds, args.tables)
    report["summary"] = scorecard(cases, binaries)
    if args.output:
        with args.output.open("x", encoding="utf-8") as dst:
            json.dump(report, dst, allow_nan=False, ensure_ascii=False, separators=(",", ":"))
            dst.write("\n")
    print(json.dumps(report["summary"], allow_nan=False))


if __name__ == "__main__":
    main()
