"""Verify the all-class opening comparison, or turn its Rust output into JSON.

cargo test --locked --release -p strategy-engine --lib paired_openings -- --ignored --nocapture --test-threads=1
python -B tests/preflop_openings.py --raw run.txt --output openings.json
python -B tests/preflop_openings.py --report openings.json
"""
import argparse
import hashlib
import json
import math
from pathlib import Path
from statistics import fmean

PANEL = Path(__file__).resolve().parents[1] / "docs/examples/preflop-all-classes.json"
TRAIN = [201117, 302777, 404507]
DEALS = [973733, 862177, 751469]
NAMES = ["previous", "current", "equal_weight"]


def check(ok, label):
    if not ok:
        raise ValueError(label)


def scores(rows):
    stats = {}
    for i, name in enumerate(NAMES):
        part = [r["scores"][i] for r in rows]
        stats[name] = {
            "delta_bb": fmean(v["delta_bb"] for v in part),
            "min_bb": min(v["delta_bb"] for v in part),
            "max_bb": max(v["delta_bb"] for v in part),
        }
    return stats


def validate(rows):
    data = PANEL.read_bytes().replace(b"\r\n", b"\n")
    digest = hashlib.sha256(data).hexdigest()
    check(digest == "73be1586511921c49feb6f395f01ed02c594d6e58ba65906a65c002d3396f08f",
          "all-class fixture changed")
    questions = json.loads(data)
    check(len(rows) == 24 and len(questions) == 8, "missing comparisons")
    by_seats = []
    for seats, q in enumerate(questions, 2):
        selected = [row for row in rows if row["players"] == seats]
        check(q["players"] == seats and len(selected) == 3, "missing table size or repeat")
        for j, row in enumerate(selected):
            check(row["deal_seed"] == DEALS[j] and row["reference_seed"] == TRAIN[j] and
                  row["opening_seeds"] == [s for s in TRAIN if s != TRAIN[j]], "seed reuse")
            counts = row["class_counts"]
            check(len(counts) == 169 and all(type(c) is int and c > 0 for c in counts)
                  and sum(counts) == row["samples"] == 32768, "incomplete class coverage")
            actions = row["actions"]
            check(actions == selected[0]["actions"] and len(actions) == len(set(actions))
                  and actions[:2] == ["Fold", "Call"] and actions[-1] == "Jam" and
                  f"Raise({q['answer']['to']})" in actions, "incomparable bet menu")
            for key in ["previous_frequency", "current_frequency"]:
                freq = row[key]
                check(len(freq) == len(actions) and all(0 <= p <= 1 for p in freq) and
                      math.isclose(math.fsum(freq), 1, abs_tol=1e-10), "invalid opening mix")
            pairs = row["scores"]
            check([r["reference"] for r in pairs] == NAMES, "missing reference")
            for i, pair in enumerate(pairs):
                lo, hi = pair["leave_one_out_bb"]
                expected = (pair["current_bb"] - pair["previous_bb"] if i < 2 else
                            (pairs[0]["delta_bb"] + pairs[1]["delta_bb"]) / 2)
                check(lo <= pair["delta_bb"] <= hi and pair["paired_se_bb"] >= 0 and
                      math.isclose(expected, pair["delta_bb"], abs_tol=1e-10), "invalid contrast")
            a, b, joint = (v["paired_se_bb"] for v in pairs)
            check(abs(a-b)-1e-10 <= 2*joint <= a+b+1e-10, "inconsistent paired uncertainties")
        by_seats.append({"players": seats, "scores": scores(selected)})
    return {
        "panel_sha256": digest,
        "samples": sum(r["samples"] for r in rows),
        "interpretation": [
            "Only the opening mix changes within one comparison. All later actions use the reference profile.",
            "Both references share every evaluation deal. Paired errors are conditional on the fitted profiles.",
            "Training seeds overlap between rows. Each player count has only one public prefix.",
            "The overall figure weights these eight positions equally. It does not measure exploitability."
        ],
        "overall": scores(rows),
        "by_seats": by_seats,
        "runs": rows,
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    source = parser.add_mutually_exclusive_group(required=True)
    source.add_argument("--report", type=Path)
    source.add_argument("--raw", type=Path)
    parser.add_argument("--output", type=Path)
    args = parser.parse_args()
    if args.report:
        saved = json.loads(args.report.read_bytes())
        result = validate(saved["runs"])
        check(result == saved, "stored summary differs from runs")
    else:
        output = args.raw.read_text("utf-8-sig")
        check("test result: ok. 1 passed; 0 failed" in output, "Rust comparison did not finish")
        result = validate([json.loads(line.split("OPENINGS ", 1)[1])
                           for line in output.splitlines() if "OPENINGS {" in line])
    if args.output:
        with args.output.open("x", encoding="utf-8") as dst:
            json.dump(result, dst, allow_nan=False, indent=2)
            dst.write("\n")
    for entry in result["by_seats"]:
        print(entry["players"], *(f"{entry['scores'][name]['delta_bb']:+.5f}" for name in NAMES))
    print("mean", *(f"{result['overall'][name]['delta_bb']:+.5f}" for name in NAMES))
    print("deals", result["samples"])


if __name__ == "__main__":
    main()
