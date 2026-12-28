"""Paired HTTP acceptance on identical sampled games across two local builds."""
import argparse
import hashlib
import json
import statistics
from pathlib import Path

from preflop_matrix import cases
from preflop_policy import DRILL, check, server, without_time

ROOT = Path(__file__).resolve().parents[1]


def fixtures():
    def read(tag):
        return json.loads((ROOT / "docs/examples" / f"preflop-{tag}.json").read_bytes())

    spots = read("positions")
    for q in spots:
        yield f"P{q['players']:02}", q
    yield "R09", read("robustness")[9]
    yield "D10", read("depth")[9]


def measure(binary, row, seed, matrix):
    q = dict(row, adaptive=True, seed=seed, include_to=row["answer"]["to"])
    q.pop("table", None)
    if matrix:
        for key in ("answer", "budget_ms", "max_samples"):
            q.pop(key, None)
        q.update(inspect=True, range_samples=1024)
    else:
        q.update(max_samples=512, budget_ms=2000)
    key = "range_eval" if matrix else "adaptive"
    with server(binary) as post:
        response, ms = post(DRILL, q)
        first = response[key]
        check(len(first["table"]) == 169 and first["training_seed"] == seed, "partial strategy")
        check(first["samples_per_class" if matrix else "samples"] == q["range_samples" if matrix else "max_samples"],
              "wrong sample budget")
        check(first["train_samples"] == 65536 and first["adjustment_per_class"] == 256, "training budget")
        repeated, repeat_ms = post(DRILL, q)
        check(without_time(first) == without_time(repeated[key]), "repeat changed strategy or estimates")
    # Only compare the deterministic response. The separate baseline
    # simulation is time-limited. It does count toward both wall times.
    stable = dict(position=response["position"], choices=response["choices"], result=without_time(first))
    digest = hashlib.sha256(json.dumps(stable, sort_keys=True).encode()).hexdigest()
    return digest, dict(first_http_ms=round(ms, 2), repeat_http_ms=round(repeat_ms, 2))


def run(previous, current, output):
    rows = []
    singles = list(fixtures())
    jobs = [(name, q, 42, False) for name, q in singles]
    for seed in (183073, 704763):
        jobs.extend((name, q, seed, False) for name, q in singles if name in {"P06", "P09", "R09", "D10"})
    jobs.extend((name, q, 42, True) for name, q, _ in cases() if name in {"A02", "A06", "A09", "BTN"})
    for i, (name, q, seed, matrix) in enumerate(jobs):
        pair = [("before", previous), ("after", current)]
        if i % 2:
            pair.reverse()
        metrics = {}
        signatures = []
        for side, binary in pair:
            sig, metrics[side] = measure(binary, q, seed, matrix)
            signatures.append(sig)
        check(signatures[0] == signatures[1], f"{name} / {seed} changed results")
        print(name, seed, metrics, flush=True)
        rows.append(dict(case=name, seed=seed, matrix=matrix, order=[side for side, _ in pair],
                         identical_sha256=signatures[0], **metrics))

    def summary(group):
        def median(field):
            return statistics.median(1 - r["after"][field] / r["before"][field] for r in group)
        return dict(n=len(group), first_reduction=median("first_http_ms"), repeat_reduction=median("repeat_http_ms"))

    doc = dict(before_sha256=hashlib.sha256(previous.read_bytes()).hexdigest(),
               after_sha256=hashlib.sha256(current.read_bytes()).hexdigest(),
               method="Windows loopback. One fresh process per binary per case. Alternating order. "
                      "Median of paired HTTP time reductions. Each digest covers choices, position and all "
                      "adaptive or range_eval fields except elapsed_ms. No threshold on wall times.",
               singles=summary([r for r in rows if not r["matrix"]]),
               ranges=summary([r for r in rows if r["matrix"]]), pairs=rows)
    output.write_text(json.dumps(doc, indent=2, allow_nan=False)+"\n", encoding="utf-8")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--before", type=Path, required=True)
    parser.add_argument("--after", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    run(args.before.resolve(), args.after.resolve(), args.output)
