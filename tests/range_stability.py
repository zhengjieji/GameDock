"""Reproduce same-model variation of range estimates with independent RNG streams.

Compare the raw histogram of hypothetical hands actually drawn for a seat
with its conditional expectation given the other simulated seats. Neither
measurement sees a real opponent hand or any of the original runout.
"""
import argparse
import hashlib
import json
import math
import os
from pathlib import Path
import statistics
import subprocess
from urllib.parse import urlsplit

from review_explanation import post, check, ARCHIVE


def move(seat, action, to=0, street='preflop'):
    return dict(seat=seat, action=action, to=to, street=street)


def cases():
    report = json.loads(ARCHIVE.read_bytes())
    example = report["example"]["q"]
    turn = next(d["q"] for d in report["decisions"] if len(d["q"]["board"]) == 4)
    common = dict(stacks=[200, 120, 180, 240, 110, 215, 320, 185, 270],
                  sb=1, bb=2, ante=1, button=0, rake_bps=300, rake_cap=6,
                  hole=["As", "Kd"], include_to=[])
    yield "four_flop", example
    yield "four_turn", turn
    yield "nine_preflop", dict(common, viewer=0, board=[], history=[
        move(3, "raise_to", 6), move(4, "fold"), move(5, "fold"),
        move(6, "call"), move(7, "fold"), move(8, "fold")])
    limp = [move(i, "call") for i in (3, 4, 5, 6, 7, 8, 0, 1)] + [move(2, "check")]
    yield "nine_flop", dict(common, viewer=3, board=["Ks", "Th", "4d"], history=limp + [
        move(1, "raise_to", 12, "flop"), move(2, "call", street="flop")])


def collapse(combos):
    rows = [0.0] * 169
    for (a, s, b, t), p in combos:
        hi, lo = sorted("AKQJT98765432".index(r) for r in (a, b))
        idx = (hi * 13 + lo) if s == t else (lo * 13 + hi)
        rows[idx] += p
    check(abs(math.fsum(rows) - 1) < 1e-9, "marginals unnormalized")
    return rows


def seat_stats(rows):
    def summarize(vectors):
        cols = list(zip(*vectors))
        trace = math.fsum(statistics.variance(c) for c in cols)
        return math.sqrt(trace / 169) * 100, trace
    observed, conditional = zip(*rows)
    raw, v0 = summarize(observed)
    adjusted, v1 = summarize(conditional)
    diffs = [[a - b for a, b in zip(x, y)] for x, y in rows]
    # Squared gap of two sample means with the paired variance of the
    # difference removed. Can be negative under finite-sample variation.
    energy = math.fsum(statistics.mean(c)**2 for c in zip(*diffs))
    noise = summarize(diffs)[1] / len(rows)
    return dict(histogram_rms_pp=raw, conditional_rms_pp=adjusted,
                trace_ratio=v1/v0 if v0 else None, squared_mean_gap=energy,
                paired_noise_energy=noise, residual=energy-noise)


def run(port, q, seeds, count):
    by_seat = {}
    times = []
    fixed = dict(q, max_samples=count, budget_ms=2000)
    fixed.pop("seed", None)
    for seed in seeds:
        result = post(port, dict(fixed, seed=seed))
        times.append(result["elapsed_ms"])
        model = result["explanation"]
        check(model["range_method"] == "conditional", "Expected conditional marginals")
        for item in model["ranges"]:
            seat = item["seat"]
            if result["position"]["seats"][seat]["state"] != "active":
                continue
            tables = [[sum(row) for row in target["counts"]]
                      for response in model["responses"] for target in response["by_class"]
                      if target["seat"] == seat]
            check(tables and all(t == tables[0] for t in tables), "seat class totals changed")
            check(len(tables[0]) == 169 and sum(tables[0]) == count, "wrong count")
            by_seat.setdefault(seat, []).append(([c/count for c in tables[0]], collapse(item["combos"])))
    check(by_seat and all(len(rows) == len(seeds) for rows in by_seat.values()), "missing trials")
    return dict(request=fixed, elapsed_ms=times, seats={s: seat_stats(r) for s, r in by_seat.items()})


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path)
    args = parser.parse_args()
    binary = Path(os.environ["POKERLAB_BIN"]).resolve()
    env = {k: v for k, v in os.environ.items() if not k.startswith("POKERLAB_")}
    server = subprocess.Popen([str(binary), "--bind", "127.0.0.1:0"], env=env,
                              stdout=subprocess.PIPE, text=True, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
    try:
        url = urlsplit(server.stdout.readline().split()[1])
        check(url.hostname == '127.0.0.1' and url.port, "loopback required")
        rows = {}
        for case, (name, q) in enumerate(cases()):
            seeds = [8710207 + case*1000000 + i*31607 for i in range(10)]
            rows[name] = dict(seeds=seeds, **run(url.port, q, seeds, 1024))
    finally:
        server.terminate()
        server.wait(timeout=5)
        server.stdout.close()
    report = dict(binary_sha256=hashlib.sha256(binary.read_bytes()).hexdigest(),
                  statistic="sqrt(mean of 169 across-seed sample variances) in percentage points",
                  scope="Within-model sampling variation only. No population accuracy claim.",
                  cases=rows)
    data = json.dumps(report, allow_nan=False, indent=2) + "\n"
    if args.output:
        args.output.write_text(data, encoding="utf-8")
    else:
        print(data, end="")


if __name__ == "__main__":
    main()
