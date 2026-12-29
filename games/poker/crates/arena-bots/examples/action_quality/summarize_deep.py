"""Validate the independent deep-table runs and compute stratified paired intervals."""
import json
import math
import sys
from pathlib import Path

RUNS = ("first", "repeat")
FINAL = ("closed", "replica")
GROUPS = ("builtin", "live", "multi", "sticky", "elastic", "field")
TRIALS = 196608
PRIMARY = ("new_vs_hybrid", "new_vs_previous")
METRICS = (*PRIMARY, "new_vs_dense", "dense_vs_previous_dense", "previous_vs_hybrid",
           "previous_vs_dense", "dense_vs_hybrid", "sensitive_vs_hybrid",
           "sensitive_vs_previous", "sensitive_vs_dense", "new_vs_sensitive")


def check(ok, label):
    if not ok:
        raise ValueError(f"Invalid experiment data in {label}")


def near(x, y):
    return math.isclose(x, y, abs_tol=1e-8, rel_tol=1e-9)


def combine(parts, per_hand=False, metrics=METRICS):
    """Each part contains a trigger subset and the full number of deals in its stratum."""
    n = sum(draws if per_hand else block["spots"] for block, draws in parts)
    out = {"spots": n}
    for key in metrics:
        avg = sum(b["spots"] * b[key]["delta"] for b, _ in parts) / n
        var = 0
        for b, draws in parts:
            r = b["spots"]
            se = b[key]["paired_se"] or 0
            # For a ratio of sums the influence on each deal is trigger
            # times (paired gain - estimate). Unchanged hands contribute zero.
            center = 0 if per_hand else avg
            q = b[key]["delta"] - center
            within = r * (r - 1) * se**2
            between = r * (1 - r / draws) * q**2
            var += (within + between) * draws / (draws - 1)
        se = math.sqrt(var) / n
        out[key] = {"delta": avg, "paired_se": se, "ci95": [avg - 1.96 * se, avg + 1.96 * se]}
        if key in PRIMARY:
            z = 2.241403  # Bonferroni for the two primary contrasts
            out[key]["ci_two"] = [avg - z * se, avg + z * se]
    return out


def validate(row, phase, group, seed):
    label = phase + "-" + group
    check(row["phase"] == phase and row["group"] == group and row["seed"] == seed, label)
    check(row["dealt"] == TRIALS and row["rule"] == [0, 0.1, 0.08], label)
    check(row["sensitive_minimum"] == 0.01, label)
    check(row["pot_percent"] == [25, 33, 40, 50, 60, 65, 67, 75, 80, 90, 100, 110,
                                 125, 133, 150, 175, 200, 250, 300], label)
    check(row["raise_percent"] == [200, 220, 250, 300, 350, 400, 500], label)
    b = row["conditional"]
    parts = b["segments"]
    if phase in FINAL:
        used = parts["override"]
        fallback = parts["fallback"]
        check(used["spots"] + fallback["spots"] == b["spots"], label)
        check(fallback["new_vs_previous"]["delta"] == 0, label)
        check(fallback["new_vs_previous"]["paired_se"] == 0, label)
        check(near(used["new_vs_hybrid"]["delta"] * used["spots"],
                   b["local_vs_hybrid"]["delta"] * b["spots"]), label)
        check(near(b["new_vs_hybrid"]["delta"] - b["local_vs_hybrid"]["delta"],
                   b["new_vs_local"]["delta"]), label)
    check(row["per_hand"]["spots"] == TRIALS, label)
    check(near(b["spots"] * b["off_grid"], parts["off_grid"]["spots"]), label)
    check(near(b["spots"] * b["new_changed"], parts["changed"]["spots"]), label)
    for block in (b, row["per_hand"], *parts.values()):
        def avg(k):
            return block[k]["delta"]
        check(near(avg("new_vs_hybrid") - avg("previous_vs_hybrid"), avg("new_vs_previous")), label)
        check(near(avg("new_vs_hybrid") - avg("dense_vs_hybrid"), avg("new_vs_dense")), label)
        check(near(avg("dense_vs_hybrid") - avg("previous_vs_hybrid")
                   + avg("previous_vs_dense"), avg("dense_vs_previous_dense")), label)
        check(near(avg("new_vs_previous") - avg("sensitive_vs_previous"), avg("new_vs_sensitive")), label)
        check(near(avg("sensitive_vs_previous") + avg("previous_vs_hybrid"), avg("sensitive_vs_hybrid")), label)
    for k in METRICS:
        total = b[k]["delta"] * b["spots"]
        check(near(total, row["per_hand"][k]["delta"] * TRIALS), label)
        depth = (95, 145, 200) if group == "reserve" else (80, 120, 160)
        for prefix, values in (("seats", (7, 8, 9)), ("bb", (4, 7, 25)), ("depth", depth)):
            rows = [parts[f"{prefix}_{v}"] for v in values]
            check(sum(x["spots"] for x in rows) == b["spots"], label)
            check(near(total, sum(x["spots"] * x[k]["delta"] for x in rows)), label)


def summarize(data, detailed=False):
    tables = [(r["conditional"]["segments"][f"seats_{n}"], TRIALS // 3)
              for r in data for n in (7, 8, 9)]
    result = {"per_hand": combine(tables, True), "conditional": combine(tables)}
    tags = ["multiway", "off_grid", "previous_off_grid", "changed"]
    if data[0]["phase"] in FINAL:
        tags.extend(("override", "fallback"))
        result["standalone"] = combine(
            [(r["conditional"], TRIALS) for r in data],
            metrics=("local_vs_hybrid", "new_vs_local"),
        )
    if detailed:
        tags += ["heads_up", "off_grid_multiway", "previous_larger", "previous_smaller",
                 "seats_7", "seats_8", "seats_9", "depth_80", "depth_120", "depth_160"]
        if any(r["group"] == "reserve" for r in data):
            tags.extend(("depth_95", "depth_145", "depth_200"))
    for key in tags:
        n = TRIALS // 3 if key.startswith("seats_") else TRIALS
        result[key] = combine([(r["conditional"]["segments"][key], n) for r in data
                               if key in r["conditional"]["segments"]])
    return result


def collect(folder):
    def read(label):
        return json.loads((folder / f"{label}.json").read_text(encoding="utf-8"))

    seen = set()
    trained = read("deep")["fits"]
    check(len(trained) == 2, "fits")
    for i, fit in enumerate(trained):
        check(fit["seed"] == 0x4065CD915DB72310 + i, "training seed")
        check(len(fit["beta"]) == 32 and fit["rows"] == 12288, "training data")
        seen.add(fit["seed"])
    dev = []
    for i, name in enumerate(("validate", "stress")):
        row = read(name)
        check(row["seed"] == 0x41905572C8C26100 + i and row["stress"] == bool(i), name)
        check(row["dealt"] == TRIALS and len(row["conditional"]["segments"]) == 18, name)
        seen.add(row["seed"])
        dev.append(row["conditional"]["segments"])
    scores = {
        key: min(r[key][k]["delta"] - r[key][k]["paired_se"] for r in dev for k in PRIMARY)
        for key in dev[0]
    }
    best = max(scores, key=scores.get)
    check(best == "0-10-8", best)
    return {"selected": best, "development_scores": scores,
            "exploratory": evaluate(folder, RUNS, seen), "final": evaluate(folder, FINAL, seen)}


def evaluate(folder, phases, seen):
    out = {}
    rows = []
    groups = GROUPS + ("reserve",) if phases == FINAL else GROUPS
    for i, name in enumerate(groups, 1):
        repeats = []
        for j, phase in enumerate(phases, 2 if phases == FINAL else 0):
            row = json.loads((folder / f"{phase}-{name}.json").read_text(encoding="utf-8"))
            validate(row, phase, name, 0x588D3041C8CFFEF0 + j * 16 + i)
            check(row["seed"] not in seen, "overlapping seed")
            seen.add(row["seed"])
            repeats.append(row)
        out[name] = summarize(repeats)
        rows.extend(repeats)
    out["all"] = summarize(rows, detailed=True)
    out["other_populations"] = summarize([r for r in rows if r["group"] not in ("builtin", "sticky")])
    for phase in phases:
        out[phase] = summarize([r for r in rows if r["phase"] == phase])
    out["menu_mean_length"] = sum(r["conditional"]["spots"] * r["conditional"]["options"]
                                 for r in rows) / out["all"]["conditional"]["spots"]
    out["select_us_p95"] = [r["conditional"]["micros"]["new"]["p95"] for r in rows]
    return out


if __name__ == "__main__":
    print(json.dumps(collect(Path(sys.argv[1])), indent=2, allow_nan=False))

