"""Rescore the paired external-sampling proposal experiment.

cargo test --release --offline --locked -p strategy-engine --lib paired_preflop_exploration -- --ignored --nocapture --test-threads=1 --format terse > .build-tools/exploration28.log
python -B tests/preflop_exploration.py --raw .build-tools/exploration28.log --output docs/benchmarks/preflop-exploration-0280.json
python -B tests/preflop_exploration.py --verify docs/benchmarks/preflop-exploration-0280.json

Set POKERLAB_EXPLORATION_PANEL=multi for the independent 14-case panel.
Use separate log and output paths, e.g. .build-tools/exploration28-multi.log
and docs/benchmarks/preflop-exploration-multi-0280.json. Verification detects
the panel from its source seed and checks every input, menu and seed.

For a smoke test, set POKERLAB_EXPLORATION_CASES or POKERLAB_EXPLORATION_SAMPLES
before running Cargo. Add --quick when reading nonstandard results. Such runs are
always labeled exploratory and still use the complete training budget per fit.
"""
import argparse
import hashlib
import json
import math
from pathlib import Path

from preflop_defense import DOCS, NOTES, ROOT, distinct, near, paired, require, summary


PANEL = "ca5087cd9c08511f1bb6b44152157e866d7a4d9ab2f59d6e0d6398b5e00b621a"
MULTI_PANEL = "ae1ee564171d237b98cbcaf84944414392e6b480dab6d64a177bcd4ed70f2264"
ORIGINAL = (28_100_401, 73_082_303, 91_705_259)
MULTI = (294_100_401, 373_082_303, 491_705_259)
STRIDES = (109_211, 131_011, 165_101)
N = 16_384
REFERENCES = ["v27", "explore", "equal_reference_mix"]
# Original defender panel, including the supplied raise and excluding
# the extra minimum raise from the older one-hand diagnostic.
RAISES = [(64, 85, 91), (45, 63, 68), (72, 88, 103), (101, 146, 147), (11, 13, 16),
          (54, 71, 84), (71, 76, 107), (104, 133), (373, 383, 537), (45, 49, 65)]
# Two independently specified questions per table size from 3 through 9.
# Each includes a legal price distinct from both automatically quoted sizes.
MULTI_RAISES = [(26, 34, 40), (23, 27, 33), (93, 107, 139), (32, 33, 46),
                (75, 98, 115), (20, 23, 29), (42, 46, 70), (97, 113, 139),
                (45, 61, 70), (7, 8, 10), (72, 83, 111), (152, 176, 220),
                (141, 161, 251), (16, 18, 23)]


def load_log(path, *, label="EXPLORE", case_name="paired_preflop_exploration"):
    blob = path.read_bytes()
    encoding = "utf-16" if blob.startswith((b"\xff\xfe", b"\xfe\xff")) else "utf-8-sig"
    lines = blob.decode(encoding).splitlines()
    results = [s for s in lines if s.startswith("test result:")]
    require(len(results) == 1 and results[0].startswith("test result: ok. 1 passed; 0 failed;"),
            "expected exactly one successful Rust test")
    # A test harness may prepend its test name without --format terse.
    prefix = label + " "
    return [json.loads(line.split(prefix, 1)[1], object_pairs_hook=distinct)
            for line in lines if line.startswith(prefix) or
            (case_name + " ... " + prefix in line)]


def count(x, limit):
    return type(x) is int and 0 <= x <= limit


def verify_scores(block, n, chip_factor=None):
    scores = block["scores"]
    require(len(scores) == 3, "missing reference or paired mixture")
    means = []
    for row in scores:
        high, low, equal = (row[k] for k in ("higher", "lower", "equal"))
        require(all(count(x, n) for x in (high, low, equal)) and high + low + equal == n,
                "invalid paired signs")
        total, square, lo, hi = (row[k] for k in ("sum", "sum_squares", "min", "max"))
        mean = total / n
        require(lo <= mean + 1e-9 and mean <= hi + 1e-9 and square >= 0
                and (hi > 0) == (high > 0) and (lo < 0) == (low > 0), "invalid extremes")
        centered = square - total * mean
        require(centered >= -1e-10 * max(1., square), "negative sample variance")
        se = math.sqrt(max(0., centered) / (n * (n-1)))
        loo = [(total - x)/(n-1) for x in (hi, lo)]
        near(row["delta_bb"], mean)
        near(row["paired_se_bb"], se)
        require(len(row["leave_one_out_bb"]) == 2, "invalid deletion range")
        for actual, expected in zip(row["leave_one_out_bb"], loo):
            near(actual, expected)
        paired(mean, se, loo, n)
        if chip_factor is not None:
            # Each deal's defender difference is the sum of integer chip
            # changes divided by BB and seat count. The mixture halves it.
            for x in [total, lo, hi]:
                chips = x * chip_factor
                require(abs(chips - round(chips)) < 1e-5, "nonintegral defender chip change")
        means.append((mean, se))
    a, b, mix = scores
    near(mix["sum"] / n, (a["sum"] + b["sum"]) / (2*n))
    near(mix["sum_squares"] / n,
         (a["sum_squares"] + b["sum_squares"] + 2*block["sum_products"]) / (4*n))
    sa, sb, sm = [se for _, se in means]
    require(abs(sa-sb)-1e-9 <= 2*sm <= sa+sb+1e-9, "inconsistent covariance")
    return means


def verify_case(row, q, i, n, formal, multi, *, bases=None, rates=(0., .5)):
    require(row["case"] == i + 1 and row["input"] == q, "question order or prefix changed")
    require(row["formal"] is formal and row["samples"] == n, "mixed protocol or sample count")
    require(row["exploration"] == list(rates), "unexpected proposal rates")
    if bases is None:
        bases = MULTI if multi else ORIGINAL
    require([row[k] for k in ("source_seed", "reference_seed", "deal_seed")] ==
            [seed + i*step for seed, step in zip(bases, STRIDES)], "seed mismatch")
    require(len(row["training"]) == 4, "need two sources and two independent references")
    for fit in row["training"]:
        require(fit["samples"] == 65_536 and fit["adjustment_per_class"] == 256
                and type(fit["cells"]) is int and fit["cells"] > 0, "training mismatch")
    counts = row["class_counts"]
    require(len(counts) == 169 and sum(counts) == n and all(count(x, n) for x in counts),
            "incorrect opening class counts")
    players = q["players"]
    folded = {j % players for j, a in enumerate(q["history"]) if a["action"] == "fold"}
    actor = len(q["history"]) % players
    seats = [j for j in range(players) if j != actor and j not in folded]
    require(row["actor"] == actor and row["defenders"] == seats and seats, "wrong eligible seats")
    if multi:
        calls = sum(a["action"] == "call" for a in q["history"])
        require(players == 3 + i//2 and (calls == 0 if i % 2 else calls >= 2),
                "incorrect table size or public history group")
    raises = (MULTI_RAISES if multi else RAISES)[i]
    expected = ["Check"] if i == (0 if multi else 5) else ["Fold", "Call"]
    expected.extend(f"Raise({x})" for x in raises)
    expected.append("Jam")
    require(row["actions"] == expected and q["answer"]["to"] in raises, f"case {i+1}: root menu mismatch")
    require(len(row["coverage"]) == 2, "wrong reference count")
    for r, rows in enumerate(row["coverage"]):
        require(len(rows) == len(expected) and sum(c["roots"] for c in rows) == n,
                "inconsistent reference openings")
        for action, c in zip(expected, rows):
            require(count(c["roots"], n) and count(c["first"], c["roots"]*len(seats)),
                    "invalid eligible opportunities")
            if action == "Fold":
                require(c["first"] == 0, "root fold generated a response")
            for key in ("missing_first", "decisions", "missing"):
                require(len(c[key]) == 2, "missing arm")
            for first_miss, total, miss in zip(c["missing_first"], c["decisions"], c["missing"]):
                require(count(first_miss, c["first"]) and count(total, c["first"] * 14)
                        and total >= c["first"] and count(miss, total)
                        and 0 <= miss - first_miss <= total - c["first"], "invalid fallback counts")
        # No change in earnings is possible without a decision.
        score = row["defense"]["scores"][r]
        acted_bound = sum(min(c["roots"], c["first"]) for c in rows)
        require(score["higher"] + score["lower"] <= acted_bound, "payoff changed without acting")
    return {
        "defense": verify_scores(row["defense"], n, 2 * len(seats) * q["bb"]),
        "opening": verify_scores(row["opening"], n),
    }


def coverage(rows, references=REFERENCES, *, action=None):
    out = {}
    for index, name in enumerate(references[:2]):
        records = [x for row in rows for a, x in zip(row["actions"], row["coverage"][index])
                   if action is None or a == action]
        first = sum(x["first"] for x in records)
        missing = [sum(x["missing_first"][arm] for x in records) for arm in range(2)]
        out[name] = dict(first_opportunities=first, missing=missing,
                         fallback_rate=[x/first if first else None for x in missing])
    return out


def verify_panel(rows, quick, *, seeds=(ORIGINAL, MULTI), rates=(0., .5)):
    require(rows, "missing trial records")
    multi = rows[0]["source_seed"] == seeds[1][0]
    name, digest, size = (("preflop-explore-multi.json", MULTI_PANEL, 14) if multi else
                          ("preflop-defenders.json", PANEL, 10))
    blob = (DOCS / "examples" / name).read_bytes().replace(b"\r\n", b"\n")
    require(hashlib.sha256(blob).hexdigest() == digest, "defender panel changed")
    panel = json.loads(blob, object_pairs_hook=distinct)
    require(1 <= len(rows) <= len(panel) == size, "missing or duplicate records")
    n = rows[0]["samples"]
    require(count(n, 65_536) and n >= 2, "invalid evaluation count")
    formal = len(rows) == len(panel) and n == N
    require(formal or quick, "nonstandard run, use --quick to inspect it")
    json.dumps(rows, allow_nan=False)
    checked = [verify_case(row, panel[i], i, n, formal, multi, bases=seeds[int(multi)], rates=rates)
               for i, row in enumerate(rows)]
    return multi, digest, n, formal, checked


def panel_scores(checked, references, *, by_case):
    results = {
        metric: {ref: summary([c[metric][r] for c in checked]) for r, ref in enumerate(references)}
        for metric in ["defense", "opening"]
    }
    if by_case and len(checked) > 1:
        # Preserve each individual omission in panel order, in addition to
        # the min/max bounds that both archives already share.
        for metric, refs in results.items():
            for r, stats in enumerate(refs.values()):
                means = [c[metric][r][0] for c in checked]
                omissions = [math.fsum(means[:i] + means[i+1:]) / (len(means)-1)
                             for i in range(len(means))]
                near(min(omissions), stats["leave_one_case_out_bb"][0])
                near(max(omissions), stats["leave_one_case_out_bb"][1])
                stats["by_omitted_case_bb"] = omissions
    return results


def report(rows, quick):
    multi, digest, n, formal, checked = verify_panel(rows, quick)
    results = panel_scores(checked, REFERENCES, by_case=multi)
    return dict(
        experiment="paired_preflop_exploration", protocol="standard" if formal else "quick",
        panel_sha256=digest, cases=len(rows), samples_per_case=n, total_deals=n*len(rows),
        arms=["v27", "explore"], exploration=[0., .5],
        training_order=["source_v27", "source_explore", "reference_v27", "reference_explore"],
        score_order=REFERENCES, summary=results, first_response_coverage=coverage(rows),
        statistics=NOTES,
        interpretation=[
            "All contrasts are explore minus v27 in BB per initial joint deal, conditional on the fitted strategies.",
            "Defense changes every preflop response of one eligible seat at a time. Average that seat's own change over all eligible seats before averaging deals, including zero for root folds and seats not reached.",
            "Opening compares only the acting seat's first distribution, integrating both candidate mixes over all actions against one fixed continuation. Both experiments use the same deals.",
            "All private cards are redrawn under the public prefix, including folders. The input hand only defines the question. The public-history postflop model is common to every replay.",
            "The two references share deals. Their equal-weight change is computed per deal, accounting for covariance. Sum products and squared deltas are retained to verify paired uncertainty.",
            "First response counts pool opportunities, not case means. Subsequent paths may diverge. Missing counts measure use of the prior and do not establish playing strength.",
        ],
        records=rows)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    src = parser.add_mutually_exclusive_group()
    src.add_argument("--raw", "--log", type=Path, default=ROOT / ".build-tools/exploration28.log")
    src.add_argument("--verify", "--report", type=Path)
    parser.add_argument("--output", type=Path)
    parser.add_argument("--quick", action="store_true")
    args = parser.parse_args()
    if args.verify:
        if args.output:
            parser.error("--verify is read-only")
        saved = json.loads(args.verify.read_bytes(), object_pairs_hook=distinct)
        result = report(saved["records"], args.quick)
        require(saved == result, "archive differs from recomputed summary")
    else:
        result = report(load_log(args.raw), args.quick)
        if args.output:
            args.output.write_text(json.dumps(result, indent=2, allow_nan=False) + "\n", encoding="utf-8")
    print(result["protocol"], result["cases"], "cases", result["total_deals"], "joint deals")
    for metric, refs in result["summary"].items():
        for name, stats in refs.items():
            print(f"{metric} {name}: {stats['mean_bb']:+.6f} BB, paired SE {stats['conditional_se_bb']:.6f}, "
                  f"positive {stats['positive_cases']}/{stats['cases']}")
            if name == "equal_reference_mix" and stats["leave_one_case_out_bb"]:
                low, high = stats["leave_one_case_out_bb"]
                print(f"  Leave one case out: [{low:+.6f}, {high:+.6f}] BB")
    print("First response coverage", result["first_response_coverage"])


if __name__ == "__main__":
    main()
