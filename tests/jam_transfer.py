"""Verify one-seat transfer after integrating responses to an opening shove.

Run the following once each for POKERLAB_EXPLORATION_PANEL=defenders and
POKERLAB_EXPLORATION_PANEL=multi, substituting multi in both file names.

cargo test --release --offline --locked -p strategy-engine --lib paired_integrated_jam -- --ignored --nocapture --test-threads=1 --format terse > .build-tools/jam-defenders33.log
python -B tests/jam_transfer.py --raw .build-tools/jam-defenders33.log --output docs/benchmarks/jam-defenders-0330.json
python -B tests/jam_transfer.py --verify docs/benchmarks/jam-defenders-0330.json
python -B tests/jam_transfer.py --verify docs/benchmarks/jam-defenders-0330.json docs/benchmarks/jam-multi-0330.json

Both panels reuse public questions from the exploration experiment. Training,
reference and evaluation seeds are separate from that experiment. Only a full
successful run with the frozen protocol can be archived.
"""
import argparse
import json
from pathlib import Path

from preflop_defense import NOTES, distinct, near, require
from preflop_exploration import count, coverage, load_log, panel_scores, verify_panel


SEEDS = ((33_100_401, 83_082_303, 101_705_259),
         (334_100_401, 413_082_303, 531_705_259))
RATES = (0., 0.)
TEST = "paired_integrated_jam"
REFERENCES = ["v27", "integrated", "equal_reference_mix"]
ORDER = ["source_v27", "source_integrated", "reference_v27", "reference_integrated"]


def check_jam(row):
    """Count trained classes at the three specified paths, not their reach."""
    n = len(row["defenders"])
    stacks = row["input"]["stacks"]
    deep = sum(stacks[s] > stacks[row["actor"]] for s in row["defenders"])
    for index, fit in enumerate(row["training"]):
        require(fit["integrated"] is bool(index % 2), "training arm changed")
        counts = fit["jam_classes"]
        require(len(counts) == 3 and all(count(x, 169) for x in counts)
                and sum(counts) <= fit["cells"], "invalid shove class counts")
        if "Jam" not in row["actions"]:
            require(counts == [0, 0, 0], "no shove in menu")
        if n == 1:
            require(counts[1:] == [0, 0], "impossible second responder")
    if "Jam" in row["actions"]:
        index = row["actions"].index("Jam")
        for reference in row["coverage"]:
            c = reference[index]
            require(c["first"] == c["roots"] * n, "missing response to a shove")
            if deep == 0:
                require(c["decisions"] == [c["first"]] * 2, "unexpected side-pot action")
                if n <= 2:
                    for arm, missed in enumerate(c["missing_first"]):
                        # No re-raise is possible. These paths exhaust responses
                        # when at most two opponents can still act.
                        counts = row["training"][arm]["jam_classes"]
                        if counts == [169] + [169 if n == 2 else 0] * 2:
                            require(missed == 0, "missing policy despite complete coverage")
    return deep


def class_counts(rows):
    # Do not count a nonexistent second decision as 169 missing classes.
    jams = [x for x in rows if "Jam" in x["actions"]]
    second = [x for x in jams if len(x["defenders"]) >= 2]
    paths = [jams, second, second]
    return {
        "cases_per_path": [len(p) for p in paths],
        "trained_classes": {name: [sum(x["training"][i]["jam_classes"][j] for x in p)
                                   for j, p in enumerate(paths)] for i, name in enumerate(ORDER)},
    }


def report(rows):
    multi, digest, n, formal, checked = verify_panel(rows, True, seeds=SEEDS, rates=RATES)
    require(formal, "need full panel at 16384 deals per case")
    deep = [check_jam(row) for row in rows]
    scores = panel_scores(checked, REFERENCES, by_case=True)
    result = dict(
        experiment=TEST, protocol="standard", panel="multi" if multi else "defenders",
        panel_sha256=digest, cases=len(rows), samples_per_case=n, total_deals=n*len(rows),
        arms=REFERENCES[:2], exploration=list(RATES), training_order=ORDER,
        score_order=REFERENCES, summary=scores, statistics=NOTES,
        first_response_coverage=coverage(rows, REFERENCES),
        jam_first_response_coverage=coverage(rows, REFERENCES, action="Jam"),
        jam_class_order=["first_response", "after_first_fold", "after_first_call"],
        jam_class_counts=class_counts(rows),
        cases_with_two_or_more_deeper_defenders=[i + 1 for i, k in enumerate(deep) if k >= 2],
        interpretation=[
            "Integrated minus V27, BB per initial deal. Equal case weights. Both reference profiles share deals, with covariance included in the equal reference mixture.",
            "Defense substitutes one seat's preflop responses at a time and averages its terminal stack change across eligible seats, including zero when not reached.",
            "Opening integrates the initial actor's two alternative action distributions against the same continuation. Both measures use the same deals.",
            "Every seat is redealt under the public prefix. Input cards are placeholders. Defenders case 1 is the public spot of the AKo diagnostic, with the listed raise menu and all hands redrawn.",
            "Coverage pools first opportunities by reference. Missing counts in arm order measure prior use. The jam subset includes only initial shoves. Training class counts (out of 169) are not reach-weighted.",
            "Second-response counts are zero with a single defender. Even one deeper seat can have a legal raise while another seat waits. Two deeper seats can contest a side pot. These paths need not cover all responses.",
            "The two panels reuse public questions with fresh seeds. This is a paired comparison conditional on the fitted strategies, not a test on unseen public spots.",
        ],
        records=rows,
    )
    if not multi:
        subset = panel_scores(checked[1:], REFERENCES, by_case=True)
        for metric, refs in subset.items():
            for name, stats in refs.items():
                near(stats["mean_bb"], scores[metric][name]["by_omitted_case_bb"][0])
        result["excluding_diagnostic_case_1"] = subset
    return result


def verify(path):
    saved = json.loads(path.read_bytes(), object_pairs_hook=distinct)
    result = report(saved["records"])
    require(result == saved, "archive differs from recomputed summary")
    return result


def print_scores(label, scores):
    for metric, refs in scores.items():
        for name, stats in refs.items():
            lo, hi = stats["leave_one_case_out_bb"]
            print(f"{label} {metric} {name}: {stats['mean_bb']:+.6f} BB, "
                  f"paired SE {stats['conditional_se_bb']:.6f}, "
                  f"positive {stats['positive_cases']}/{stats['cases']}, "
                  f"leave one case out [{lo:+.6f}, {hi:+.6f}] BB")


def combined(archives):
    panels = {r["panel"]: r["records"] for r in archives}
    require(len(archives) == 2 and set(panels) == {"defenders", "multi"},
            "specify one archive or one of each panel")
    # Give each public question one vote, not each panel. No extra training
    # replicates arise from reuse of both reference policies on the same deal.
    checked = []
    for name in ("defenders", "multi"):
        checked.extend(verify_panel(panels[name], False, seeds=SEEDS, rates=RATES)[-1])
    print_scores("pooled", panel_scores(checked, REFERENCES, by_case=True))
    print_scores("pooled_excluding_defenders_1", panel_scores(checked[1:], REFERENCES, by_case=True))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    source = parser.add_mutually_exclusive_group(required=True)
    source.add_argument("--raw", "--log", type=Path)
    source.add_argument("--verify", type=Path, nargs="+")
    parser.add_argument("--output", type=Path)
    args = parser.parse_args()
    if args.verify:
        if args.output:
            parser.error("--verify is read-only")
        archives = [verify(path) for path in args.verify]
        if len(archives) > 1:
            return combined(archives)
        result = archives[0]
    else:
        result = report(load_log(args.raw, label="INTEGRATE", case_name=TEST))
        if args.output:
            if args.output.resolve() == args.raw.resolve():
                parser.error("refusing to replace the log")
            args.output.write_text(json.dumps(result, indent=2, allow_nan=False) + "\n", encoding="utf-8")
    print(result["panel"], result["cases"], "cases", result["total_deals"], "joint deals")
    for label in ["summary", "excluding_diagnostic_case_1"]:
        print_scores(label, result.get(label, {}))
    print("Shove response coverage", result["jam_first_response_coverage"])
    print("Shove class counts", result["jam_class_counts"])


if __name__ == "__main__":
    main()
