"""Test 2,000 vs 32,768-deal decisions on untouched 131,072-deal evaluations.

  python -B tests/precision_quality.py --plan --panel main
  python -B tests/precision_quality.py --binary ./pokerlab --library target/preflop-library --panel main --output main.json
  python -B tests/precision_quality.py --verify main.json

Repeat with --panel confirm for the disjoint second panel. Only the immediate
choice changes. All continuations and the fit stay frozen. Gains compare the
two choices on the same held-out deals, never the two selection estimates.
"""
import argparse
import json
import math
import os
from pathlib import Path
from statistics import NormalDist, median

from library_parity import (SMALL, STANDARD, check_catalog, digest, distinct, encode,
                            manifest, post, read_index)
from preflop_policy import CLASSES, check, check_switches, hero_class, near, verify_policy


FORMAT = "preflop_precision_quality_v1"
BUDGETS = (2000, 32768, 131072)
SEEDS = {"main": 843_520_731, "confirm": 976_462_619}
FROZEN = {
    "main": "3cdbdd7975bfa8ac4512fd265fbad9e237a02ee7b4ce7d3949ee3690b1ed4508",
    "confirm": "2d0b9152abe4a17f2cd2834cb686650e04316e379e24b57a06fa67d6878b24ec",
}
SERIOUS_BB = 0.5
# Frozen before the first query. One line per table size, four concrete hands
# each. No substitutions, strength filters, pilot exclusions or result gates.
PANEL = {
    "main": (
        "cash-seat0:Jh8h face12-s6:Ac6s three-s3:TdTs rejam-s4:KcQd",
        "cash-seat1:Ad5d flat-s3:8s7s squeeze-s6:AhQc shove-s1:5c5h",
        "cash-seat2:Ks9d limps-s5:QsJd face-s0:ThTc multi-s8:6d5d",
        "cash-seat0:9h9c face10-s11:KhJh three-s2:AcTs overcall-s7:AsQh",
        "cash-seat3:Qh8h flat-s3:7d7s four-s9:AhKd rejam-s4:JdTc",
        "cash-seat1:AsJc limp-s2:Kd7d multi-s7:8c8h squeeze-s5:QcQd",
        "cash-seat4:7h6h isolate-s10:KcJs face-s1:As8d three-s3:9d9s",
        "cash-seat2:KsQs face-s0:5h5s limps-s5:QdTc four-s9:AcKh",
    ),
    "confirm": (
        "open-s11:Ts6c blinds-s10:8d7d wide-s8:KhQh shove-s1:Ah4s",
        "cash-seat0:QhTs limps-s5:4s4c cold-s6:AsJs rejam-s4:AdQc",
        "cash-seat1:5h5c isolate-s10:Jd9s three-s2:KdQd overcall-s7:AcJc",
        "cash-seat3:6s5s flat-s3:KcTd squeeze-s5:JsJh shove-s1:As7h",
        "cash-seat1:Ah9h limp-s2:Qs9c multi-s8:9c9s face-s1:KhJc",
        "cash-seat4:Ad8c face-s0:QdJd three-s3:8s8d four-s8:AsKs",
        "cash-seat2:ThTs limps-s5:Td9d flat-s3:AcQh squeeze-s6:JsJc",
        "cash-seat6:Kc8c isolate-s10:7s7d multi-s7:JhTh three-s2:AdKs",
    ),
}


def tasks(panel):
    catalog = {item["id"]: item["request"] for item in manifest.generate("standard")}
    cases, used = [], set(SMALL + STANDARD)
    for name, lines in PANEL.items():
        for seats, line in enumerate(lines, 2):
            check(len(line.split()) == 4, "incomplete stratum")
            for pair in line.split():
                short, hero = pair.split(":")
                tag = f"p{seats}-{short}"
                check(tag not in used and catalog[tag]["players"] == seats, "repeated position")
                used.add(tag)
                if name != panel:
                    continue
                q = dict(catalog[tag], hero=hero, inspect=True, adaptive=True, training_seed=42,
                         seed=SEEDS[panel] + 400_009*len(cases))
                actors, pos = manifest.replay(q)
                cases.append(dict(id=tag, request=q, actors=actors, position=pos,
                                  choices=manifest.expected_menu(q, pos)))
    check(len(cases) == 32 and digest(encode(cases)) == FROZEN[panel], "changed registered plan")
    return cases


def query(case, samples):
    if samples == BUDGETS[0]:
        return dict(case["request"], max_samples=samples, budget_ms=2000)
    return dict(case["request"], precision_samples=samples)


def capture(conn, task):
    # Simulate opening the answer, asking for higher precision, then collecting
    # a separate holdout. The latter must never be used to retry or choose.
    case = dict(task, runs=[])
    for n in BUDGETS:
        q = query(task, n)
        r, ns = post(conn, "preflop_drill", q)
        check(r["inspected"] is True and r["hero"] == q["hero"] and "answer" not in r
              and all(r[k] == task[k] for k in ("position", "actors", "choices")), "changed question")
        if n == BUDGETS[0]:
            verify_policy(task["id"], q, r, require_breakdown=True, require_switches=True)
            p = r["adaptive"]
        else:
            check(set(r) == {"position", "actors", "hero", "choices", "inspected", "precision"},
                  "unexpected precision response")
            p = r["precision"]
        check(p.get("policy_source") == "library", f"{task['id']}: library miss")
        sha = digest(encode(p))
        table = p.pop("table")
        check(encode(case.setdefault("table", table)) == encode(table), "fit changed between queries")
        case["runs"].append(dict(request=q, http_ns=ns, sha256=sha, result=p))
    return case


def collect(binary, library, panel):
    meta, rows = read_index(library)
    check(meta["tier"] in ("standard", "full"), "use the standard or full library")
    exe = digest(binary.read_bytes())
    cases = []
    with manifest.local_server(binary, "--preflop-library", str(library.resolve()), timeout=240) as conn:
        check_catalog(conn, rows)
        for task in tasks(panel):
            case = capture(conn, task)
            validate(case, task)
            cases.append(case)
            ms = [round(row["http_ns"]/1e6) for row in case["runs"]]
            print(f"{panel} {len(cases):02} {case['id']} {task['request']['hero']} {ms} ms", flush=True)
    check(digest(binary.read_bytes()) == exe and read_index(library)[0] == meta, "inputs changed")
    return dict(format=FORMAT, panel=panel, manifest_sha256=FROZEN[panel], library=meta,
                binary_sha256=exe, cases=cases)


def dot(a, b):
    return math.fsum(x*y for x, y in zip(a, b, strict=True))


def verify_moments(ev, se, d, weights, mix, reps):
    k = len(weights)
    check(len(ev) == len(se) == len(d) == k and all(len(row) == k for row in d),
          "bad moment dimensions")
    check(near(dot(weights, ev), mix), "mixed mean disagrees with action values")
    for i, j in enumerate(reps):
        check(se[i] >= 0 and ev[i] == ev[j] and se[i] == se[j] and d[i] == d[j] and d[i][i] == 0,
              "wrong alias or diagonal")
        for t in range(i):
            check(d[i][t] == d[t][i] and 0 <= d[i][t] <= se[i]+se[t]+1e-7
                  and abs(se[i]-se[t])-1e-7 <= d[i][t], "impossible paired error")


def precision(p, weights):
    r, reps, n = p["actions"], p["representative_indices"], p["samples"]
    ev, se, d = ([a[k] for a in r] for k in ("ev", "se", "difference_se"))
    verify_moments(ev, se, d, weights, p["mix_ev"], reps)
    correction = math.fsum(weights[i]*weights[j]*d[i][j]**2
                           for i in range(len(weights)) for j in range(i))
    check(p["mix_se"] >= 0 and near(p["mix_se"]**2, dot(weights, (x*x for x in se))-correction),
          "bad mixture SE")
    for line, error in zip(d, p["vs_mix_se"], strict=True):
        check(error >= 0 and near(error**2, dot(weights, (x*x for x in line))-correction),
              "bad contrast with the mixture")

    # For two equal halves, combine within-block and between-block squared
    # deviations. Each squared SE represents SSE / [m(m-1)], not variance.
    left, right = p["halves"]
    m = n//2
    for h in (left, right):
        check(set(h) == {"ev", "se", "difference_se", "mix_ev"}, "wrong half fields")
        verify_moments(h["ev"], h["se"], h["difference_se"], weights, h["mix_ev"], reps)
    def pooled(x, y, sx, sy):
        return math.sqrt((m*(m-1)*(sx*sx+sy*sy) + (m/2)*(x-y)**2)/(n*(n-1)))
    x, y = left["ev"], right["ev"]
    for i in range(len(weights)):
        check(near(ev[i], (x[i]+y[i])/2)
              and near(se[i], pooled(x[i], y[i], left["se"][i], right["se"][i])), "halves disagree")
        for j in range(i):
            check(near(d[i][j], pooled(x[i]-x[j], y[i]-y[j],
                                       left["difference_se"][i][j], right["difference_se"][i][j])),
                  "halves disagree on paired SE")


def representatives(task):
    pos, menu = task["position"], task["choices"]
    eligible = [s["bet"]+s["stack"] for i, s in enumerate(pos["seats"])
                if i != pos["actor"] and s["state"] == "active"]
    return [menu.index({"action": "all_in", "to": 0})
            if c["action"] == "raise_to" and c["to"] >= max(eligible, default=0) else i
            for i, c in enumerate(menu)]


def validate(case, task):
    check(encode({k: case[k] for k in task}) == encode(task), "changed case")
    reps = representatives(task)
    adjustment = 256 if any(task["choices"][i]["action"] == "raise_to" for i in reps) else 0
    table = case["table"]
    check(len(table) == 169 and {r["class"] for r in table} == CLASSES and
          sum(t["visits"] for t in table) == 65536, "bad table")
    for t in table:
        check(type(t["visits"]) is int and t["visits"] >= 0, "invalid visit count")
        check((t["before_adjustment"] is not None) == bool(adjustment and t["visits"]),
              "unexpected adjustment")
        for v in (t["frequencies"], t["before_adjustment"]):
            if v is None:
                continue
            if not t["visits"]:
                check(v == [], "unvisited class must not have a policy")
                continue
            check(len(v) == len(reps) and near(math.fsum(v), 1) and all(0 <= x <= 1 for x in v)
                  and all(i == j or v[i] == 0 for i, j in enumerate(reps)), "bad class weights")
    hero = hero_class(task["request"]["hero"])
    weights = next(r["frequencies"] for r in table if r["class"] == hero)
    for run, n in zip(case["runs"], BUDGETS, strict=True):
        q, p = run["request"], run["result"]
        check(encode(q) == encode(query(task, n)) and "table" not in p and
              digest(encode(dict(p, table=table))) == run["sha256"], "changed request, fit or estimates")
        check(p["method"] == "preflop_mccfr" and p["training_seed"] == 42 and p["seed"] == q["seed"]
              and p["samples"] == n and p["train_samples"] == 65536 and p["policy_source"] == "library"
              and p["adjustment_per_class"] == adjustment and p["representative_indices"] == reps,
              "wrong model, seed or sample count")
        check(run["http_ns"] > 0 and 0 <= p["elapsed_ms"] <= run["http_ns"]/1e6+1, "wrong clocks")
        rows = p["actions"]
        check([dict(action=r["action"], to=r["to"]) for r in rows] == task["choices"]
              and [r["frequency"] for r in rows] == weights, "changed actions or fit")
        check_switches(p)
        for i, r in enumerate(rows):
            check(r["se"] >= 0 and len(r["difference_loo"]) == len(r["difference_se"]) == len(rows),
                  "wrong contrast dimensions")
            for j, other in enumerate(rows):
                lo, hi = r["difference_loo"][j]
                check([-hi, -lo] == other["difference_loo"][i] and
                      lo-1e-7 <= r["ev"]-other["ev"] <= hi+1e-7 and
                      (i != j or lo == hi == 0), "inconsistent leave-one-out interval")
        if n != BUDGETS[0]:
            precision(p, weights)
        else:
            ev, se, d = ([r[k] for r in rows] for k in ("ev", "se", "difference_se"))
            verify_moments(ev, se, d, weights, dot(weights, ev), reps)


def decision(case):
    regular, precise, hold = (r["result"] for r in case["runs"])
    keep = [i for i, j in enumerate(representatives(case)) if i == j]
    k, bb = len(keep), case["request"]["bb"]
    # One-sided normal approximation, Bonferroni for every ordered pair at
    # this spot, including competitors chosen after seeing the holdout.
    z = NormalDist().inv_cdf(1 - 0.05/(k*(k-1)))
    tests = hold["actions"]

    def assess(policy):
        rows = policy["actions"]
        i = max(keep, key=lambda j: rows[j]["ev"])
        row = tests[i]
        loss = max(tests[j]["ev"]-row["ev"] for j in keep)/bb
        lower = max(tests[j]["ev"]-row["ev"]-z*row["difference_se"][j] for j in keep)/bb
        selection_mix = math.fsum(r["ev"]*r["frequency"] for r in rows)
        return dict(index=i, choice=case["choices"][i],
                    selection_vs_mix_bb=(rows[i]["ev"]-selection_mix)/bb,
                    holdout_ev_bb=row["ev"]/bb, vs_mix_bb=(row["ev"]-hold["mix_ev"])/bb,
                    vs_mix_se_bb=hold["vs_mix_se"][i]/bb, observed_loss_bb=loss,
                    max_lower_gap_bb=lower, observed_serious=loss > SERIOUS_BB,
                    supported_serious=lower > SERIOUS_BB,
                    matches_holdout_top=loss == 0,
                    action_rmse_bb=math.sqrt(math.fsum(((rows[j]["ev"]-tests[j]["ev"])/bb)**2
                                                       for j in keep)/k),
                    action_rms_se_bb=math.sqrt(math.fsum((rows[j]["se"]/bb)**2 for j in keep)/k))

    before, after = assess(regular), assess(precise)
    i, j = before["index"], after["index"]
    return dict(id=case["id"], regular=before, precise=after, changed=i != j,
                gain_bb=(tests[j]["ev"]-tests[i]["ev"])/bb, paired_se_bb=tests[i]["difference_se"][j]/bb,
                halves_gain_bb=[(h["ev"][j]-h["ev"][i])/bb for h in hold["halves"]],
                mix_bb=hold["mix_ev"]/bb, mix_se_bb=hold["mix_se"]/bb)


def means(rows, keys):
    return {k: math.fsum(r[k] for r in rows)/len(rows) for k in keys}


def paired_se(rows, key):
    return math.sqrt(math.fsum(r[key]**2 for r in rows))/len(rows)


def summarize(doc):
    panel, meta = doc["panel"], doc["library"]
    check(doc["format"] == FORMAT and doc["manifest_sha256"] == FROZEN[panel]
          and meta["tier"] in ("standard", "full") and meta["public_sha256"] == manifest.PUBLIC_DIGEST[meta["tier"]],
          "wrong plan or library")
    for h in (doc["binary_sha256"], meta["index_sha256"]):
        check(len(h) == 64 and bytes.fromhex(h).hex() == h, "invalid fingerprint")
    rows = []
    for case, task in zip(doc["cases"], tasks(panel), strict=True):
        validate(case, task)
        rows.append(decision(case))
    n = len(rows)
    summary = dict(positions=n, library_hits=3*n, changed=sum(r["changed"] for r in rows),
                   severe_threshold_bb=SERIOUS_BB,
                   **means(rows, ["gain_bb", "mix_bb"]), conditional_se_bb=paired_se(rows, "paired_se_bb"),
                   mix_se_bb=paired_se(rows, "mix_se_bb"))
    summary["halves_gain_bb"] = [math.fsum(r["halves_gain_bb"][i] for r in rows)/n for i in (0, 1)]
    loo = [(n*summary["gain_bb"]-r["gain_bb"])/(n-1) for r in rows]
    summary["leave_one_out_bb"] = [min(loo), max(loo)]
    for name in ("regular", "precise"):
        group = [r[name] for r in rows]
        summary[name] = dict(**means(group, ["holdout_ev_bb", "selection_vs_mix_bb", "vs_mix_bb",
                                              "observed_loss_bb", "observed_serious", "supported_serious",
                                              "matches_holdout_top", "action_rmse_bb", "action_rms_se_bb"]),
                             vs_mix_se_bb=paired_se(group, "vs_mix_se_bb"))
    costs = {}
    for i, samples in enumerate(BUDGETS):
        runs = [case["runs"][i] for case in doc["cases"]]
        http = sorted(r["http_ns"]/1e6 for r in runs)
        engine = sorted(r["result"]["elapsed_ms"] for r in runs)
        costs[str(samples)] = dict(median_http_ms=median(http), p95_http_ms=http[math.ceil(n*0.95)-1],
                                   total_http_ms=math.fsum(http), median_model_ms=median(engine),
                                   p95_model_ms=engine[math.ceil(n*0.95)-1])
    return dict(evidence_sha256=digest(encode({k: v for k, v in doc.items() if k != "summary"})),
                equal_spot_mean=summary, costs=costs, by_spot=rows,
                notes=[
                    "First maximum among distinct representative actions. Positive gain means the "
                    "32768 pick earned more than the 2000 pick on the same 131072 independent deals.",
                    "Paired SE conditions on both picks, estimated policies and fixed spots. Holdout "
                    "halves and leave-one-out ranges are diagnostics, not independent repeats.",
                    "Observed loss and matching the noisy holdout leader are descriptive. Serious means "
                    "over 0.5 BB. Supported requires a lower bound above 0.5 after one-sided normal "
                    "Bonferroni correction over ordered pairs at this spot only, not across all spots.",
                    "Action RMSE averages within-spot errors relative to noisy holdout EV. It includes "
                    "holdout error. No claim about exploitability, true opponents or unseen positions.",
                    "Sequential loopback. Ordinary HTTP includes baseline work and first lookup. "
                    "Precision follows it on a warmed server. No claim about throughput."])


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--verify", type=Path)
    mode.add_argument("--plan", action="store_true")
    parser.add_argument("--panel", choices=tuple(PANEL))
    parser.add_argument("--output", type=Path)
    parser.add_argument("--library", type=Path)
    parser.add_argument("--binary", type=Path)
    args = parser.parse_args()
    if args.verify:
        if args.panel or args.output:
            parser.error("--verify reads an existing panel")
        report = json.loads(args.verify.read_bytes(), object_pairs_hook=distinct)
        if args.binary:
            check(digest(args.binary.read_bytes()) == report["binary_sha256"], "wrong executable")
        if args.library:
            check(read_index(args.library)[0] == report["library"], "wrong library")
        check(encode(report["summary"]) == encode(summarize(report)), "stored results changed")
    elif args.plan:
        if args.output or args.binary or args.library:
            parser.error("--plan only prints the pre-registered tasks")
        panel = args.panel or "main"
        print(json.dumps(dict(panel=panel, sha256=FROZEN[panel], budgets=BUDGETS,
                              serious_bb=SERIOUS_BB, tasks=tasks(panel)), indent=2))
        return
    else:
        binary = args.binary or os.getenv("POKERLAB_BIN")
        if not args.library or not binary or not args.output or args.output.exists():
            parser.error("provide --binary or POKERLAB_BIN, --library and a new --output")
        report = collect(Path(binary), args.library, args.panel or "main")
        report["summary"] = summarize(report)
        with args.output.open("xb") as f:
            f.write(encode(report) + b"\n")
    print(json.dumps({k: report["summary"][k] for k in ("equal_spot_mean", "costs")}, indent=2))


if __name__ == "__main__":
    main()
