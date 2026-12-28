"""Short loopback ABBA benchmark of V2 review with and without response_check.

python -B tests/response_latency.py --binary ./pokerlab --report latency.json

The HTTP timer includes a new local connection, JSON encoding, the response body
and JSON decoding. The separate engine timer comes from the server. A deadline
is a censored run, never a successful measurement of all 2,000 deals.
"""
import argparse
from hashlib import sha256
import json
import os
from pathlib import Path
import platform
from statistics import median
from time import perf_counter

from response_check import FIELD, RULES, check, checked, fixture, key, move, multiway, post, server


SEED = 20261226
TARGET = 2000
BUDGET_MS = 1250  # Interactive replay, before any extended-budget recheck.
BLOCKS = 3
ORDER = "ABBA"


def positions(port):
    nine = checked([65 + 21 * i for i in range(9)], FIELD[:3], ante=1, include_to=[35])
    # Nine live hands. Seat 1 bets, seat 2 calls and seat 3 has a decision.
    nine.update(viewer=3, history=nine["history"][:9] + [
        move(1, "raise_to", 12, "flop"), move(2, "call", street="flop")])
    return {
        "river_2": fixture(port),  # docs/examples/river-response.json, frame 11
        "flop_4": dict(multiway(), include_to=[55]),
        "flop_9": nine,
    }


def digest(obj):
    return sha256(json.dumps(obj, sort_keys=True, separators=(",", ":"), allow_nan=False).encode()).hexdigest()


def observe(port, q, mode, controls):
    request = q if mode == "A" else dict(q, response_check=True)
    start = perf_counter()
    result = post(port, request)
    elapsed_ms = (perf_counter() - start) * 1000
    n, reason, ready = result["samples"], result["stop_reason"], result["review_ready"]
    check(0 <= n <= TARGET and reason == ("samples" if n == TARGET else "deadline"), "sample status")
    check(result["seed"] == SEED and result["position"]["actor"] == q["viewer"]
          and result["position"]["board"] == q["board"], "different public decision")
    check(ready == (n >= 8) and ("explanation" in result) == (ready and q["explain"]), "review status")
    check(("response_check" in result) == (ready and mode == "B"), "missing or unexpected response check")
    actions = result["actions"]
    check(bool(actions) == ready, "partial comparison exposed")
    if ready:
        check(result["range_model"] == "conditioned_v2", "changed model")
        check(all(("raise_to", to) in map(key, actions) for to in q["include_to"]), "missing exact size")
        # All rows, both axes of every paired error matrix and every leave-one-
        # out interval must match, including across explain on/off. Never pair
        # different sample counts just because the same seed was requested.
        reference = controls.setdefault(n, actions)
        check(actions == reference, f"changed V2 actions at {n} completed deals")
        if mode == "B":
            comparison = result["response_check"]
            check(comparison["samples"] == n and comparison["seed"] == SEED
                  and tuple(p["rule"] for p in comparison["profiles"]) == RULES, "profile headers")
            for p in comparison["profiles"]:
                check(list(map(key, p["actions"])) == list(map(key, actions)), "changed menu")
                for base, row in zip(actions, p["actions"]):
                    check(sum(row["replies"].values()) == n, "incomplete responses")
                    if p["rule"] == "base":
                        check(all(row[k] == v for k, v in base.items()), "base profile changed V2")
    return dict(mode=mode, samples=n, stop_reason=reason, status=result["review_status"],
                http_ms=round(elapsed_ms, 3), engine_ms=round(result["elapsed_ms"], 3))


def summarize(cell, controls):
    runs = cell["runs"]
    counts = {}
    for mode in ("A", "B"):
        rows = [r for r in runs if r["mode"] == mode]
        counts[mode] = {r["samples"] for r in rows if r["samples"] >= 8}
        complete = [r for r in rows if r["samples"] == TARGET]
        cell[mode] = dict(completed=len(complete), deadlines=len(rows)-len(complete))
        for k in ("http_ms", "engine_ms"):
            cell[mode]["median_" + k] = round(median(r[k] for r in complete), 4) if complete else None
    common = sorted(counts["A"] & counts["B"])
    cell["matched_actions_sha256"] = {str(n): digest(controls[n]) for n in common}
    cell["common_actions_equal"] = True if common else None
    cell["complete"] = len(runs) == BLOCKS * len(ORDER) and all(r["samples"] == TARGET for r in runs)
    # Preserve raw incomplete runs but do not present them as a speedup.
    ratio = None
    if cell["complete"]:
        ratio = round(cell["B"]["median_http_ms"] / cell["A"]["median_http_ms"], 4)
    cell["http_ratio_B_over_A"] = ratio


def measure(port, start):
    cases = {label: dict(q, budget_ms=BUDGET_MS, max_samples=TARGET, seed=SEED)
             for label, q in positions(port).items()}
    cells = [dict(case=label, explain=explain, runs=[]) for label in cases for explain in (False, True)]
    controls = {label: {} for label in cases}
    # Small, unmeasured warmup of both code paths and the explanation writer.
    for enabled in (False, True):
        post(port, dict(cases["river_2"], max_samples=32, response_check=enabled, explain=True))
    for cycle in range(BLOCKS):
        for cell in (cells if cycle % 2 == 0 else reversed(cells)):
            # Leave time for a complete block at the cooperative deadline.
            # Record missing blocks on a slower host rather than starting a soak.
            if perf_counter() - start > 35:
                break
            label = cell["case"]
            q = dict(cases[label], explain=cell["explain"])
            for mode in ORDER:
                cell["runs"].append(observe(port, q, mode, controls[label]))
    for cell in cells:
        summarize(cell, controls[cell["case"]])
    return dict(cases=cases, measurements=cells,
                all_completed=all(c["complete"] for c in cells),
                deadlines=sum(r["stop_reason"] == "deadline" for c in cells for r in c["runs"]),
                requests=sum(len(c["runs"]) for c in cells), planned=len(cells)*BLOCKS*len(ORDER))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--binary", type=Path, required=True)
    parser.add_argument("--report", type=Path)
    args = parser.parse_args()
    start = perf_counter()
    exe = args.binary.resolve()
    before = sha256(exe.read_bytes()).hexdigest()
    with server(exe) as port:
        report = measure(port, start)
    check(before == sha256(exe.read_bytes()).hexdigest(), "binary changed during benchmark")
    report.update(binary_sha256=before, platform=[platform.system(), platform.machine()],
                  logical_cpus=os.cpu_count(), python=platform.python_version(),
                  wall_seconds=round(perf_counter()-start, 3),
                  modes={"A": "default V2", "B": "V2 with response_check=true"},
                  order=ORDER, blocks_per_cell=BLOCKS,
                  timing="Fresh loopback TCP + HTTP + JSON encode/decode. Engine time is elapsed_ms. "
                         "Medians use only 2,000-deal completions. Ratios require all scheduled runs. "
                         "Fixture validation and two warmups are excluded. No concurrent requests.")
    if args.report:
        args.report.write_text(json.dumps(report, indent=2, allow_nan=False)+"\n", encoding="utf-8")
    for cell in report["measurements"]:
        print(cell["case"], "explain", cell["explain"], "HTTP ms A/B",
              cell["A"]["median_http_ms"], cell["B"]["median_http_ms"],
              "matched", list(cell["matched_actions_sha256"]))
    print(f'{report["requests"]}/{report["planned"]} requests, {report["deadlines"]} deadlines, '
          f'{report["wall_seconds"]} s')
    if not report["all_completed"]:
        raise SystemExit("Incomplete benchmark. See sample counts and stop reasons.")


if __name__ == "__main__":
    main()
