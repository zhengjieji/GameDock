"""Exercise backend changes through the public HTTP API on a locked flop.

  python -B tests/checkpoint_backend.py --binary ./pokerlab --cuda --write-cuda-checkpoint gpu.rrcp
  python -B tests/checkpoint_backend.py --binary ./pokerlab-musl --cpu-only --cuda-checkpoint gpu.rrcp

Both runs accept --output REPORT.json. The first requires actual CUDA work,
the second requires a server on which CUDA cannot run. No SDK dependencies.
"""
import argparse
from hashlib import sha256
import json
import math
import os
from pathlib import Path
import time
import urllib.error
import urllib.request

import replay_solver as replay


START, TOTAL = 37, 52


def digest(data):
    return sha256(data).hexdigest()


def compare(test, candidate, reference):
    """All exported policies, action EVs, tree structure, locks and curve."""
    maximum = 0.

    def walk(a, b, path):
        nonlocal maximum
        if isinstance(b, dict):
            test.assertEqual(a.keys(), b.keys(), path)
            for k in a:
                walk(a[k], b[k], path + "/" + k)
        elif isinstance(b, list):
            for i, (x, y) in enumerate(zip(a, b, strict=True)):
                walk(x, y, f"{path}/{i}")
        elif type(b) is float:
            test.assertTrue(math.isfinite(a) and abs(a-b) <= 1e-8, f"{path}: {a} vs {b}")
            maximum = max(maximum, abs(a-b))
        else:
            test.assertEqual(a, b, path)

    walk(replay.policy(candidate), replay.policy(reference), "")
    return maximum


def configuration(test):
    # Lock by the original solver node IDs, not the short exported line IDs.
    pilot = test.local.wait(test.local.submit(dict(replay.game(), iterations=1)))["result"]
    h = replay.HISTORY
    return dict(replay.game(), iterations=START, locks=[
        replay.lock(pilot, h, "KsKh", [0.25, 0.50, 0.25]),
        replay.lock(pilot, h + [37], "AhAc", [0, 1]),
        replay.lock(pilot, h + [63], "AhAc", [0, 1]),
    ])


def inspect(test, job, cfg, actual, offset):
    result = test.inspect_job(job, dict(cfg, backend=actual), offset)
    state = test.api("/" + job)
    n = cfg["iterations"]
    test.assertEqual(state["checkpoint_iteration"], n)
    test.assertEqual(state["current"], n)
    test.assertEqual([p["iterations"] for p in result["curve"]], [25, 37] if n == START else [25, 50, 52])
    test.assertEqual(result["curve"][-1]["gap"], result["gap"])
    if actual == "cuda":
        test.assertTrue(result["gpu"]["device"])
        test.assertEqual(result["gpu"]["precision"], "f64")
        test.assertEqual(result["gpu"]["iterations"], n-offset)
    else:
        test.assertIsNone(result["gpu"])
    data = test.api("/" + job + "/checkpoint")
    test.assertEqual(data[:4], b"RRCP")
    test.assertEqual(len(data), state["checkpoint_bytes"])
    test.assertEqual(test.api("/checkpoint-info", data),
                     dict(request=cfg, iterations=n, goal_met=False))
    return result, data


def reject_mutations(test, job, data):
    # Unknown fields and invalid selectors must not alter the original tree.
    for extra in ("pot=10", "locks=", "backend=", "backend=CUDA", "backend=null",
                  "backend=cpu&backend=cuda", "backend=cpu&iterations=53", "backend=cpu&bets=10"):
        test.api(f"/resume?iterations={TOTAL}&{extra}", data, 409)
    test.api(f"/resume?iterations={START}&backend=cpu", data, 409)
    test.api("/" + job + "/resume", dict(iterations=START, backend="cpu"), 409)
    # The service's typed JSON extractor rejects invalid objects as text.
    url = test.local.url + "/" + job + "/resume"
    wrong = [dict(backend=x) for x in (None, "", "CPU", "gpu", True, {"cuda": None})]
    wrong.extend([dict(backend="auto", pot=99), dict(backend="cpu", locks=[]), dict(exact_actions=[])])
    for fields in wrong:
        request = urllib.request.Request(url, data=json.dumps(dict(iterations=TOTAL, **fields)).encode(),
                                         headers={"Content-Type": "application/json"})
        with test.assertRaises(urllib.error.HTTPError) as caught:
            test.local.transport.open(request, timeout=10)
        with caught.exception as error:
            test.assertEqual(error.status, 422)
    test.assertEqual(test.api("/" + job + "/checkpoint"), data)


def unavailable(test, job):
    deadline = time.monotonic()+30
    while True:
        state = test.api("/" + job)
        if state["status"] in ("done", "cancelled", "error"):
            test.assertEqual(state["status"], "error")
            test.assertIn("cuda", state["error"].lower())
            test.assertNotIn("result", state)
            return state["error"]
        test.assertLess(time.monotonic(), deadline)
        time.sleep(0.02)


def exercise(args):
    test = replay.ReplaySolver()
    test.setUp()
    docs, references, cases = {}, {}, []
    with test.local.server():
        common = configuration(test)
        # An omitted backend in old CPU checkpoints must stay omitted.
        del common["backend"]
        for backend in (["cpu", "cuda"] if args.cuda else ["cpu"]):
            cfg = dict(common, **({"backend": "cuda"} if backend == "cuda" else {}))
            job = test.local.submit(dict(cfg, save_checkpoint=True))
            result, data = inspect(test, job, cfg, backend, 0)
            docs[backend] = dict(cfg=cfg, data=data, curve=result["curve"])
            if backend == "cpu":
                reject_mutations(test, job, data)
            full = dict(cfg, iterations=TOTAL)
            ref_id = test.local.submit(dict(full, save_checkpoint=True))
            references[backend], _ = inspect(test, ref_id, full, backend, 0)

    # The old job registry is gone. Importing an uploaded CUDA archive must
    # work even on a machine that cannot initialize a CUDA trainer.
    with test.local.server():
        if args.cuda_checkpoint:
            data = args.cuda_checkpoint.read_bytes()
            cfg = dict(common, backend="cuda")
            test.assertEqual(test.api("/checkpoint-info", data)["request"], cfg)
            view = test.api("/checkpoint-view?runout=Td,7h", data)["result"]
            test.check_policy(view, replay.LINE)
            test.assertEqual(view["backend"], "cpu")
            docs["cuda"] = dict(cfg=cfg, data=data, curve=view["curve"])
        for source, doc in docs.items():
            data, cfg = doc["data"], doc["cfg"]
            opened = test.api("/checkpoint-open", data, 202)
            old = opened["id"]
            test.assertEqual(opened["opened_at"], START)
            test.assertEqual(opened["request"], cfg)
            start_view = test.local.wait(old)["result"]
            test.assertEqual(start_view["curve"], doc["curve"])
            test.check_policy(start_view, replay.LINE)
            test.assertEqual(test.api("/" + old + "/checkpoint"), data)

            def resume(route, backend):
                patch = {"backend": backend} if backend is not None else {}
                expected = dict(cfg, iterations=TOTAL, **patch)
                if route == "upload":
                    suffix = "" if backend is None else "&backend=" + backend
                    response = test.api(f"/resume?iterations={TOTAL}{suffix}", data, 202)
                else:
                    response = test.api("/" + old + "/resume", dict(iterations=TOTAL, **patch), 202)
                job = response["id"]
                test.assertNotEqual(job, old)
                test.assertEqual(response["resumed_from"], START)
                test.assertEqual(response["request"], expected)
                requested = expected.get("backend", "cpu")
                actual = ("cuda" if args.cuda else "cpu") if requested == "auto" else requested
                case = dict(source=source, route=route, override=backend, request=expected,
                            resumed_from=START, input_sha256=digest(data))
                if actual == "cuda" and not args.cuda:
                    case["expected_error"] = unavailable(test, job)
                else:
                    result, saved = inspect(test, job, expected, actual, START)
                    # The scheduled 25-step sample survives. The old terminal-
                    # only sample at 37 must not become a spurious curve point.
                    test.assertEqual(result["curve"][0], doc["curve"][0])
                    error = compare(test, result, references[actual])
                    case.update(actual=actual, max_abs_delta=error, output_sha256=digest(saved),
                                node_count=result["node_count"], exported_nodes=len(result["nodes"]),
                                curve=result["curve"], gpu=result["gpu"], oop_ev=result["oop_ev"],
                                ip_ev=result["ip_ev"], lock_count=result["lock_count"])
                cases.append(case)
                print(source, route, backend or "inherit", "=>",
                      case.get("expected_error", actual), case.get("max_abs_delta", ""), flush=True)

            for route in ("upload", "retained"):
                resume(route, "cpu" if source == "cuda" else "cuda")
            resume("upload", None)
            resume("retained", None)
            resume("retained" if source == "cpu" else "upload", "auto")
            test.assertEqual(test.api("/" + old + "/checkpoint"), data)
            test.assertEqual(test.api("/" + old)["result"], start_view)
    if args.write_cuda_checkpoint:
        with args.write_cuda_checkpoint.open("xb") as f:
            f.write(docs["cuda"]["data"])
    return dict(binary_sha256=digest(args.binary.read_bytes()), cuda_required=args.cuda,
                initial=START, total=TOTAL, cases=cases)


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--binary", type=Path, default=os.getenv("POKERLAB_BIN"))
    mode = p.add_mutually_exclusive_group(required=True)
    mode.add_argument("--cuda", action="store_true")
    mode.add_argument("--cpu-only", action="store_true")
    p.add_argument("--write-cuda-checkpoint", type=Path)
    p.add_argument("--cuda-checkpoint", type=Path)
    p.add_argument("--output", type=Path)
    args = p.parse_args()
    if not args.binary or (args.cuda_checkpoint and args.cuda) or (args.write_cuda_checkpoint and args.cpu_only):
        p.error("provide --binary or POKERLAB_BIN, export on --cuda and import on --cpu-only")
    for path in (args.write_cuda_checkpoint, args.output):
        if path and path.exists():
            p.error("choose new output paths")
    os.environ["POKERLAB_BIN"] = str(args.binary.resolve(strict=True))
    result = exercise(args)
    if args.output:
        with args.output.open("x", encoding="utf-8") as f:
            json.dump(result, f, indent=2, allow_nan=False)
            f.write("\n")


if __name__ == "__main__":
    main()
