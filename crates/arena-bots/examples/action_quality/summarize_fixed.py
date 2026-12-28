"""Validate archived independent sizing trials and pool their paired differences."""

import json
import math
import sys
from pathlib import Path


RUNS = (("regular", "confirm"), ("deep", "larger"))
GROUPS = ("builtin", "live", "multi", "sticky", "elastic")
KEYS = ("free_vs_hybrid", "free_vs_menu", "menu_vs_hybrid")
TRIALS = 196608


def check(ok, context):
    if not ok:
        raise ValueError(f"inconsistent trial data in {context}")


def close(a, b):
    return math.isclose(a, b, rel_tol=2e-9, abs_tol=2e-9)


def combine(parts):
    """Pool disjoint i.i.d. repeats, including inter-replicate variation."""
    n = sum(p["spots"] for p in parts)
    check(n > 1, "insufficient replicates")
    out = {"spots": n}
    for k in KEYS:
        means = [(p["spots"], p[k]["delta"], p[k]["paired_se"]) for p in parts]
        mean = sum(r * d for r, d, _ in means) / n
        ss = sum(r * ((r - 1) * (se or 0) ** 2 + (d - mean) ** 2) for r, d, se in means)
        se = math.sqrt(ss / (n * (n - 1)))
        out[k] = {"delta": mean, "paired_se": se, "ci95": [mean - 1.96 * se, mean + 1.96 * se]}
    return out


def verify(rep, mode, group, seed, rule):
    key = f"{mode}-{group}"
    seats, depths = ((7, 8, 9), (80, 120, 160)) if rep["deep"] else ((3, 5, 9), (17, 42, 91))
    check(rep["seed"] == seed and rep["mode"] == mode and rep["group"] == group, key)
    check(rep["deep"] == (mode in RUNS[1]) and rep["rule"] == rule, key)
    a, b = rep["conditional"], rep["per_hand"]
    s = a["segments"]
    check(a["spots"] == rep["eligible"] and b["spots"] == rep["dealt"] == TRIALS, key)
    check(s["multiway"]["spots"] == rep["multiway"], key)
    check(s["nonstandard"]["spots"] == rep["count_nonstandard"], key)
    check(close(a["nonstandard"] * a["spots"], rep["count_nonstandard"]), key)
    changed = s["larger"]["spots"] + s["smaller"]["spots"]
    check(close(a["changed"] * a["spots"], changed), key)
    check(s["nonstandard_larger"]["spots"] + s["nonstandard_smaller"]["spots"]
          == rep["count_nonstandard"] <= changed <= rep["eligible"], key)
    for block in (a, b, *s.values()):
        x, y, z = (block[k]["delta"] for k in KEYS)
        check(close(x - y, z), key)
    for k in KEYS:
        check(close(a[k]["delta"] * a["spots"], b[k]["delta"] * TRIALS), key)
    for prefix, values in (("seats", seats), ("depth", depths), ("bb", (4, 7, 25))):
        for ns in (("",) if prefix == "bb" else ("", "nonstandard_")):
            rows = [s[f"{ns}{prefix}_{v}"] for v in values]
            target = s["nonstandard"] if ns else a
            pooled = combine(rows)
            check(pooled["spots"] == target["spots"], key)
            for k in KEYS:
                for f in ("delta", "paired_se"):
                    check(close(pooled[k][f], target[k][f]), key)


def stratified(parts, draws=TRIALS):
    """Ratio of paired gain to triggers across equal-size fixed strata."""
    n = sum(p["spots"] for p in parts)
    out = {"spots": n}
    for k in KEYS:
        mean = sum(p["spots"] * p[k]["delta"] for p in parts) / n
        variance = 0
        for p in parts:
            r = p["spots"]
            d = p[k]["delta"] - mean
            se = p[k]["paired_se"] or 0
            # Influence in one stratum is trigger * (gain - pooled_mean).
            variance += r * ((r - 1) * se**2 + (1 - r / draws) * d**2)
        se = math.sqrt(variance * draws / (draws - 1)) / n
        out[k] = {"delta": mean, "paired_se": se, "ci95": [mean - 1.96 * se, mean + 1.96 * se]}
    return out


def summarize(rows, pool):
    out = {key: pool([r[key] for r in rows]) for key in ("per_hand", "conditional")}
    for key in ("nonstandard", "nonstandard_multiway", "nonstandard_interior",
                "nonstandard_larger", "nonstandard_smaller"):
        out[key] = pool([r["conditional"]["segments"][key] for r in rows])
    return out


def collect(folder):
    def read(label):
        return json.loads((folder / f"{label}.json").read_text(encoding="utf-8"))

    trained = read("coefs")
    check(trained["version"] == 3 and trained["training_raises"] == 73728, "coefs")
    check(trained["training_seed"] == 0x4555C01346100000, "training seed")
    check([m["stress"] for m in trained["models"]] == [False, True], "stress groups")
    for m in trained["models"]:
        check(m["raises"] == 36864 and len(m["weights"]) == 81, "training sample")
    seen = {trained["training_seed"], trained["training_seed"] + 1}
    screening = []
    base = 0x32CA3740F06E7A20
    for stage, label in enumerate(("screen", "screenlarge")):
        row = read(label)
        check(row["group"] == "mix" and row["mode"] == label and row["seed"] not in seen, label)
        check(row["dealt"] == TRIALS and row["seed"] == base + stage * 16, label)
        check(len(row["conditional"]["segments"]) == 12, label)
        seen.add(row["seed"])
        screening.append(row["conditional"]["segments"])
    minima = {
        name: min(s[name]["segments"]["nonstandard"][k]["delta"] for s in screening for k in KEYS[:2])
        for name in screening[0]
    }
    winner = max(minima, key=minima.get)
    check(winner == "mix50_cost20", winner)
    rule = {"cost": 0.20, "stress": 0.5, "minimum": 0.005}
    report = {"development_selection": winner, "development_minima": minima, "rule": rule}
    data = []
    for modes in RUNS:
        by_group = {}
        for i, group in enumerate(GROUPS, 1):
            rows = []
            for mode in modes:
                row = read(f"{mode}-{group}")
                stage = ("regular", "deep", "confirm", "larger").index(mode) + 2
                verify(row, mode, group, base + stage * 16 + i, rule)
                check(row["seed"] not in seen, mode)
                seen.add(row["seed"])
                rows.append(row)
            by_group[group] = summarize(rows, combine)
            data.extend(rows)
        report[modes[0]] = by_group
    report["all"] = summarize(data, stratified)
    report["all"]["changed"] = sum(round(r["conditional"]["changed"] * r["eligible"]) for r in data)
    report["all"]["select_micros_p95"] = [r["conditional"]["micros"]["select"]["p95"] for r in data]
    report["untrained_groups"] = summarize(
        [r for r in data if r["group"] in ("multi", "live", "elastic")], stratified
    )
    report["all"]["nonstandard_by"] = {
        k: stratified(
            [r["conditional"]["segments"][k] for r in data if k in r["conditional"]["segments"]],
            # Table size cycles evenly. Depth is a random draw on every hand.
            TRIALS // 3 if k.startswith("nonstandard_seats_") else TRIALS,
        )
        for k in sorted({k for r in data for k in r["conditional"]["segments"]
                         if k.startswith(("nonstandard_depth_", "nonstandard_seats_"))})
    }
    return report


if __name__ == "__main__":
    print(json.dumps(collect(Path(sys.argv[1])), indent=2, allow_nan=False))

