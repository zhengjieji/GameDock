"""Measure a single upload followed by exact, retained checkpoint views.

Without --archive, generate a small CPU example and exercise damaged imports.
For the 6-max high-memory test supply the .rrcp and JSON from high_memory.py,
and optionally a views-high report made independently with view_latency.py.
"""
import argparse
import hashlib
import json
from pathlib import Path
import tempfile
import time
import unittest
import zlib

from view_latency import ApiError, PATHS, digest, ms, read_http, small, verify_view
from workstation import BINARY, run_server, wait


def damaged(case, client, data):
    # Preserve the valid metadata and checksum, but break the final node
    # or append unexpected bytes. The worker must never publish the archive.
    for body in (data[:-5], data[:-4] + b"extra"):
        broken = body + zlib.crc32(body).to_bytes(4, "little")
        with case.assertRaises(ApiError) as bad:
            client.checkpoint_info(broken)
        case.assertEqual(bad.exception.status, 422)
        job = client.open_checkpoint(broken)["id"]
        state = client.wait(job, timeout=15, interval=.03)
        case.assertEqual(state["status"], "error")
        case.assertTrue(state["error"])
        case.assertFalse(state["checkpoint_ready"])
        case.assertFalse(state["indexed_view"])
        case.assertIsNone(state.get("result"))
        for call in (client.checkpoint, client.view_job, lambda j: client.resume_job(j, 8)):
            with case.assertRaises(ApiError) as bad:
                call(job)
            case.assertEqual(bad.exception.status, 409)
    with case.assertRaises(ApiError) as bad:
        client.open_checkpoint(data[:-1] + bytes([data[-1] ^ 1]))
    case.assertEqual(bad.exception.status, 422)


def measure(case, options, tmp):
    large = bool(options.archive)
    if large:
        path = options.archive
        doc = json.loads(options.snapshot.read_bytes())
        request, original = doc["request"], doc["result"]
    else:
        path = tmp / "small.rrcp"
        source = run_server(case, large=False)
        request = small()
        job = source.submit(dict(request, save_checkpoint=True))
        original = wait(case, source, job)["result"]
        with path.open("xb") as f:
            source.checkpoint_to(job, f)
        case.doCleanups()
    hasher = hashlib.sha256()
    with path.open("rb") as f:
        while block := f.read(1 << 20):
            hasher.update(block)
    sha = hasher.hexdigest()
    client = run_server(case, large=False, high=large)
    if not large:
        damaged(case, client, path.read_bytes())
    with path.open("rb") as f:
        start = time.perf_counter()
        accepted = client.open_checkpoint(f)
        uploaded = time.perf_counter()
    job = accepted["id"]
    state = wait(case, client, job, timeout=950 if large else 30)
    end = time.perf_counter()
    case.assertEqual(state["opened_at"], original["iterations"])
    case.assertEqual(state["checkpoint_bytes"], path.stat().st_size)
    case.assertTrue(state["checkpoint_ready"] and state["indexed_view"])
    expected = dict(original, backend="cpu", gpu=None)
    case.assertTrue(state["result"] == expected, "Root report differs from saved snapshot")
    case.assertEqual(accepted["request"], dict(request, root_only=False))
    report = dict(binary=hashlib.sha256(BINARY.read_bytes()).hexdigest(),
                  version=state["version"], high=large, archive_sha256=sha,
                  checkpoint_bytes=path.stat().st_size, iterations=state["opened_at"],
                  indexed_view=state["indexed_view"], view_index_bytes=state["view_index_bytes"],
                  upload_and_header_ms=ms(start, uploaded), open_job_ms=state["elapsed_ms"],
                  upload_to_snapshot_ms=ms(start, end), snapshot_match=True, views=[])
    print("Snapshot matches", report, flush=True)
    independent = {}
    if options.comparison:
        comparison = json.loads(options.comparison.read_bytes())
        independent = {tuple(v["runout"]): v["sha256"] for v in comparison["views"]}
        case.assertEqual(set(independent), set(PATHS))
        report["compared_to"] = comparison["binary"]
    flop = {n["source_id"]: n for n in original["nodes"]}
    turn = {}
    for cards in PATHS:
        view, metrics = read_http(client, job, cards)
        prior = turn if len(cards) == 2 and cards[0] == "5c" else flop
        metrics.update(verify_view(case, request, original, cards, view, prior))
        if cards == ("5c",):
            turn = {n["source_id"]: n for n in view["result"]["nodes"]}
        metrics.update(runout=list(cards), sha256=digest(view))
        if independent:
            case.assertEqual(metrics["sha256"], independent[cards])
        print(cards, metrics["http_ms"], "ms", flush=True)
        report["views"].append(metrics)
    case.assertTrue(state == client.poll(job))
    return report


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--archive", type=Path)
    parser.add_argument("--snapshot", type=Path)
    parser.add_argument("--comparison", type=Path)
    args = parser.parse_args()
    if bool(args.archive) != bool(args.snapshot):
        parser.error("--archive and --snapshot must be used together")
    if args.output.exists() or not args.output.parent.is_dir():
        parser.error("Choose a new output file in an existing directory")
    check = unittest.TestCase()
    with tempfile.TemporaryDirectory() as directory:
        try:
            result = measure(check, args, Path(directory))
        finally:
            check.doCleanups()
    with args.output.open("x", encoding="utf-8") as f:
        json.dump(result, f, indent=2, allow_nan=False)
        f.write("\n")
