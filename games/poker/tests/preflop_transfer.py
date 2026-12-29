"""Cross-fit preflop root policies on two editions of the same public games.

  python -B tests/preflop_transfer.py --collect old --binary OLD_EXE
  python -B tests/preflop_transfer.py --collect new --binary NEW_EXE --cases T01,T02
  python -B tests/preflop_transfer.py --collect new --binary NEW_EXE
  python -B tests/preflop_transfer.py --summary old --output baseline.json
  python -B tests/preflop_transfer.py --compare old new --output comparison.json

One immutable file per completed fit. Repeat a collection command to resume.
Only collection launches a process. Both report modes require the whole panel.
"""
import argparse
import hashlib
import json
import math
import os
from pathlib import Path
from statistics import fmean

from preflop_opening_holdout import dot, paired_variance
from preflop_policy import CLASSES, DRILL, check, key, near, server


# Heads-up act order starts SB/BB. Other seats start at first to act.
# T01 reproduces the published failure candidate. T02..T10 are separate probes.
PANEL = [
    (5, 10, 1, [2491, 2377, 2237], [24], 85),
    (3, 8, 1, [1883, 2135], [19], 68),
    (5, 10, 0, [1902, 2225, 1817, 1806, 2256, 1990], ["fold", 27, "fold"], 88),
    (7, 15, 2, [2751, 2562, 2909, 2670, 3083, 3390, 2580, 2423, 2793],
     ["fold", "fold", 37, "fold", "fold", "fold", "fold", "fold"], 147),
    (2, 5, 0, [132, 183, 115, 108], [], 13),
    (6, 12, 2, [1145, 1490, 872, 368, 610], ["call", "fold", "call", "call"], 71),
    (4, 8, 1, [565, 510, 721, 615, 641, 758, 555], ["fold", 20, "call", "fold"], 76),
    (3, 7, 1, [176, 280, 241, 390, 422, 160, 305, 305], ["fold", 16, "fold", 48, "fold"], 104),
    (10, 20, 0, [2440, 2817, 1940, 3300, 2900, 2219], [47, "fold", "fold", "fold", 161, "fold"], 373),
    (10, 20, 2, [2104, 2400, 2750, 2600, 1750, 1983, 1980, 1300, 2455], [], 49),
]
WEAK = sorted(f"{a}{b}o" for a in range(5, 10) for b in range(2, a - 2))
DEEP = ["T01", "T02", "T03", "T04"]
FROZEN = "7d09ad2244f1d57c9c5eab173e58333c7294f2c2bfe7d51eeca9a6c7372f29bf"


def manifest():
    cases = []
    for i, (sb, bb, ante, stacks, moves, custom) in enumerate(PANEL, 1):
        history = [dict(action="raise_to", to=m) if type(m) is int else dict(action=m) for m in moves]
        q = dict(players=len(stacks), stacks=stacks, sb=sb, bb=bb, ante=ante,
                 hero="KdTh", history=history, include_to=custom, adaptive=True,
                 inspect=True, range_samples=256)
        seeds = [[120723187 + i*13, 483290311 + i*13], [754061093 + i*13, 931482457 + i*13]]
        cases.append(dict(id=f"T{i:02}", query=q, train_eval=seeds))
    return dict(cases=cases, deep_vs_open=DEEP, weak_classes=WEAK,
                primary="equal positions, source A on B and B on A, equal old and new references",
                secondary="T02..T10 and deep group separately, no selection by estimate",
                stability="reach-weighted class TV and change of sampled EV leader, both fits",
                clear_multiplier=2, weak_metrics="non-jam reraise, supplied price, jam, total aggression")


def digest(value):
    return hashlib.sha256(json.dumps(value, sort_keys=True, separators=(",", ":"),
                                     allow_nan=False).encode()).hexdigest()


def write(path, data):
    check(not path.exists(), f"would overwrite {path}")
    temp = path.with_suffix(".tmp")
    temp.write_text(json.dumps(data, allow_nan=False, separators=(",", ":")) + "\n", encoding="utf8")
    temp.replace(path)


def validate(case, idx, record):
    q, p = case["query"], record["profile"]
    check(record["id"] == case["id"] and record["index"] == idx, "wrong fit")
    check([p["training_seed"], p["seed"]] == case["train_eval"][idx], "wrong random stream")
    check(p["method"] == "preflop_range" and p["samples_per_class"] == q["range_samples"]
          and p["train_samples"] > 0 and p["adjustment_per_class"] >= 0, "bad budget")
    state = record["position"]
    check(state["street"] == "preflop" and not state["board"]
          and state["actor"] == len(q["history"]) % q["players"], "bad public position")
    for seat, stack in zip(state["seats"], q["stacks"], strict=True):
        check(seat["stack"] + seat["paid"] == stack, "changed stack")
    menu = list(map(key, record["choices"]))
    n = len(menu)
    check(n == len(set(menu)) and ("raise_to", q["include_to"]) in menu
          and ("all_in", 0) in menu and ("call" if state["legal"]["call_add"] else "check", 0) in menu,
          "incomplete candidate set")
    by_class = {r["class"]: r for r in p["table"]}
    check(len(p["table"]) == 169 and by_class.keys() == CLASSES, "incomplete class table")
    reach = [r["reach"] for r in p["table"]]
    check(all(0 <= w <= 1 for w in reach) and near(math.fsum(reach), 1), "invalid reach")
    for r in p["table"]:
        freq = r["frequencies"]
        check(len(freq) == n and near(math.fsum(freq), 1) and all(0 <= x <= 1 for x in freq),
              "invalid policy")
        check(len(r["ev"]) == len(r["se"]) == n and all(math.isfinite(x) for x in r["ev"])
              and all(math.isfinite(x) and x >= 0 for x in r["se"]), "invalid EV or SE")
        d = r["difference_se"]
        check(len(d) == n and all(len(row) == n for row in d), "wrong paired dimensions")
        for i, row in enumerate(d):
            check(row[i] == 0, "nonzero diagonal")
            for j in range(i):
                x, y = r["se"][i], r["se"][j]
                check(row[j] == d[j][i] and abs(x-y)-1e-7 <= row[j] <= x+y+1e-7,
                      "impossible paired standard error")
        check(near(dot(freq, r["ev"]), r["mix_ev"]) and r["mix_se"] >= 0
              and near(paired_variance(freq, r), r["mix_se"]**2), "inconsistent class moments")
    for field in ("frequencies", "ev"):
        check(len(p[field]) == n and all(near(dot(reach, [r[field][i] for r in p["table"]]), v)
                                         for i, v in enumerate(p[field])), "inconsistent range aggregate")
    check(near(dot(reach, [r["mix_ev"] for r in p["table"]]), p["mix_ev"]), "bad weighted mix")
    return by_class


def read_fit(directory, case, idx, binary_hash):
    path = directory / f"{case['id']}-{idx}.json"
    data = json.loads(path.read_bytes())
    check(data.pop("sha256") == digest(data) and data["manifest"] == FROZEN
          and data["binary"] == binary_hash, f"changed or mixed capture at {path}")
    data["rows"] = validate(case, idx, data)
    return data


def collect(directory, binary, cases, only):
    directory.mkdir(parents=True, exist_ok=True)
    ids = {c["id"] for c in cases}
    selected = set(only.split(",")) if only else ids
    check(selected <= ids and selected, "choose IDs T01..T10")
    binary_hash = hashlib.sha256(binary.read_bytes()).hexdigest()
    info = dict(binary=binary_hash, manifest=manifest(), sha256=FROZEN)
    meta = directory / "manifest.json"
    if meta.exists():
        check(json.loads(meta.read_bytes()) == info, "choose a new directory for a different binary")
    else:
        write(meta, info)
    with server(binary) as post:
        for case in cases:
            if case["id"] not in selected:
                continue
            for idx, (train, seed) in enumerate(case["train_eval"]):
                path = directory / f"{case['id']}-{idx}.json"
                if path.exists():
                    read_fit(directory, case, idx, binary_hash)
                    continue
                reply, ms = post(DRILL, dict(case["query"], training_seed=train, seed=seed))
                check(reply["inspected"] and "answer" not in reply, "missing inspection")
                row = dict(id=case["id"], index=idx, binary=binary_hash, manifest=FROZEN,
                           position=reply["position"], choices=reply["choices"],
                           profile=reply["range_eval"], http_ms=ms)
                validate(case, idx, row)
                write(path, dict(row, sha256=digest(row)))
                p = row["profile"]
                print(f"{path.stem}  train {p['train_samples']} + {p['adjustment_per_class']}/class"
                      f"  eval {p['samples_per_class']}/class  {ms:.0f} ms", flush=True)


def align(reference, fit):
    check(reference["position"] == fit["position"], "different public position")
    source, target = [list(map(key, p["choices"])) for p in (fit, reference)]
    check(set(source) == set(target), "different legal candidate sets")
    if source == target:
        return
    order = [source.index(move) for move in target]
    for r in fit["rows"].values():
        for name in ("frequencies", "ev", "se"):
            r[name] = [r[name][i] for i in order]
        d = r["difference_se"]
        r["difference_se"] = [[d[i][j] for j in order] for i in order]


def tv(p, q):
    return math.fsum(abs(x-y) for x, y in zip(p, q, strict=True))/2


def leader(row):
    high = max(row["ev"])
    best = {i for i, v in enumerate(row["ev"]) if v == high}
    j = min(best)
    clear = all(high-v > 2*row["difference_se"][j][i] for i, v in enumerate(row["ev"]) if i != j)
    return best, clear


def stability(first, second):
    totals = dict(reach_tv=0., policy_tv=0., leader_change=0., clear_leader_change=0.,
                  ambiguous_either=0.)
    for k, a in first["rows"].items():
        b = second["rows"][k]
        (u, clear_a), (v, clear_b) = map(leader, (a, b))
        w = (a["reach"] + b["reach"])/2
        totals["reach_tv"] += abs(a["reach"]-b["reach"])/2
        totals["policy_tv"] += w*tv(a["frequencies"], b["frequencies"])
        totals["leader_change"] += w*u.isdisjoint(v)
        totals["clear_leader_change"] += w*(clear_a and clear_b and u.isdisjoint(v))
        totals["ambiguous_either"] += w*(not (clear_a and clear_b))
    return totals


def weak_share(fit, menu, custom):
    mass = math.fsum(fit["rows"][k]["reach"] for k in WEAK)
    check(mass > 0, "no weak hand reach")
    action = [math.fsum(fit["rows"][k]["reach"] * fit["rows"][k]["frequencies"][i]
                        for k in WEAK)/mass for i in range(len(menu))]
    raise_share = math.fsum(p for p, (a, _) in zip(action, menu) if a == "raise_to")
    jam = action[menu.index(("all_in", 0))]
    return dict(weak_mass=mass, reraise=raise_share, jam=jam, any_raise=raise_share+jam,
                custom=action[menu.index(("raise_to", custom))])


def contrast(reference, first, second, bb):
    # Each row has independent suit/board samples. The two opening policies
    # use EXACTLY the same reference deals and subsequent decisions.
    scores, variances = [], []
    for k, row in reference["rows"].items():
        a, b = [p["rows"][k]["frequencies"] for p in (first, second)]
        diff = [y-x for x, y in zip(a, b, strict=True)]
        w = row["reach"]/bb
        scores.append([w*dot(p, row["ev"]) for p in (a, b, diff)])
        variances.append(w*w*paired_variance(diff, row))
    before, after, delta = map(math.fsum, zip(*scores))
    check(near(after-before, delta), "inconsistent policy swap")
    if first is reference:
        check(near(before, reference["profile"]["mix_ev"]/bb), "self replay changed policy EV")
    return dict(first_bb=before, second_bb=after, delta_bb=delta,
                conditional_se_bb=math.sqrt(math.fsum(variances)))


def mean_dict(rows):
    return {k: fmean(r[k] for r in rows) for k in rows[0]}


def average_effect(rows, shared=False):
    # Conditional on the fitted policies and reach, the two evaluation seeds
    # and the ten scenarios are independent. Versions reuse the same seeds,
    # so bound the SE of their average by the arithmetic mean (Cauchy).
    out = mean_dict(rows)
    if not shared:
        out["conditional_se_bb"] = math.hypot(*(r["conditional_se_bb"] for r in rows))/len(rows)
    return out


def position(case, editions):
    q, tag = case["query"], case["id"]
    all_fits = [fit for fits in editions.values() for fit in fits]
    base = all_fits[0]
    for fit in all_fits:
        align(base, fit)
    menu = list(map(key, base["choices"]))
    result = dict(id=tag, menu=base["choices"], actor=base["position"]["actor"], by_version={})
    for version, fits in editions.items():
        row = dict(stability=stability(*fits), fits=[])
        for i, ref in enumerate(fits):
            src = 1-i
            p = ref["profile"]
            direction = {k: p[k] for k in ("seed", "training_seed", "samples_per_class",
                                            "train_samples", "adjustment_per_class", "reach_samples")}
            direction.update(source_training=case["train_eval"][src][0], http_ms=ref["http_ms"],
                             seed_swap=contrast(ref, ref, fits[src], q["bb"]))
            if tag in DEEP:
                direction["weak"] = weak_share(ref, menu, q["include_to"])
            if len(editions) == 2:
                direction["transfer"] = contrast(
                    ref, editions["old"][src], editions["new"][src], q["bb"])
            row["fits"].append(direction)
        row["seed_swap"] = average_effect([r["seed_swap"] for r in row["fits"]])
        if tag in DEEP:
            row["weak"] = mean_dict([r["weak"] for r in row["fits"]])
        if len(editions) == 2:
            row["transfer"] = average_effect([r["transfer"] for r in row["fits"]])
        result["by_version"][version] = row
    if len(editions) == 2:
        result["transfer"] = average_effect(
            [r["transfer"] for r in result["by_version"].values()], shared=True)
        result["between_versions"] = mean_dict([stability(*pair) for pair in zip(*editions.values())])
    return result


def aggregate(results):
    versions = results[0]["by_version"].keys()
    data = dict(positions=len(results), by_version={})
    for name in versions:
        rows = [r["by_version"][name] for r in results]
        fits = [f for r in rows for f in r["fits"]]
        weak = [r["weak"] for r in rows if "weak" in r]
        info = dict(stability=mean_dict([r["stability"] for r in rows]),
                    seed_swap=average_effect([r["seed_swap"] for r in rows]),
                    total_train=sum(f["train_samples"] for f in fits),
                    total_adjustment=169*sum(f["adjustment_per_class"] for f in fits),
                    total_evaluation=169*sum(f["samples_per_class"] for f in fits),
                    http_ms=math.fsum(f["http_ms"] for f in fits))
        if weak:
            info.update(deep_positions=len(weak), weak=mean_dict(weak))
        if len(versions) == 2:
            info["transfer"] = average_effect([r["transfer"] for r in rows])
        data["by_version"][name] = info
    if len(versions) == 2:
        data["transfer"] = average_effect([r["transfer"] for r in results])
        data["between_versions"] = mean_dict([r["between_versions"] for r in results])
    return data


def analyze(cases, directories):
    editions = {}
    for name, directory in zip(["old", "new"] if len(directories) == 2 else ["single"], directories):
        info = json.loads((directory/"manifest.json").read_bytes())
        check(info["manifest"] == manifest() and info["sha256"] == FROZEN, "wrong panel")
        editions[name] = (directory, info["binary"])
    results = [position(c, {k: [read_fit(d, c, i, sha) for i in range(2)]
                            for k, (d, sha) in editions.items()}) for c in cases]
    return dict(binary_sha256={k: sha for k, (_, sha) in editions.items()},
                manifest_sha256=FROZEN, manifest=manifest(), by_position=results,
                overall=aggregate(results), excluding_known=aggregate(results[1:]),
                deep_vs_open=aggregate([r for r in results if r["id"] in DEEP]),
                interpretation=[
                    "T01 was previously observed. All scenarios are fixed probes, equally weighted.",
                    "Only the root probabilities change within a contrast. All EVs start at this decision in BB.",
                    "Seed swap is the other seed's root mix minus the reference fit's own mix.",
                    "Transfer is new minus old using the opposite training seed to each reference.",
                    "Both references use their own reach and subsequent strategies. Both directions have equal weight.",
                    "Conditional SE uses the full paired covariance within each class and independent class samples.",
                    "Shared old/new streams use the arithmetic mean SE bound across versions.",
                    "SE omits training, adjustment, reach and panel uncertainty. This is no exploitability estimate.",
                    "Stability weights each class by average reach. TV is half the L1 distance.",
                    "Leader change means disjoint sampled EV maxima. Both the fit and the holdout change within version.",
                    "Clear changes require both leaders to beat all alternatives by more than two paired SE.",
                    "This descriptive screen has selection and multiple-testing bias. It is not a confidence guarantee.",
                    "Between versions compares matched seeds. A changed simulator can change continuation values.",
                    "Weak means offsuit, high card 9 or lower and ranks at least three apart, conditional on weak reach.",
                    "Reraise excludes jams. Custom is a subset of reraise. Lower weak aggression alone proves no gain.",
                ])


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--collect", type=Path, metavar="DIR")
    mode.add_argument("--summary", type=Path, metavar="DIR")
    mode.add_argument("--compare", type=Path, nargs=2, metavar=("OLD", "NEW"))
    parser.add_argument("--binary", type=Path, default=os.environ.get("POKERLAB_BIN"))
    parser.add_argument("--cases", help="comma-separated subset for collection only")
    parser.add_argument("--output", type=Path, help="new report file for offline analysis")
    args = parser.parse_args()
    spec = manifest()
    check(digest(spec) == FROZEN, "frozen panel or seed changed")
    cases = spec["cases"]
    check(len({s for c in cases for pair in c["train_eval"] for s in pair}) == len(cases)*4,
          "non-independent seed assignment")
    if args.collect:
        check(args.binary and not args.output, "specify --binary or POKERLAB_BIN, no report file")
        collect(args.collect, args.binary.resolve(strict=True), cases, args.cases)
    else:
        check(not args.cases, "only full panels can be summarized")
        report = analyze(cases, args.compare or [args.summary])
        if args.output:
            write(args.output, report)
        print(json.dumps(report["overall"], indent=2, allow_nan=False))


if __name__ == "__main__":
    main()
