"""Exact whole-range comparison on fresh loopback-only servers. Requires 64-bit.
The --full cases need a dedicated workstation with at least 24 GiB free RAM."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
import time
import unittest
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "sdk"))
from pokerlab import Client

BINARY = Path(os.environ.get("POKERLAB_BIN", "target/release/pokerlab" +
                            (".exe" if os.name == "nt" else ""))).resolve()
BOARD = ["Js", "8h", "4c"]


def line(players=6, mixed=False):
    actions = [0, 0, 0, 5, 0, 1] if players == 6 else [0, 0, 0, 0, 5, 0, 1, 0, 0]
    if mixed:
        actions = [0, 0, 0, 0, 5, 0, 13, 0, 0, 1]
    history = [{"action": "fold" if n == 0 else "call"} if n < 2 else
               {"action": "raise_to", "to": n} for n in actions]
    return dict(players=players, sb=1, bb=2, buy_in=200, board=BOARD, history=history)


def run_server(case, large=True, *, high=False):
    env = {k: v for k, v in os.environ.items() if not k.startswith("POKERLAB_")}
    server = subprocess.Popen([str(BINARY), "--bind", "127.0.0.1:0"] +
                              (["--high-memory" if high else "--workstation"] if large or high else []),
                              stdout=subprocess.PIPE, env=env, text=True)

    def stop():
        server.terminate()
        server.wait(10)
        server.stdout.close()

    case.addCleanup(stop)
    origin = server.stdout.readline().split()[1]
    case.assertTrue(origin.startswith("http://127.0.0.1:"))
    client = Client(origin, timeout=420 if high else 120, workstation=large, high_memory=high)
    health = client._request("GET", "health")
    case.assertEqual(health.get("workstation", False), large or high)
    case.assertEqual(health.get("high_memory", False), high)
    return client


def config(client, players, backend, iterations, mixed=False):
    reach = client.book_ranges(line(players, mixed))
    request = {k: reach[k] for k in ("board", "pot", "stack", "min_bet", "oop", "ip")}
    request.update(bets=[50], iterations=iterations, algorithm="dcfr", threads=8,
                   export_runout=[], backend=backend, large_tree=True)
    if mixed:
        request.update(street_menus=[dict(street="flop", bets=[33,75], raises=[70],
                                          max_raises=1, allow_all_in=False)])
    return request


def wait(case, client, job, *, timeout=345):
    start = time.monotonic()
    progress = -1
    while time.monotonic() - start < timeout:
        info = client.poll(job, summary=True)
        if info["status"] in ("done", "error", "cancelled"):
            case.assertEqual(info["status"], "done", info.get("error"))
            return client.poll(job)
        if time.monotonic() - start > 10 and info["current"] != progress and info["current"] % 10 == 0:
            progress = info["current"]
            print(f"iteration {progress}/{info['total']}", flush=True)
        time.sleep(.15)
    case.fail("Exceeded job lifetime")


def benchmark(case, args):
    server = run_server(case)
    report = dict(binary=hashlib.sha256(BINARY.read_bytes()).hexdigest(), cases={})
    cases = [(9, True)] if args.mixed else [(9, False)]
    if args.full:
        cases.append((6, False))
    for players, mixed in cases:
        root = None
        for backend in (["cpu", "cuda"] if args.cuda else ["cpu"]):
            request = config(server, players, backend, args.iterations, mixed)
            lengths = [len(request[k]) for k in ("oop", "ip")]
            case.assertEqual(lengths, [99, 149] if mixed else [1151, 1176] if players == 6 else [209, 168])
            key = f"{players}max-{backend}"
            print(key, lengths, request["pot"], request["stack"], flush=True)
            job = wait(case, server, server.submit(request))
            r = job["result"]
            case.assertEqual(r["backend"], backend)
            case.assertEqual(r["iterations"], args.iterations)
            case.assertEqual(len(r["nodes"][0]["combos"]), lengths[0])
            case.assertAlmostEqual(r["oop_ev"]+r["ip_ev"], request["pot"], places=7)
            case.assertGreater(r["accumulator_bytes"], 96_000_000)
            case.assertGreaterEqual(r["node_count"], 250000 if mixed else 80000)
            fields = ("node_count", "strategy_cells", "accumulator_bytes", "pairs", "oop_ev",
                      "ip_ev", "iterations", "mean_gap_pct", "gpu")
            entry = {k: r[k] for k in fields}
            entry.update(time_ms=job["elapsed_ms"], preflop=line(players, mixed), board=BOARD, ranges=lengths,
                         street_menus=request.get("street_menus", []), bets=request["bets"],
                         pot=request["pot"], stack=request["stack"], exported_nodes=len(r["nodes"]))
            entry["root_actions"] = [a["label"] for a in r["nodes"][0]["actions"]]
            if mixed:
                case.assertEqual(entry["root_actions"], ["Check", "Bet 10", "Bet 22"])
            combos = r["nodes"][0]["combos"]
            if backend == "cpu":
                root = combos
            else:
                case.assertEqual([x["combo"] for x in root], [x["combo"] for x in combos])
                for field in ("strategy", "action_ev"):
                    errors = [abs(a-b) for x, y in zip(root, combos, strict=True)
                              for a, b in zip(x[field], y[field], strict=True)]
                    entry["max_root_"+field+"_delta"] = max(errors)
                    entry["rms_root_"+field+"_delta"] = (sum(e*e for e in errors)/len(errors))**.5
                flips = [x for x, y in zip(root, combos, strict=True)
                         if x["action_ev"].index(max(x["action_ev"])) != y["action_ev"].index(max(y["action_ev"]))]
                entry["best_ev_action_changes"] = [x["combo"] for x in flips]
                print({k: v for k, v in entry.items() if k.endswith(("_delta", "_changes"))})
            report["cases"][key] = entry
            print(entry["time_ms"], entry["oop_ev"], entry["mean_gap_pct"], flush=True)
            if backend == "cuda":
                ref = report["cases"][f"{players}max-cpu"]
                print("Global deltas", {k: abs(entry[k]-ref[k]) for k in ("oop_ev", "ip_ev", "mean_gap_pct")}, flush=True)
                for k in ("oop_ev", "ip_ev", "mean_gap_pct"):
                    case.assertAlmostEqual(entry[k], ref[k], delta=args.tolerance)
                for field in ("strategy", "action_ev"):
                    case.assertLessEqual(entry["max_root_"+field+"_delta"], args.tolerance)
    with args.output.open("x", encoding="utf8") as f:
        json.dump(report, f, indent=2)
        f.write("\n")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("output", type=Path)
    parser.add_argument("--iterations", type=int, default=4)
    parser.add_argument("--cuda", action="store_true")
    parser.add_argument("--full", action="store_true")
    parser.add_argument("--mixed", action="store_true", help="9max HJ vs BTN three-bet pot with multiple flop sizes and raises")
    parser.add_argument("--tolerance", type=float, default=1e-6)
    opts = parser.parse_args()
    check = unittest.TestCase()
    try:
        benchmark(check, opts)
    finally:
        check.doCleanups()
