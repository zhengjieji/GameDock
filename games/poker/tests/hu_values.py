"""Audit the HU push/fold service using only Python's standard library.

Set POKERLAB_BIN to the server executable. Run python -B tests/hu_values.py
with optional --output FILE. The service runs in a temporary loopback process.
"""
import argparse
from collections import Counter
import hashlib
import http.client
from itertools import combinations
import json
import math
import os
from pathlib import Path
import platform
import statistics
import struct
import subprocess
import tempfile
import time
from urllib.parse import urlsplit

ROOT = Path(__file__).resolve().parents[1]
MODEL = ROOT / "crates/strategy-engine/models/hu169-v1.bin"
RANKS = "AKQJT98765432"
LABELS = [a + b if a == b else a + b + "s" if i < j else b + a + "o"
          for i, a in enumerate(RANKS) for j, b in enumerate(RANKS)]
BOARDS = math.comb(48, 5)
DEALS = math.comb(52, 2) * math.comb(50, 2) * BOARDS


def check(condition, message):
    if not condition:
        raise AssertionError(message)


def label(a, b):
    if a[0] == b[0]:
        return a[0] + b[0]
    high, low = sorted((a[0], b[0]), key=RANKS.index)
    return high + low + ("s" if a[1] == b[1] else "o")


def joint():
    # Expand both seats completely. No representative hand, suit orbit,
    # precomputed compatible-combo formula or sampling is used for weights.
    deck = [r + s for r in RANKS for s in "cdhs"]
    ids = {name: i for i, name in enumerate(LABELS)}
    holes = [((1 << a) | (1 << b), ids[label(deck[a], deck[b])])
             for a, b in combinations(range(52), 2)]
    combos = Counter(i for _, i in holes)
    ways = [[0] * 169 for _ in LABELS]
    for left, i in holes:
        for right, j in holes:
            if not left & right:
                ways[i][j] += 1
    check(len(holes) == 1326 and len(combos) == 169, "bad deck expansion")
    check((ways[0][14], ways[0][0], ways[13][13], ways[1][13]) == (36, 6, 84, 24),
          "bad class orientation or blockers")
    blob = MODEL.read_bytes()
    check(blob[:8] == b"RRHU169A" and len(blob) == 8 + 169**2 * 16, "bad model layout")
    words = list(struct.iter_unpack("<QQ", memoryview(blob)[8:]))
    matrix = []
    for i, row in enumerate(ways):
        check(sum(row) == combos[i] * 1225, f"bad disjoint total for {LABELS[i]}")
        cells = []
        for j, count in enumerate(row):
            win, tie = words[i * 169 + j]
            loss, reverse_tie = words[j * 169 + i]
            n = count * BOARDS
            check(win + loss + tie == n and tie == reverse_tie and count == ways[j][i],
                  f"bad counts for {LABELS[i]} vs {LABELS[j]}")
            cells.append((n, win, tie, loss))
        matrix.append(cells)
    wins, ties = (sum(values) for values in zip(*words))
    check(2 * wins + ties == DEALS, "bad overall deal count")
    return matrix, combos, dict(magic=blob[:8].decode(), sha256=hashlib.sha256(blob).hexdigest(),
                                concrete_hands=len(holes), ordered_pairs=DEALS // BOARDS,
                                class_pairs=len(words), boards_per_pair=BOARDS,
                                deals=DEALS, wins=wins, ties=ties, losses=wins)


def audit(q, data, matrix, combos):
    # Only the two mixed policies come from the server. Reconstruct each
    # terminal from whole-hand net payoffs (-forced, +opposing forced, +/-M).
    sb, bb, ante = q["sb"], q["bb"], q.get("ante", 0)
    stacks = q["stacks"] if "stacks" in q else [q["buy_in"]] * 2
    depth, small, big = min(stacks), sb + ante, bb + ante
    steps = q.get("iterations", 1500)
    check(data["method"] == "hu_jam_cfr_plus" and data["counts_version"] == "RRHU169A",
          "unexpected method or count version")
    check((data["stacks"], data["effective_stack"], data["iterations"]) == (stacks, depth, steps),
          "request/response mismatch")
    check((data["sb"], data["bb"], data["ante"]) == (sb, bb, ante), "stakes changed")
    if "hero" in q:
        check(data["class"] == label(q["hero"][:2], q["hero"][2:]), "wrong hero class")
    else:
        check("class" not in data, "unexpected hero")
    for side in ("shove", "call"):
        check([r["class"] for r in data[side]] == LABELS, f"bad {side} class order")
        for i, row in enumerate(data[side]):
            check(row["combos"] == combos[i] and 0 <= row["frequency"] <= 1, "invalid policy")
            if steps == 1:
                check(row["frequency"] == 0.5, "first strategy must be uniform")
    x = [r["frequency"] for r in data["shove"]]
    y = [r["frequency"] for r in data["call"]]
    errors = {}

    def near(metric, actual, expected, scale=1, context=""):
        if expected is None:
            check(actual is None, f"{metric} should be undefined at {context}")
            return
        check(type(actual) in (int, float) and math.isfinite(actual), f"invalid {metric}")
        error = abs(actual - expected)
        check(error <= 2e-11 * scale, f"{metric} {context}: {actual} != {expected}")
        errors[metric] = max(error, errors.get(metric, 0.0))

    nets = [[], []]
    best = [[], []]
    jams, called = [], []
    for i, row in enumerate(matrix):
        # Fix our class in the row and use the opposite policy in the column.
        # The signed payoff at showdown is zero on ties, since each matched M.
        mass = sum(cell[0] for cell in row)
        defend = math.fsum(n * p for (n, _, _, _), p in zip(row, y))
        face = math.fsum(n * p for (n, _, _, _), p in zip(row, x))
        jam_net = math.fsum(n * (1 - p) * big + (w - loss) * depth * p
                            for (n, w, _, loss), p in zip(row, y))
        call_net = math.fsum((w - loss) * depth * p for (_, w, _, loss), p in zip(row, x))
        for side, strategy, reach, ev in (
            ("shove", y, defend, jam_net / mass + small),
            ("call", x, face, call_net / face + big if face else None),
        ):
            share = math.fsum((w + t / 2) * p for (_, w, t, _), p in zip(row, strategy))
            result = data[side][i]
            near("opponent_frequency", result["opponent_frequency"], reach / mass, context=LABELS[i])
            near("showdown_equity", result["showdown_equity"], share / reach if reach else None,
                 context=LABELS[i])
            near(side + "_ev_chips", result["ev"], ev, depth, LABELS[i])

        # Best responses pick the better terminal expectation at each class.
        # BB receives SB's forced chips when the SB decision ends the hand.
        sb_fold, bb_fold = -small * mass, -big * face
        walk = small * (mass - face)
        nets[0].append(x[i] * jam_net + (1 - x[i]) * sb_fold)
        nets[1].append(walk + y[i] * call_net + (1 - y[i]) * bb_fold)
        best[0].append(max(jam_net, sb_fold))
        best[1].append(walk + max(call_net, bb_fold))
        jams.append(x[i] * mass)
        called.append(x[i] * defend)

    profile = [math.fsum(v) / DEALS / bb for v in nets]
    br = [math.fsum(v) / DEALS / bb for v in best]
    gains = [v - p for v, p in zip(br, profile)]
    gap = sum(gains)
    scale = max(1, depth / bb)
    check(abs(sum(profile)) < 2e-11 * scale and min(gains) >= -2e-11 * scale, "bad payoff arithmetic")
    check(len(data["ev_bb"]) == 2, "missing seat EV")
    for i in range(2):
        near("ev_bb", data["ev_bb"][i], profile[i], scale)
    near("nash_conv_bb", data["nash_conv_bb"], gap, scale)
    near("exploitability_bb", data["exploitability_bb"], gap / 2, scale)
    near("shove_frequency", data["shove_frequency"], math.fsum(jams) / DEALS)
    near("call_frequency", data["call_frequency"], math.fsum(called) / math.fsum(jams))
    return dict(query=q, iterations=steps, effective_stack=depth, checked_rows=338,
                profile_ev_bb=profile, best_response_bb=br, deviation_gains_bb=gains,
                nash_conv_bb=gap, exploitability_bb=gap / 2, max_abs_error=errors,
                shove_frequency=data["shove_frequency"], call_frequency=data["call_frequency"])


def request(port, query=None, expect=200):
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=8)
    try:
        body = json.dumps(query) if query is not None else None
        start = time.perf_counter_ns()
        conn.request("GET" if body is None else "POST",
                     "/api/health" if body is None else "/api/study/hu_jam",
                     body=body, headers={"Content-Type": "application/json"})
        response = conn.getresponse()
        raw = response.read()
        elapsed = (time.perf_counter_ns() - start) / 1e6
        check(response.status == expect, f"HTTP {response.status} expected {expect}: {raw[:200]!r}")
        return json.loads(raw), elapsed
    finally:
        conn.close()


def run(port):
    health, _ = request(port)
    check(health["status"] == "ok", "bad health response")
    matrix, combos, model = joint()
    same = dict(sb=2, bb=5, ante=1, stacks=[51, 64], hero="KdAs")
    cases = {
        "default": same,
        "uniform": dict(same, iterations=1),
        "refined": dict(same, iterations=10000),
        "short": dict(sb=1, bb=2, buy_in=3, iterations=1500, hero="AsAc"),
        "same_blinds": dict(sb=3, bb=3, ante=2, stacks=[12, 20], iterations=1500),
        "deep": dict(sb=7, bb=13, ante=2, stacks=[3250, 5901], iterations=10000, hero="7c2d"),
        "reverse_cover": dict(sb=2, bb=5, ante=1, stacks=[1082, 51], hero="KsAs", iterations=1500),
        "scale": dict(sb=4, bb=10, ante=2, buy_in=102, hero="AsKs", iterations=1500),
        "max_buy_in": dict(sb=5_000_000, bb=10_000_000, buy_in=1_000_000_000, iterations=1500),
    }
    reports, raw = {}, {}
    for name, query in cases.items():
        data, elapsed = request(port, query)
        reports[name] = audit(query, data, matrix, combos)
        reports[name]["first_request_ms"] = elapsed
        raw[name] = data
    gaps = [reports[name]["nash_conv_bb"] for name in ("uniform", "default", "refined")]
    check(gaps[0] > gaps[1] > gaps[2] >= 0, "unexpected convergence on fixed fixture")
    for side in ("shove", "call"):
        check(raw["default"][side] == raw["reverse_cover"][side], "unmatched stack changed decisions")
        for row, scaled in zip(raw["default"][side], raw["scale"][side]):
            check(row["frequency"] == scaled["frequency"] and row["ev"] * 2 == scaled["ev"],
                  "chip rescaling changed the strategy")

    base = dict(sb=1, bb=2, buy_in=20)
    bad = [dict(base, **patch) for patch in [
        dict(sb=0), dict(sb=3), dict(bb=0), dict(bb=-1), dict(ante=-1), dict(ante=18),
        dict(buy_in=None), dict(buy_in=1_000_000_001), dict(buy_in=2), dict(buy_in=3.5),
        dict(stacks=[18, 20]), dict(iterations=0), dict(iterations=10001), dict(iterations=True),
        dict(hero=None), dict(hero="AsAs"), dict(hero="Ks"), dict(hero="1s9d"), dict(hero="AsQx"),
        dict(players=3), dict(rake_bps=100), dict(seed=11), dict(board=["As", "Ks", "Qs"]),
    ]]
    bad.append(dict(sb=1, bb=2))
    bad += [dict(sb=1, bb=2, stacks=v) for v in [None, [50], [100, 50, 40], [2, 30], [30, 2]]]
    for query in bad:
        error, _ = request(port, query, 422)
        check(bool(error.get("error")), "missing rejection reason")

    timings = {}
    for case in ("default", "refined"):
        times = []
        for _ in range(5):
            repeat, elapsed = request(port, cases[case])
            check(repeat == raw[case], "identical inputs changed after warm-up")
            times.append(elapsed)
        timings[case] = dict(iterations=raw[case]["iterations"], runs_ms=times,
                             median_ms=statistics.median(times), min_ms=min(times), max_ms=max(times))
    return dict(version=health["version"], model=model, cases=reports, rejected=len(bad),
                warm_http=timings, passed=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path)
    args = parser.parse_args()
    binary = Path(os.environ["POKERLAB_BIN"]).resolve(strict=True)
    with tempfile.TemporaryDirectory() as folder, subprocess.Popen(
        [str(binary), "--bind", "127.0.0.1:0"], cwd=folder, stdout=subprocess.PIPE, text=True,
        env={k: v for k, v in os.environ.items() if not k.startswith("POKERLAB_")},
        creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
    ) as child:
        try:
            server = urlsplit(child.stdout.readline().split()[1])
            check(server.scheme == "http" and server.hostname == "127.0.0.1" and server.port,
                  "server did not bind to loopback")
            report = run(server.port)
        finally:
            child.terminate()
    report.update(binary_sha256=hashlib.sha256(binary.read_bytes()).hexdigest(),
                  system=platform.system(), architecture=platform.machine(), python=platform.python_version())
    if args.output:
        args.output.write_text(json.dumps(report, indent=2, allow_nan=False) + "\n", encoding="utf-8")
    print(report["version"], len(report["cases"]), "verified profiles,", report["rejected"], "rejections")
    for row in report["warm_http"].values():
        print(row["iterations"], "steps, warm loopback median (ms)", round(row["median_ms"], 3))


if __name__ == "__main__":
    main()
