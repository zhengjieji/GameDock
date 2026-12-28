"""Recompute the v0.15 external sizing comparison from two archived reports.

    python crates/arena-bots/examples/action_quality/summarize_prices.py \
        --output docs/benchmarks/price-summary-0150.json

Use --version 0151 for the patch release and a separate output filename.

No engine calls or simulated hands. The reports retain the first two raw
moments of each paired contrast by cell. Some subsets only retain a mean,
sample count and unstratified paired standard error.
"""

import argparse
import hashlib
import itertools
import json
import math
from pathlib import Path
from statistics import NormalDist


BENCHMARKS = Path(__file__).resolve().parents[4] / "docs" / "benchmarks"
VERSIONS = ("0150", "0151")
PHASES = {"holdout": 0x5341320000000000, "replica": 0x5341330000000000}
SEATS = (3, 4, 6, 8, 9)
STREETS = {"preflop": 0, "flop": 3, "turn": 4, "river": 5}
FAMILIES = ("multi", "live", "elastic", "sticky", "field", "reserve")
STAKES = [[1, 2, 0], [2, 5, 1], [5, 10, 0], [10, 25, 2]]
RAKE = [0, 250, 500]
DEPTH = [15, 35, 75, 140, 220]
N = 16
ARMS = ["hybrid", "fixed", "candidate", "guarded_fixed", "guarded_candidate"]
PAIRS = [
    ["vs_hybrid_bb", 2, 0], ["vs_fixed_bb", 2, 1], ["fixed_vs_hybrid_bb", 1, 0],
    ["guarded_candidate_vs_hybrid_bb", 4, 0], ["guarded_fixed_vs_hybrid_bb", 3, 0],
    ["guarded_candidate_vs_guarded_fixed_bb", 4, 3],
    ["guarded_candidate_vs_candidate_bb", 4, 2], ["guarded_fixed_vs_fixed_bb", 3, 1],
]
NAMES = [f"{ARMS[a]}_vs_{ARMS[b]}" for _, a, b in PAIRS]
COUNTS = ("changed", "effective_changed", "improved", "worsened")
MODEL = "model_validation_vs_fixed_bb"
ABOVE = "above_largest_live_stack"
SE = "unstratified_paired_se"
Z = NormalDist().inv_cdf(1 - 0.05 / (2 * 2))
CELL_TAGS = {
    **{f"table_{t}": ("seats", t) for t in SEATS},
    **{f"street_{t}": ("street", t) for t in STREETS},
    **{f"opponent_{t}": ("opponents", t) for t in FAMILIES},
}
NONJAM = ["candidate_at_most_half", "candidate_half_to_pot", "candidate_overbet"]
PARTITIONS = [
    [f"table_{t}" for t in SEATS],
    [f"street_{t}" for t in STREETS],
    [f"opponent_{t}" for t in FAMILIES],
    [f"depth_{t}" for t in DEPTH],
    [f"stakes_{s}_{b}_{a}" for s, b, a in STAKES],
    [f"rake_bps_{t}" for t in RAKE],
    ["buy_in_short_25_or_less", "buy_in_medium_26_60", "buy_in_regular_61_120",
     "buy_in_deep_over_120"],
    ["opening", "facing_raise"], ["multiway", "one_opponent"],
    ["multiple_can_act", "one_can_act"], ["all_coverable", "any_above_cover"],
    ["candidate_above_cover", "candidate_coverable"], ["candidate_all_in", *NONJAM],
]


def check(ok, label):
    if not ok:
        raise ValueError(f"Inconsistent price audit data in {label}")


def near(x, y, label):
    check(math.isclose(x, y, rel_tol=1e-10, abs_tol=1e-8), f"{label} ({x} vs {y})")


def count(x, n):
    return type(x) is int and 0 <= x <= n


def moments(row, j):
    """Return sum D and sum D^2 from sample SE(D) for one paired contrast."""
    r, n = row[PAIRS[j][0]], row["n"]
    s = r["mean"]
    return n * s, n * (s * s + (n - 1) * (r[SE] or 0) ** 2)


def check_row(row, label):
    n = row["n"]
    check(count(n, 120 * N) and n > 0 and count(row["off_menu"], n), label)
    check(len(row["profit_bb"]) == len(row[ABOVE]) == len(ARMS), label)
    check(all(count(x, n) for x in row[ABOVE]) and math.isfinite(row[MODEL]), label)
    for key, a, b in PAIRS:
        r = row[key]
        near(r["mean"], row["profit_bb"][a] - row["profit_bb"][b], label + "/" + key)
        check(all(count(r[f], n) for f in COUNTS), label)
        check(r["improved"] + r["worsened"] <= r["changed"]
              and r["effective_changed"] <= r["changed"], label)
        check(r[SE] is None if n == 1 else math.isfinite(r[SE]) and r[SE] >= 0, label)
        if not r["improved"] + r["worsened"]:
            check(r["mean"] == 0 and not r[SE], label)
    check(row["vs_fixed_bb"]["changed"] == row["off_menu"], label)
    check(row["guarded_candidate_vs_guarded_fixed_bb"]["changed"] <= row["off_menu"], label)
    # A rejected guard keeps hybrid. The raw change equals the accepted
    # change minus the guard's correction. Their supports are disjoint.
    for raw, accepted, correction in ((0, 3, 6), (2, 4, 7)):
        r, a, c = (row[PAIRS[j][0]] for j in (raw, accepted, correction))
        for f, g in zip(COUNTS, ("changed", "effective_changed", "worsened", "improved")):
            check(r[f] == a[f] + c[g], f"{label}/guard {f}")
        near(moments(row, raw)[1], moments(row, accepted)[1] + moments(row, correction)[1],
             f"{label}/guard second moment")


def check_partition(parent, parts, label):
    check(sum(p["n"] for p in parts) == parent["n"], label)
    check(sum(p["off_menu"] for p in parts) == parent["off_menu"], label)
    for i in range(len(ARMS)):
        check(sum(p[ABOVE][i] for p in parts) == parent[ABOVE][i], label)
        near(math.fsum(p["profit_bb"][i] * p["n"] for p in parts),
             parent["profit_bb"][i] * parent["n"], label)
    near(math.fsum(p[MODEL] * p["n"] for p in parts), parent[MODEL] * parent["n"], label)
    for j, (key, _, _) in enumerate(PAIRS):
        for f in COUNTS:
            check(sum(p[key][f] for p in parts) == parent[key][f], f"{label}/{key}/{f}")
        for i, m in enumerate(moments(parent, j)):
            near(math.fsum(moments(p, j)[i] for p in parts), m, f"{label}/{key}/moment {i+1}")


def check_cells(cells, row, label):
    check(sum(c["n"] for c in cells) == row["n"], label)
    check(sum(c["off_menu"] for c in cells) == row["off_menu"], label)
    for i in range(len(ARMS)):
        near(math.fsum(c["profit_sum_bb"][i] for c in cells),
             row["profit_bb"][i] * row["n"], label)
    for j in range(len(PAIRS)):
        s, q = moments(row, j)
        near(math.fsum(c["delta_sum_bb"][j] for c in cells), s, label)
        near(math.fsum(c["delta_sum_squares_bb2"][j] for c in cells), q, label)


def stratified(cells, j):
    """SE of the equally weighted mean of the independent cell means."""
    means, variances = [], []
    for c in cells:
        n, s, q = c["n"], c["delta_sum_bb"][j], c["delta_sum_squares_bb2"][j]
        means.append(s / n)
        residual = q - s * s / n
        check(residual >= -1e-8, f"variance at {c['first_id']}")
        variances.append(max(0.0, residual) / (n * (n - 1)))
    return math.fsum(means) / len(cells), math.sqrt(math.fsum(variances)) / len(cells)


def pooled(rows, j):
    """Pooled sample SE for a subset with no cell-by-subset cross-tabulation."""
    n = sum(r["n"] for r in rows)
    key = PAIRS[j][0]
    mean = math.fsum(r[key]["mean"] * r["n"] for r in rows) / n
    ss = math.fsum(r["n"] * ((r["n"] - 1) * (r[key][SE] or 0) ** 2
                            + (r[key]["mean"] - mean) ** 2) for r in rows)
    return mean, math.sqrt(ss / (n * (n - 1))) if n > 1 else None


def interval(mean, se):
    return [mean - Z * se, mean + Z * se] if se else None


def verify(data, phase, seen):
    expected = dict(protocol="sizing-audit-v2", phase=phase, arms=ARMS, paired_deltas=PAIRS,
                    per_cell=N, budget_ms=2000, validation_samples=256, pilot_samples_per_round=64,
                    plain_menu_checks=120, stakes=STAKES, depths_bb=DEPTH, rake_bps=RAKE,
                    eligible="hi - lo >= 8 and largest active opponent bet + stack > lo",
                    include_to="original hybrid amount",
                    guard="switch only when validation gain over hybrid > 3 paired SE and minimum leave-one-out gain > 0")
    for k, v in expected.items():
        check(data[k] == v, f"{phase}/{k}")
    cells, overall, groups = data["cells"], data["overall"], data["diagnostics"]
    missing = set(itertools.product(SEATS, STREETS, FAMILIES))
    check(len(cells) == len(missing) == 120, phase)
    for c in cells:
        key = seats, street, family = c["seats"], c["street"], c["opponents"]
        check(key in missing, f"{phase}/{key}")
        missing.remove(key)
        first = PHASES[phase] | (FAMILIES.index(family) << 32) | (seats << 24) | (STREETS[street] << 16)
        ids = range(first, first + N)
        check(c["first_id"] == str(first) and seen.isdisjoint(ids), f"{phase}/seed {first}")
        seen.update(ids)
        check(c["n"] == N and count(c["off_menu"], N) and c["deals"] >= N, first)
        arms, sums, squares = c["profit_sum_bb"], c["delta_sum_bb"], c["delta_sum_squares_bb2"]
        check(len(arms) == len(ARMS) and len(sums) == len(squares) == len(PAIRS), first)
        check(all(math.isfinite(x) for x in arms + sums + squares), first)
        for j, (_, a, b) in enumerate(PAIRS):
            near(sums[j], arms[a] - arms[b], f"{first}/profit {j}")
        for raw, accepted, correction in ((0, 3, 6), (2, 4, 7)):
            near(squares[raw], squares[accepted] + squares[correction], f"{first}/guard")
        if not c["off_menu"]:
            check(squares[1] == squares[5] == 0, f"{first}/fixed")
    check(not missing and sum(c["deals"] for c in cells) == data["deals"], phase)
    check_row(overall, phase)
    check_cells(cells, overall, phase)
    for tag, row in groups.items():
        check_row(row, f"{phase}/{tag}")
    for tag, (key, val) in CELL_TAGS.items():
        check_cells([c for c in cells if c[key] == val], groups[tag], f"{phase}/{tag}")
    for parts in PARTITIONS:
        check_partition(overall, [groups[k] for k in parts], f"{phase}/{parts}")
    check_partition(groups["off_menu"], [groups[f"off_menu_{s}"] for s in STREETS],
                    f"{phase}/off-menu streets")
    check(not any(groups["all_coverable"][ABOVE]) and not groups["candidate_all_in"]["off_menu"],
          f"{phase}/coverage")
    check(groups["candidate_above_cover"]["n"] == overall[ABOVE][2] and
          groups["candidate_coverable"][ABOVE][2] == 0, f"{phase}/overhang")
    check(groups["multiple_can_act"]["n"] <= groups["multiway"]["n"] and
          groups["off_menu_multiway"]["n"] == groups["multiway"]["off_menu"], phase)
    for tag, j in (("off_menu", 1), ("guarded_strategies_differ", 5),
                   ("guarded_candidate_changed", 3), ("guarded_fixed_changed", 4)):
        changed = groups[tag]
        key = PAIRS[j][0]
        check(changed["n"] == changed[key]["changed"] == overall[key]["changed"], tag)
        for x, y in zip(moments(changed, j), moments(overall, j)):
            near(x, y, f"{phase}/{tag}/unchanged hands")
    for j, (key, _, _) in enumerate(PAIRS):
        mean, se = stratified(cells, j)
        if j < 2:
            result = data["primary_" + key]
            near(mean, result["mean"], key)
            near(se, result["stratified_paired_se"], key)
            ci = result["approx_joint_ci95"]
            check(len(ci) == 2, key)
            for u, v in zip(ci, interval(mean, se)):
                near(u, v, f"{phase}/{key}/interval")
        else:
            near(se, data["diagnostic_stratified_paired_se"][key], key)


def summary(rows, cells=None, full=False):
    n = sum(r["n"] for r in rows)
    out = dict(n=n, off_menu=sum(r["off_menu"] for r in rows),
               model_validation_vs_fixed_bb=math.fsum(r[MODEL] * r["n"] for r in rows) / n,
               profit_bb=[math.fsum(r["profit_bb"][i] * r["n"] for r in rows) / n
                          for i in range(len(ARMS))],
               se_method="stratified" if cells else "pooled_unstratified")
    if full:
        out[ABOVE] = [sum(r[ABOVE][i] for r in rows) for i in range(len(ARMS))]
        out["primary_joint_ci95_bb"] = {}
    paired = {}
    for j, (key, a, b) in enumerate(PAIRS):
        mean, se = stratified(cells, j) if cells else pooled(rows, j)
        near(mean, out["profit_bb"][a] - out["profit_bb"][b], key)
        if full:
            paired[NAMES[j]] = dict(mean=mean, paired_se=se,
                                    **{f: sum(r[key][f] for r in rows) for f in COUNTS})
            if j < 2:
                out["primary_joint_ci95_bb"][NAMES[j]] = interval(mean, se)
        else:
            paired[NAMES[j]] = [mean, se]
    out["paired_bb"] = paired
    return out


def collect(folder, version="0150"):
    reports, rounds, seen = [], {}, set()
    for phase in PHASES:
        src = folder / f"price-{phase}-{version}.json"
        text = src.read_text(encoding="utf-8-sig")
        d = json.loads(text)
        verify(d, phase, seen)
        reports.append(d)
        rounds[phase] = dict(source=src.name, sha256_utf8_lf=hashlib.sha256(text.encode()).hexdigest(),
                             cells=len(d["cells"]), deals=d["deals"], model_us=d["model_us"],
                             **summary([d["overall"]], d["cells"], full=True))
    cells = [c for d in reports for c in d["cells"]]
    check(len(seen) == N * len(cells), "decision IDs")
    overall = summary([d["overall"] for d in reports], cells, full=True)
    overall.update(cells=len(cells), deals=sum(d["deals"] for d in reports))
    tags = reports[0]["diagnostics"].keys()
    check(tags == reports[1]["diagnostics"].keys(), "subgroup availability")
    groups = {}
    for tag in sorted(tags):
        selected = None
        if tag in CELL_TAGS:
            key, val = CELL_TAGS[tag]
            selected = [c for c in cells if c[key] == val]
        groups[tag] = summary([r["diagnostics"][tag] for r in reports], selected)
    groups["candidate_nonjam"] = summary([r["diagnostics"][t] for r in reports for t in NONJAM])
    return dict(
        protocol="sizing-audit-v2", arms=ARMS, units="BB per eligible decision from current stack",
        samples_per_cell=N, pilot_samples_per_round=64, validation_samples=256, budget_ms=2000,
        primary_comparisons=NAMES[:2], joint_normal_critical_value=Z,
        subgroup_paired_bb_columns=["mean", "paired_se"],
        notes=[
            "Each cell fixes phase, seats, target street and external policy family. Cells receive equal weight.",
            "The two primary intervals use paired cell variances and Bonferroni normal limits within each result. The combined result reuses both phases.",
            "Other comparisons are exploratory. Subgroups overlap. Pooled subset errors use archived counts, means and unstratified paired errors because subset-by-cell moments are unavailable.",
            "Arm profits and model predictions have no archived second moments. Only paired payoff errors can be reconstructed.",
            "The first eligible hybrid wager on the target street is held aggressive. Outcomes are conditional on eligibility and one external simulated deal per decision.",
            "Multiway counts nonfolded opponents including all-ins. Multiple_can_act requires at least two active opponents.",
            "All_coverable requires all five wagers to fit the largest active opposing stack. Excess is refunded at settlement, but simulated responses can be sensitive to it.",
            "The guard switches only for validation gain above three paired SE and positive gain after every single-deal deletion. The threshold is a heuristic.",
            "Independent arithmetic checks cannot verify unarchived individual outcomes, hidden-card handling or the quality of simulated opponent policies.",
        ],
        rounds=rounds, combined=overall, diagnostics=groups)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("directory", type=Path, nargs="?", default=BENCHMARKS)
    parser.add_argument("--version", choices=VERSIONS, default="0150")
    parser.add_argument("--output", type=Path, help="Write UTF-8 JSON instead of printing to stdout")
    args = parser.parse_args()
    content = json.dumps(collect(args.directory, args.version), allow_nan=False, indent=2) + "\n"
    if args.output:
        protected = {f"{kind}-{phase}-{v}.json" for kind in ("price", "odds")
                     for phase in PHASES for v in VERSIONS}
        protected.update(f"price-summary-{v}.json" for v in VERSIONS if v != args.version)
        if args.output.resolve().name.lower() in protected:
            parser.error("Output would overwrite a source report or a different release")
        with args.output.open("w", encoding="utf-8", newline="\n") as dest:
            dest.write(content)
    else:
        print(content, end="")


if __name__ == "__main__":
    main()
