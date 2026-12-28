"""Evaluate frozen opening choices against independent refits.

  python -B tests/refit_quality.py --plan --panel main
  python -B tests/refit_quality.py --panel main --binary ./pokerlab --library target/preflop-library --output main.json
  python -B tests/refit_quality.py --verify main.json

Use --panel holdout for the second blind panel. The supplemental --panel
broadway repeats main's public spots with four fixed hands. The two transfer
profiles never select an action. No gain, rank order or sign is a pass criterion.
"""
import argparse
from hashlib import sha256
from itertools import combinations
import json
import math
from pathlib import Path
from statistics import median

from library_parity import (check_catalog, digest, distinct, encode, manifest, post,
                            read_index)
from precision_quality import dot, precision, representatives, verify_moments
from preflop_policy import CLASSES, check, check_switches, hero_class, near
from refit_positions import DRAW_SHA256, positions


FORMAT = "refit_quality_v1"
BROADWAY = ("AsKd", "KhQc", "JsTs", "QcQh")
PANEL_HASH = {**DRAW_SHA256, "broadway": "b519b8ffdebce777908277f96e29e60a584467483f2ff8d542b4fc01946b8bea"}
FROZEN = {
    "main": "29bf7f5ba33891602ba562c063d4745223cc5cd9727a41828a5160ca12c5f539",
    "holdout": "8f4563c1c52e786f6ac1110140559f536bbb84f7cd149946c0f4b3ea8262a9ab",
    "broadway": "1ba69a55265e5faafeee2fa4914d93a8926dd3d3f413faa17d1b6446d5770592",
}
SELECTION, VALIDATION = 32768, 131072
RULES = ("minimax", "mean_pick", "first_pick", "mean_mix", "first_mix")
STAGES = ("selection", "validation", "transfer")
CHECKS = ("first_selection", "first_validation", "transfer_1", "transfer_2")
NOTES = [
    "Only the current move changes. first_pick and mean_pick maximize the first and "
    "mean 32768 EVs, first menu representative on ties. first_mix and mean_mix use "
    "trained frequencies. minimax uses the certified three-profile solution.",
    "Selection reuses the optimization deals. Validation changes deals for those "
    "three models. Transfer uses two new fits and fresh deals. Both use 131072 per "
    "profile. The first two precision checks repeat profile zero, not extra observations.",
    "Loss is the estimated best pure EV in that profile minus mixed EV, in BB. Worst "
    "means max within each spot, then average over the 16 spots. Maxima of estimates "
    "can be optimistic. Max over three models and max over two have different scales.",
    "In X_minus_Y, positive gain and positive worst-loss reduction favor X. Paired "
    "SE conditions on fitted models, decisions and fixed spots. It includes only "
    "transfer deal noise, not refit or spot uncertainty. No SE assigned to maxima.",
    "Counts of profile comparisons describe paired situations, not independent "
    "questions. Two-SE signs are descriptive. No multiple-testing claims, population "
    "rates or exploitability. The LP certificate covers only the selection matrix.",
]


def panel_positions(panel):
    if panel != "broadway":
        return positions(panel)
    # Freeze the public order without reusing a deal seed for a hand we chose.
    spots = [dict(id=row["id"], request=dict(row["request"], hero=BROADWAY[i % len(BROADWAY)]))
             for i, row in enumerate(positions("main"))]
    check(digest(encode(spots)) == PANEL_HASH[panel], "changed supplemental positions")
    return spots


def supplement(panel):
    if panel != "broadway":
        return {}
    shared_classes = [a["id"] for a, b in zip(positions("main"), panel_positions(panel), strict=True)
                      if hero_class(a["request"]["hero"]) == hero_class(b["request"]["hero"])]
    return dict(supplement=dict(
        public_panel="main", public_panel_sha256=DRAW_SHA256["main"], shared_positions=16,
        panel_sha256=PANEL_HASH[panel], requests_sha256=FROZEN[panel],
        cycle=list(BROADWAY), same_class_at_same_spot=shared_classes,
        method="Supplement added after reviewing main, fixed before evaluating these hands. "
               "Replace only hero in each ordered spot using the four-hand cycle, retaining any "
               "class repeats. Evaluation and transfer seeds use the broadway domain. "
               "Public positions and three selection fits are shared with main. "
               "Do not pool these panels as independent samples."))


def profile_seeds(request, i):
    return ((request["training_seed"] + i*0x3c6ef373) % 2**53,
            (request["seed"] + i*0x9e3779b9) % 2**53)


def tasks(panel):
    result = []
    seen = set()
    for spot in panel_positions(panel):
        def seed(role):
            raw = sha256(f"rr.refit.quality.v1/{panel}/{spot['id']}/{role}".encode("ascii"))
            return int.from_bytes(raw.digest()[:6], "big")
        base = dict(spot["request"], adaptive=True, inspect=True, training_seed=42, seed=seed("base"))
        actors, pos = manifest.replay(base)
        requests = dict(robust=dict(base, robust=True),
                        first_selection=dict(base, precision_samples=SELECTION),
                        first_validation=dict(base, precision_samples=VALIDATION))
        for role in CHECKS[2:]:
            requests[role] = dict(base, precision_samples=VALIDATION,
                                  training_seed=seed(role+"/fit"), seed=seed(role+"/eval"))
        fixed = [profile_seeds(base, i) for i in range(3)]
        new = [profile_seeds(requests[r], 0) for r in CHECKS[2:]]
        unique = [*sum(new, ()), *(ev for _, ev in fixed)]
        if "deal_seed" in spot:
            unique.append(spot["deal_seed"])
        check(len(set(unique)) == len(unique) and set(unique).isdisjoint(seen)
              and set(unique).isdisjoint(t for t, _ in fixed), "seed collision")
        seen.update(unique)
        result.append(dict(id=spot["id"], position=pos, actors=actors,
                           choices=manifest.expected_menu(base, pos), requests=requests))
    check(digest(encode(result)) == FROZEN[panel], "changed requests or random streams")
    return result


def capture(conn, spec):
    runs, tables = {}, {}
    for role in ("robust", *CHECKS):
        q = spec["requests"][role]
        data, elapsed = post(conn, "preflop_drill", q)
        field = "robust" if role == "robust" else "precision"
        check(set(data) == {"hero", "position", "actors", "choices", "inspected", field}
              and data["inspected"] is True and data["hero"] == q["hero"]
              and all(data[k] == spec[k] for k in ("position", "actors", "choices")),
              f"{spec['id']}/{role}: changed public position or contract")
        p = data[field]
        h = digest(encode(p))
        if field == "precision":
            table = p.pop("table")
            key = str(q["training_seed"])
            check(encode(tables.setdefault(key, table)) == encode(table), "repeat changed training")
        runs[role] = dict(result=p, sha256=h, http_ns=elapsed)
    return dict(spec, runs=runs, tables=tables)


def probability(v, reps):
    check(len(v) == len(reps) and all(0 <= x <= 1 for x in v)
          and abs(math.fsum(v)-1) <= 1e-9 and all(i == r or v[i] == 0 for i, r in enumerate(reps)),
          "invalid distribution or double counted alias")


def paired_se(x, y, d):
    # The contrast c=x-y has zero total weight. Its variance equals
    # -1/2 sum_ij c_i c_j Var(EV_i-EV_j) on these common evaluation deals.
    c = [a-b for a, b in zip(x, y, strict=True)]
    # Float ** 2 calls the platform's pow, which can differ by one ULP.
    # Multiply first so the serialized standard errors reproduce exactly.
    v = -math.fsum(c[i]*c[j]*(d[i][j]*d[i][j]) for i in range(len(c)) for j in range(i))
    check(v >= -1e-8, "inconsistent paired variance")
    return math.sqrt(max(0., v))


def pure(i, size):
    return [float(i == j) for j in range(size)]


def certificate(p, keep):
    # Primal feasible strategy bounds the optimum from above. The adversary's
    # distribution over the three rows bounds it from below for every action.
    values = [r["selection_ev"] for r in p["profiles"]]
    regret = [[max(v[j] for j in keep)-x for x in v] for v in values]
    strategy, dual = p["strategy"], p["model_weights"]
    row_loss = [dot(row, strategy) for row in regret]
    column_loss = [dot(dual, (row[j] for row in regret)) for j in keep]
    upper, lower = max(row_loss), min(column_loss)
    check(near(p["max_regret"], upper) and near(p["lower_bound"], lower)
          and near(upper, lower), "primal / dual certificate failed")
    check(near(dot(dual, row_loss), upper), "nonbinding worst profile received mass")
    return upper - lower


def validate_robust(p, task, reps):
    q = task["requests"]["robust"]
    check(p["method"] == "preflop_minimax_regret" and p["seed"] == q["seed"]
          and p["training_seed"] == 42 and p["selection_samples"] == SELECTION
          and p["validation_samples"] == VALIDATION and p["representative_indices"] == reps
          and len(p["profiles"]) == 3, "wrong robust model")
    probability(p["strategy"], reps)
    probability(p["model_weights"], range(3))
    keep = [i for i, j in enumerate(reps) if i == j]
    worst = []
    for i, r in enumerate(p["profiles"]):
        check((r["training_seed"], r["seed"]) == profile_seeds(q, i), "wrong robust stream")
        probability(r["frequencies"], reps)
        v, s = r["selection_ev"], r["selection_se"]
        check(len(v) == len(s) == len(reps) and all(v[j] == v[k] and 0 <= s[j] == s[k]
              for j, k in enumerate(reps)), "bad selection vectors")
        d = r["difference_se"]
        verify_moments(r["ev"], r["se"], d, p["strategy"], r["strategy_ev"], reps)
        for j, error in zip(range(len(reps)), r["vs_strategy_se"], strict=True):
            check(near(error, paired_se(pure(j, len(reps)), p["strategy"], d)), "wrong strategy SE")
            if task["choices"][j]["action"] == "fold":
                check(v[j] == s[j] == r["ev"][j] == r["se"][j] == 0, "changed fold payoff")
        worst.append(max(r["ev"][j] for j in keep) - r["strategy_ev"])
    check(near(max(worst), p["validated_max_regret"]), "wrong fresh-deal regret")
    return certificate(p, keep)


def validate_precision(p, q, spec, reps):
    rows = p["actions"]
    check(p["method"] == "preflop_mccfr" and p["training_seed"] == q["training_seed"]
          and p["seed"] == q["seed"] and p["samples"] == q["precision_samples"]
          and p["train_samples"] == 65536 and p["representative_indices"] == reps
          and (p.get("policy_source") == "library" if q["training_seed"] == 42
               else "policy_source" not in p), "unexpected precision budget, source or stream")
    check([dict(action=r["action"], to=r["to"]) for r in rows] == spec["choices"], "menu drift")
    table = {r["class"]: r for r in p["table"]}
    check(len(p["table"]) == 169 and table.keys() == CLASSES
          and sum(r["visits"] for r in table.values()) == 65536, "incomplete fit")
    adjust = 256 if any(spec["choices"][i]["action"] == "raise_to" for i in reps) else 0
    check(p["adjustment_per_class"] == adjust, "changed adjustment")
    for r in table.values():
        check(type(r["visits"]) is int and r["visits"] >= 0, "invalid visits")
        if r["visits"]:
            probability(r["frequencies"], reps)
        else:
            check(r["frequencies"] == [], "invented class")
        if adjust and r["visits"]:
            probability(r["before_adjustment"], reps)
        else:
            check(r["before_adjustment"] is None, "invented adjustment")
    f = table[hero_class(q["hero"])]["frequencies"]
    check(f == [r["frequency"] for r in rows], "hero frequencies changed")
    check_switches(p)
    precision(p, f)
    for i, a in enumerate(rows):
        for j, (lo, hi) in zip(range(len(rows)), a["difference_loo"], strict=True):
            check([-hi, -lo] == rows[j]["difference_loo"][i]
                  and lo-1e-7 <= a["ev"]-rows[j]["ev"] <= hi+1e-7, "bad deletion interval")
    return dict(frequencies=f, **{k: [r[k] for r in rows] for k in ("ev", "se", "difference_se")})


def validate(case, spec):
    check(encode({k: case[k] for k in spec}) == encode(spec), "non-registered trial")
    runs, queries = case["runs"], spec["requests"]
    check(runs.keys() == queries.keys() and set(case["tables"]) ==
          {str(q["training_seed"]) for q in queries.values()}, "missing fit or run")
    reps = representatives(spec)
    checks = {}
    for role, q in queries.items():
        run = runs[role]
        p = run["result"]
        check(0 <= p["elapsed_ms"] <= run["http_ns"]/1e6+1 and run["http_ns"] > 0, "invalid clock")
        if role != "robust":
            check("table" not in p, "redundant fit")
            p = dict(p, table=case["tables"][str(q["training_seed"])])
            checks[role] = validate_precision(p, q, spec, reps)
        check(digest(encode(p)) == run["sha256"], "changed API response")
    robust = runs["robust"]["result"]
    gap = validate_robust(robust, spec, reps)
    first = robust["profiles"][0]
    check(all(checks["first_selection"][k] == first["selection_"+k] for k in ("ev", "se"))
          and checks["first_selection"]["frequencies"] == first["frequencies"] and
          all(first[k] == v for k, v in checks["first_validation"].items()),
          "first profile disagrees with the two independent precision calls")
    return gap, [checks[k] for k in CHECKS[2:]]


def mean(values):
    values = list(values)
    return math.fsum(values)/len(values)


def mean_se(errors):
    errors = list(errors)
    return math.sqrt(math.fsum(x*x for x in errors))/len(errors)


def pick(values, keep):
    return pure(max(keep, key=values.__getitem__), len(values))


def strategies(robust, keep):
    # No validation or transfer values enter any selection rule.
    profiles = robust["profiles"]
    first = profiles[0]
    def average(field):
        return [mean(col) for col in zip(*(r[field] for r in profiles), strict=True)]
    return dict(minimax=robust["strategy"],
                mean_pick=pick(average("selection_ev"), keep),
                first_pick=pick(first["selection_ev"], keep),
                mean_mix=average("frequencies"),
                first_mix=first["frequencies"])


def grade(case, spec):
    gap, transfer = validate(case, spec)
    obj = case["runs"]["robust"]["result"]
    keep = [i for i, r in enumerate(obj["representative_indices"]) if i == r]
    rules = strategies(obj, keep)
    bb = spec["requests"]["robust"]["bb"]
    datasets = dict(selection=[r["selection_ev"] for r in obj["profiles"]],
                    validation=[r["ev"] for r in obj["profiles"]],
                    transfer=[r["ev"] for r in transfer])
    scores = {}
    for name, x in rules.items():
        scores[name] = {}
        for stage, matrix in datasets.items():
            losses = [(max(v[i] for i in keep)-dot(x, v))/bb for v in matrix]
            scores[name][stage] = dict(mean_loss_bb=mean(losses), worst_loss_bb=max(losses))
    pairs = {}
    for a, b in combinations(RULES, 2):
        x, y = rules[a], rules[b]
        gains = [(dot(x, v)-dot(y, v))/bb for v in datasets["transfer"]]
        errors = [paired_se(x, y, r["difference_se"])/bb for r in transfer]
        delta = scores[b]["transfer"]["mean_loss_bb"]-scores[a]["transfer"]["mean_loss_bb"]
        check(near(mean(gains), delta), "wrong contrast direction")
        pairs[a+"_minus_"+b] = dict(
            gains_bb=gains, paired_se_bb=errors, mean_gain_bb=mean(gains),
            worst_reduction_bb=scores[b]["transfer"]["worst_loss_bb"]-scores[a]["transfer"]["worst_loss_bb"])
    return dict(id=spec["id"], gap_chips=gap, strategies=rules, scores=scores, transfer_pairs=pairs)


def comparisons(rows):
    out = {}
    for label in rows[0]["transfer_pairs"]:
        pairs = [r["transfer_pairs"][label] for r in rows]
        gains = [p["mean_gain_bb"] for p in pairs]
        worst = [p["worst_reduction_bb"] for p in pairs]
        diffs = [(x, s) for p in pairs for x, s in zip(p["gains_bb"], p["paired_se_bb"], strict=True)]
        loo = [mean(gains[:i]+gains[i+1:]) for i in range(len(gains))]
        def counts(values):
            # Roundoff guard only for counting effectively equal EVs.
            return dict(better=sum(x > 1e-10 for x in values), worse=sum(x < -1e-10 for x in values),
                        tied=sum(abs(x) <= 1e-10 for x in values))
        out[label] = dict(mean_gain_bb=mean(gains), conditional_se_bb=mean_se(s for _, s in diffs),
                          spot_counts=counts(gains), profile_counts=counts([x for x, _ in diffs]),
                          profiles_over_two_se=sum(x > 2*s+1e-10 for x, s in diffs),
                          profiles_under_minus_two_se=sum(x < -2*s-1e-10 for x, s in diffs),
                          leave_one_out_bb=[min(loo), max(loo)],
                          mean_worst_reduction_bb=mean(worst), worst_spot_counts=counts(worst))
    return out


def summarize(doc):
    panel, meta = doc["panel"], doc["library"]
    check(doc["format"] == FORMAT and doc["requests_sha256"] == FROZEN[panel]
          and doc["panel_sha256"] == PANEL_HASH[panel] and meta["tier"] in ("standard", "full")
          and meta["public_sha256"] == manifest.PUBLIC_DIGEST[meta["tier"]], "wrong protocol")
    for h in (doc["binary_sha256"], meta["index_sha256"]):
        check(len(h) == 64 and bytes.fromhex(h).hex() == h, "invalid fingerprint")
    rows = [grade(case, spec) for case, spec in zip(doc["cases"], tasks(panel), strict=True)]
    scores = {}
    for name in RULES:
        group = [r["scores"][name] for r in rows]
        stages = {stage: {k: mean(r[stage][k] for r in group)
                          for k in ("mean_loss_bb", "worst_loss_bb")} for stage in STAGES}
        for after, before in (("validation", "selection"), ("transfer", "validation")):
            stages[after+"_minus_"+before] = {k: stages[after][k]-stages[before][k]
                                               for k in ("mean_loss_bb", "worst_loss_bb")}
        scores[name] = stages
    return dict(evidence_sha256=digest(encode({k: v for k, v in doc.items() if k != "summary"})),
                spots=len(rows), transfer_profiles=2*len(rows),
                max_abs_certificate_gap_chips=max(abs(r["gap_chips"]) for r in rows),
                median_http_ms={role: median(c["runs"][role]["http_ns"] for c in doc["cases"])/1e6
                                for role in ("robust", *CHECKS)},
                mean_scores=scores, transfer_pairs=comparisons(rows), by_spot=rows, notes=NOTES,
                **supplement(panel))


def collect(binary, library, panel):
    meta, index = read_index(library)
    check(meta["tier"] in ("standard", "full"), "use the standard or full library")
    exe, cases = digest(binary.read_bytes()), []
    with manifest.local_server(binary, "--preflop-library", str(library.resolve()), timeout=300) as conn:
        check_catalog(conn, index)
        for spec in tasks(panel):
            item = capture(conn, spec)
            grade(item, spec)
            cases.append(item)
            print(f"{panel} {len(cases):02} {item['id']} validated", flush=True)
    check(digest(binary.read_bytes()) == exe and read_index(library)[0] == meta, "inputs changed")
    return dict(format=FORMAT, panel=panel, panel_sha256=PANEL_HASH[panel],
                requests_sha256=FROZEN[panel], binary_sha256=exe, library=meta, cases=cases)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--verify", type=Path)
    mode.add_argument("--plan", action="store_true")
    parser.add_argument("--panel", choices=tuple(FROZEN))
    parser.add_argument("--binary", type=Path)
    parser.add_argument("--library", type=Path)
    parser.add_argument("--output", type=Path)
    args = parser.parse_args()
    if args.verify:
        if args.panel or args.output:
            parser.error("--verify reads an existing panel")
        report = json.loads(args.verify.read_bytes(), object_pairs_hook=distinct)
        if args.binary:
            check(digest(args.binary.read_bytes()) == report["binary_sha256"], "wrong binary")
        if args.library:
            check(read_index(args.library)[0] == report["library"], "wrong library")
        check(encode(report["summary"]) == encode(summarize(report)), "stored results changed")
    elif args.plan:
        if args.binary or args.library or args.output:
            parser.error("--plan prints the registered panel only")
        panel = args.panel or "main"
        print(json.dumps(dict(panel=panel, sha256=FROZEN[panel], strategies=RULES, notes=NOTES,
                              tasks=tasks(panel), **supplement(panel)), indent=2))
        return
    else:
        if not args.binary or not args.library or not args.panel or not args.output or args.output.exists():
            parser.error("provide --binary, --library, --panel and an unused --output")
        report = collect(args.binary, args.library, args.panel)
        report["summary"] = summarize(report)
        with args.output.open("xb") as f:
            f.write(encode(report) + b"\n")
    summary = report["summary"]
    print(json.dumps({k: v for k, v in summary.items() if k != "by_spot"}, indent=2))


if __name__ == "__main__":
    main()
