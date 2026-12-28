"""Rebuild the included nine-seat exercise from the book and solve on CPU.

Run explicitly on a 64-bit workstation. The bundled answer, its displayed
positions and the GPU used to create it are not inputs to the CPU solve.
"""
import argparse
import hashlib
import json
from pathlib import Path
import unittest

from high_memory import compare
from workstation import BINARY, config, line, run_server, wait


def verify(case, output):
    client = run_server(case)
    request = config(client, 9, "cpu", 200, mixed=True)
    request.update(allow_all_in=False, max_raises=0, raises=[], locks=[], collect_curve=True)
    case.assertEqual((request["pot"], request["stack"]), (29, 187))
    case.assertEqual([len(request[k]) for k in ("oop", "ip")], [99, 149])
    case.assertTrue(client.estimate(request)["fits"])
    completed = wait(case, client, client.submit(request))
    result = completed["result"]
    case.assertEqual(result["backend"], "cpu")
    case.assertEqual(result["node_count"], 255790)
    case.assertEqual(len(result["nodes"]), 10)
    case.assertAlmostEqual(result["oop_ev"] + result["ip_ev"], 29, places=7)
    bundle = Path(__file__).resolve().parents[1] / "apps" / "web" / "hj-btn.json"
    stored = json.loads(bundle.read_bytes())
    case.assertEqual(stored["format"], "pokerlab-snapshot-v1")
    case.assertEqual(dict(stored["request"], backend="cpu"), request)
    diff = compare(case, result, stored["result"])
    node = result["nodes"][0]
    row = next(r for r in node["combos"] if r["combo"] == "AsKs")
    case.assertTrue(row["reach"] > 1e-8)
    case.assertEqual([a["to"] for a in node["actions"]], [0, 10, 22])
    report = dict(binary=hashlib.sha256(BINARY.read_bytes()).hexdigest(),
                  sample=hashlib.sha256(bundle.read_bytes()).hexdigest(), preflop=line(9, True),
                  iterations=result["iterations"], backend=result["backend"],
                  comparison=diff, elapsed_ms=completed["elapsed_ms"],
                  mean_gap_pct=result["mean_gap_pct"], combo=row["combo"],
                  actions=[a["label"] for a in node["actions"]],
                  strategy=row["strategy"], ev=row["action_ev"])
    print(json.dumps(report, indent=2))
    if output:
        with output.open("x", encoding="utf-8") as stream:
            json.dump(report, stream, indent=2)
            stream.write("\n")
    for delta in [*diff["globals"].values(), *diff["max_delta"].values()]:
        case.assertLessEqual(delta, 1e-6)
    case.assertFalse(diff["best_action_changes"])


if __name__ == "__main__":
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("output", nargs="?", type=Path)
    args = cli.parse_args()
    check = unittest.TestCase()
    try:
        verify(check, args.output)
    finally:
        check.doCleanups()
