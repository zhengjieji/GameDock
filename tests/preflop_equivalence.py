"""Recheck every saved policy field except time, comparing matched trials."""
import argparse
import hashlib
import json
from pathlib import Path


def trials(report):
    cases = {}
    for case in report["cases"]:
        for trial in case["trials"]:
            key = case["id"], trial["seed"]
            if key in cases:
                raise ValueError(f"duplicate trial {key}")
            fixed = {k: v for k, v in trial["policy"].items() if k != "elapsed_ms"}
            cases[key] = (case["input"], fixed)
    return cases


def compare(before, after):
    old, new = trials(before), trials(after)
    if not old or old.keys() != new.keys():
        raise ValueError("trial sets differ or no trials were recorded")
    rows = []
    for key, (position, model) in old.items():
        other_position, other = new[key]
        if position != other_position:
            raise ValueError(f"{key} public config or holding changed")
        if model != other:
            changed = [k for k in set(model) | set(other) if k not in model or k not in other or model[k] != other[k]]
            raise ValueError(f"{key} changed fields {sorted(changed)}")
        digest = hashlib.sha256(json.dumps(model, sort_keys=True).encode()).hexdigest()
        rows.append(dict(case=key[0], seed=key[1], same_sha256=digest))
    sensitive = [r["id"] for r in after["cases"] if not r["same_highest"]]
    print("Identical on", len(rows), "fixed trials excluding elapsed_ms. Sensitive cases:", sensitive)
    return dict(before=before["binary_sha256"], after=after["binary_sha256"],
                order_changes_across_seeds=sensitive,
                description="Compare each trial.policy value after removing elapsed_ms. "
                            "SHA-256 of json.dumps(value,sort_keys=True) in Python 3.", trials=rows)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("before", type=Path)
    parser.add_argument("after", type=Path)
    parser.add_argument("--output", type=Path)
    args = parser.parse_args()
    result = compare(json.loads(args.before.read_bytes()), json.loads(args.after.read_bytes()))
    if args.output:
        args.output.write_text(json.dumps(result, indent=2, allow_nan=False)+"\n", encoding="utf-8")
