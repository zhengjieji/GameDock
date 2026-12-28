"""Exercise the largest built-in training line and its later streets.
Run explicitly on a 64-bit host with 24 GiB free, never as a smoke test.
"""
import argparse
import hashlib
import json
from pathlib import Path
import time
import unittest

from workstation import BINARY, BOARD, config, line, run_server, wait


def verify(case, output):
    client = run_server(case)
    request = config(client, 6, "auto", 100)
    request.update(save_checkpoint=True, collect_curve=True, target_gap=request["pot"] * .002)
    job = client.submit(request)
    state = wait(case, client, job)
    result = state["result"]
    case.assertGreater(state["checkpoint_bytes"], 2 << 30)
    case.assertEqual(len(result["nodes"]), 4)
    case.assertEqual(len(result["nodes"][0]["combos"]), 1151)
    case.assertLessEqual(result["mean_gap_pct"], .5)
    cards = ["5c", "Jd"]
    start = time.monotonic()
    view = client.view_job(job, cards)["result"]
    elapsed = round((time.monotonic() - start) * 1000)
    for k in ("oop_ev", "ip_ev", "gap", "curve", "node_count", "iterations"):
        case.assertEqual(view[k], result[k])
    case.assertEqual(len(view["nodes"]), 52)
    by_source = {n["source_id"]: n for n in view["nodes"]}
    case.assertEqual(len(by_source), 52)
    for before in result["nodes"]:
        after = by_source[before["source_id"]]
        case.assertEqual(before["board"], after["board"])
        case.assertEqual(before["actor"], after["actor"])
        case.assertEqual(before["combos"], after["combos"])
    case.assertEqual({tuple(n["board"]) for n in view["nodes"]},
                     {tuple(BOARD + cards[:i]) for i in range(3)})
    report = dict(binary=hashlib.sha256(BINARY.read_bytes()).hexdigest(),
                  preflop=line(6), ranges=[len(request[k]) for k in ("oop", "ip")],
                  checkpoint_bytes=state["checkpoint_bytes"], compute_save_ms=state["elapsed_ms"],
                  view_ms=elapsed, runout=cards, view_nodes=len(view["nodes"]),
                  **{k: result[k] for k in ("backend", "iterations", "mean_gap_pct", "oop_ev",
                                            "ip_ev", "node_count", "curve")})
    print(json.dumps({k: v for k, v in report.items() if k not in ("curve", "preflop")}))
    with output.open("x", encoding="utf8") as f:
        json.dump(report, f, indent=2)
        f.write("\n")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    test = unittest.TestCase()
    try:
        verify(test, args.output)
    finally:
        test.doCleanups()
