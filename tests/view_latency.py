"""Time real checkpoint views and compare complete answers across processes.

Set POKERLAB_BIN to the release executable. The default case fits the normal
server. Use --high only on a 64-bit workstation with 48 GiB available RAM,
24+ GiB NVIDIA VRAM and, for --reference-binary, 12 GiB spare disk. The two
servers run sequentially. The reference receives the exact original checkpoint
and performs no training. Its upload time is not a retained-view measurement.
"""
import argparse
import hashlib
import http.client
import json
import math
from pathlib import Path
import tempfile
import time
import unittest

import workstation
from high_memory import check as check_high
from workstation import BOARD, config, line, run_server, wait
from pokerlab import ApiError


PAIR = ("5c", "Jd")
PATHS = ((), ("5c",), PAIR, ("5c", "Ks"), ("Jd", "5c"))


def small():
    # J♠ 8♥ 4♣ permutes every suit. The ordinary half-pot tree has four
    # decisions per betting round. Checking through to 5♣ skips thirteen
    # turn subtrees; J♦ then skips another thirty-five river subtrees.
    turn = 2 + 13 * (4 + 3 * 48 * 4)
    river = turn + 2 + 35 * 4
    return dict(board=BOARD, pot=11, stack=195, bets=[50], threads=2,
                oop=["AsKh", dict(combo="5c5d", weight=.5), "JdKc"],
                ip=["QhQc", dict(combo="AdKd", weight=.125), "9h8s"],
                iterations=6, backend="cpu", algorithm="dcfr", export_runout=[],
                locks=[dict(node=0, combo="AsKh", strategy=[.25, .75]),
                       dict(node=turn, combo="AsKh", strategy=[.875, .125]),
                       dict(node=river, combo="AsKh", strategy=[0., 1.])],
                collect_curve=True)


def ms(start, end):
    return round((end - start) * 1000, 3)


def digest(doc):
    # Include every field, preserving array order, float values and nulls.
    payload = json.dumps(doc, sort_keys=True, allow_nan=False, separators=(",", ":"))
    return hashlib.sha256(payload.encode()).hexdigest()


def read_http(client, job, cards):
    origin = client._origin
    conn = http.client.HTTPConnection(origin.hostname, origin.port, timeout=client.timeout)
    try:
        start = time.perf_counter()
        conn.request("POST", f"/api/jobs/{job}/view", json.dumps({"runout": cards}),
                     {"Content-Type": "application/json"})
        response = conn.getresponse()
        headers = time.perf_counter()
        data = response.read()
        received = time.perf_counter()
        if response.status != 200:
            raise RuntimeError(f"View {cards} failed, HTTP {response.status}, {data[:200]!r}")
        doc = json.loads(data)
        end = time.perf_counter()
        return doc, dict(headers_ms=ms(start, headers), body_ms=ms(headers, received),
                         http_ms=ms(start, received), json_ms=ms(received, end),
                         total_ms=ms(start, end), bytes=len(data))
    finally:
        conn.close()


def verify_view(case, request, original, cards, doc, prior):
    expected = dict(request, root_only=False, export_runout=list(cards))
    case.assertEqual(doc["request"], expected)
    result = doc["result"]
    case.assertEqual(result["export_runout"], list(cards))
    case.assertEqual(result["backend"], "cpu")
    case.assertIsNone(result["gpu"])
    for k in ("iterations", "stop_reason", "algorithm", "lock_count", "threads",
              "oop_ev", "ip_ev", "gap", "mean_gap_pct", "curve", "node_count",
              "strategy_cells", "accumulator_bytes", "pairs"):
        case.assertEqual(result[k], original[k], k)
    nodes = result["nodes"]
    count = (10, 46, 154) if request.get("large_tree") else (4, 16, 52)
    case.assertEqual(len(nodes), count[len(cards)])
    case.assertEqual(result["exported_nodes"], len(nodes))
    boards = {tuple(BOARD) + cards[:i] for i in range(len(cards) + 1)}
    case.assertEqual({tuple(n["board"]) for n in nodes}, boards)
    locks = {(x["node"], x["combo"]): x["strategy"] for x in request.get("locks", [])}
    seen_locks = set()
    children = []
    rows = actions = nulls = 0
    last = -1
    for i, n in enumerate(nodes):
        sid = n["source_id"]
        case.assertEqual(n["id"], i)
        case.assertTrue(last < sid < result["node_count"])
        last = sid
        board = n["board"]
        # Dense ids and deal links change with the visible runout. The
        # betting decision and every row of its policy must remain identical.
        if sid in prior:
            before = prior[sid]
            for field in ("board", "pot", "actor", "combos"):
                case.assertTrue(before[field] == n[field], f"Changed {field} at source {sid}")
            case.assertEqual([(a["label"], a["to"]) for a in before["actions"]],
                             [(a["label"], a["to"]) for a in n["actions"]])
        for a in n["actions"]:
            if a["child"] is not None:
                child = a["child"]
                case.assertTrue(i < child < len(nodes))
                case.assertEqual(nodes[child]["board"], board)
                case.assertNotEqual(nodes[child]["actor"], n["actor"])
                children.append(child)
            if a["runouts"]:
                case.assertEqual(len(a["runouts"]), 1)
                edge = a["runouts"][0]
                child = edge["child"]
                case.assertTrue(i < child < len(nodes))
                case.assertEqual(nodes[child]["board"], board + [edge["card"]])
                case.assertEqual(nodes[child]["actor"], "oop")
                children.append(child)
        expected_hands = [x if isinstance(x, str) else x["combo"] for x in request[n["actor"]]]
        expected_hands = [h for h in expected_hands if h[:2] not in board and h[2:] not in board]
        case.assertEqual([c["combo"] for c in n["combos"]], expected_hands)
        total = 0.
        k = len(n["actions"])
        for c in n["combos"]:
            lock = (sid, c["combo"])
            case.assertEqual(c["locked"], lock in locks)
            if c["locked"]:
                case.assertEqual(c["strategy"], locks[lock])
                seen_locks.add(lock)
            rows += 1
            total += c["reach"]
            case.assertTrue(0 <= c["reach"] <= 1)
            case.assertEqual(len(c["strategy"]), k)
            case.assertEqual(len(c["action_ev"]), k)
            case.assertTrue(all(0 <= p <= 1 for p in c["strategy"]))
            case.assertAlmostEqual(sum(c["strategy"]), 1., places=9)
            if c["reach"] == 0:
                nulls += 1
                case.assertIsNone(c["ev"])
                case.assertEqual(c["action_ev"], [None] * k)
            else:
                actions += k
                case.assertTrue(all(math.isfinite(v) for v in c["action_ev"]))
                ev = sum(p * v for p, v in zip(c["strategy"], c["action_ev"], strict=True))
                case.assertAlmostEqual(c["ev"], ev, delta=1e-7)
        if total:
            case.assertAlmostEqual(total, 1., places=9)
    case.assertEqual(sorted(children), list(range(1, len(nodes))))
    if locks:
        depth = 2 if cards == PAIR else int(cards[:1] == ("5c",))
        case.assertEqual(seen_locks, set(list(locks)[:depth + 1]))
    case.assertEqual(len(prior.keys() & {n["source_id"] for n in nodes}), len(prior))
    return dict(nodes=len(nodes), rows=rows, action_values=actions,
                zero_reach_rows=nulls, locks=len(seen_locks))


def measure(case, client, high, archive, report):
    request = small()
    if high:
        request = config(client, 6, "cuda", 100)
        request.update(street_menus=config(client, 9, "auto", 100, mixed=True)["street_menus"],
                       collect_curve=True)
    plan = client.estimate(request)
    case.assertTrue(plan["fits"] and plan["complete"])
    job = client.submit(dict(request, save_checkpoint=True))
    state = wait(case, client, job, timeout=950 if high else 45)
    result = state["result"]
    case.assertTrue(state["checkpoint_ready"])
    case.assertIsNone(state["opened_at"])
    case.assertIs(state["indexed_view"], True)
    case.assertGreater(state["view_index_bytes"], 0)
    report.update(indexed_view=state["indexed_view"], view_index_bytes=state["view_index_bytes"])
    case.assertEqual(state["checkpoint_iteration"], request["iterations"])
    case.assertEqual(result["backend"], request["backend"])
    case.assertAlmostEqual(result["oop_ev"] + result["ip_ev"], request["pot"], places=7)
    if high:
        check_high(case, result, 100)
        case.assertGreater(state["checkpoint_bytes"], 2**32)
    report.update(version=state["version"], plan=plan, preflop=line(6) if high else None,
                  request=request if not high else {k: v for k, v in request.items() if k not in ("oop", "ip")},
                  range_sizes=[len(request[p]) for p in ("oop", "ip")],
                  solve_and_save_ms=state["elapsed_ms"], checkpoint_bytes=state["checkpoint_bytes"],
                  gpu=result["gpu"], mean_gap_pct=result["mean_gap_pct"], views=[])
    flop = {n["source_id"]: n for n in result["nodes"]}
    turn = {}
    saved = {}
    for cards in PATHS:
        doc, metrics = read_http(client, job, cards)
        prior = turn if len(cards) == 2 and cards[0] == "5c" else flop
        metrics.update(verify_view(case, request, result, cards, doc, prior))
        if cards == ("5c",):
            turn = {n["source_id"]: n for n in doc["result"]["nodes"]}
        if cards == PAIR or not high:
            saved[cards] = doc
        metrics.update(runout=list(cards), sha256=digest(doc))
        report["views"].append(metrics)
        print("HTTP", cards, metrics["http_ms"], "ms,", metrics["nodes"], "nodes", flush=True)
    with case.assertRaises(ApiError) as bad:
        client.view_job(job, [BOARD[0]])
    case.assertEqual(bad.exception.status, 422)
    start = time.perf_counter()
    repeat = client.view_job(job, PAIR)
    elapsed = ms(start, time.perf_counter())
    case.assertTrue(repeat == saved[PAIR], "SDK repeat disagrees with original HTTP view")
    case.assertEqual(digest(repeat), digest(saved[PAIR]))
    case.assertTrue(state == client.poll(job), "A view mutated the completed job")
    report.update(repeat_sdk_ms=elapsed, repeated_runout=list(PAIR),
                  blocked_card_status=bad.exception.status, original_unchanged=True)
    if archive:
        start = time.perf_counter()
        with archive.open("xb") as dest:
            n = client.checkpoint_to(job, dest)
        report["download_ms"] = ms(start, time.perf_counter())
        case.assertEqual(n, state["checkpoint_bytes"])
        case.assertEqual(n, archive.stat().st_size)
        print("Saved", n, "bytes", flush=True)
    return saved


def verify(args):
    case = unittest.TestCase()
    report = dict(binary=hashlib.sha256(workstation.BINARY.read_bytes()).hexdigest(), high=args.high)
    ref = args.reference_binary or (None if args.high else workstation.BINARY)
    with tempfile.TemporaryDirectory(dir=args.output.parent) as d:
        archive = Path(d) / "original.rrcp" if ref else None
        try:
            client = run_server(case, large=False, high=args.high)
            saved = measure(case, client, args.high, archive, report)
        finally:
            case.doCleanups()
        if ref:
            # The previous process and its retained archive are gone before
            # the independent reference allocates its full tree.
            previous = workstation.BINARY
            try:
                workstation.BINARY = ref.resolve()
                client = run_server(case, large=False, high=args.high)
                reference = dict(binary=hashlib.sha256(ref.read_bytes()).hexdigest(),
                                 version=client._request("GET", "health")["version"], views=[])
                with archive.open("rb") as src:
                    for cards, original in saved.items():
                        src.seek(0)
                        start = time.perf_counter()
                        check = client.view_checkpoint(src, cards)
                        elapsed = ms(start, time.perf_counter())
                        case.assertTrue(original == check, f"Portable view mismatch at {cards}")
                        case.assertEqual(digest(original), digest(check))
                        reference["views"].append(dict(runout=list(cards), upload_and_view_ms=elapsed,
                                                       sha256=digest(check)))
                        print("Portable", cards, elapsed, "ms, exact match", flush=True)
                report["reference"] = reference
            finally:
                workstation.BINARY = previous
                case.doCleanups()
    with args.output.open("x", encoding="utf-8") as f:
        json.dump(report, f, indent=2, allow_nan=False)
        f.write("\n")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", required=True, type=Path, help="New JSON report")
    parser.add_argument("--high", action="store_true", help="595M-cell, 100-iteration CUDA case")
    parser.add_argument("--reference-binary", type=Path,
                        help="Verify using this release's portable reader. Defaults to current binary for small only.")
    args = parser.parse_args()
    if args.output.exists() or not args.output.parent.is_dir():
        parser.error("Choose a new output file in an existing directory")
    if args.reference_binary and not args.reference_binary.is_file():
        parser.error("Reference executable does not exist")
    verify(args)
