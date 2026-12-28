"""Optional 595M-cell comparison. Do not run as a CI smoke test.

Use a 64-bit host with ample available memory (48 GiB recommended), an
otherwise idle 24+ GiB NVIDIA GPU for --backend cuda and at least 12 GiB
free disk for --archive. Keep CPU and GPU runs separate. See WORKSTATION.md.
"""
import argparse
import hashlib
import json
from pathlib import Path
import time
import unittest

from workstation import BINARY, config, line, run_server, wait


def check(case, result, iterations):
    case.assertEqual(result["iterations"], iterations)
    case.assertEqual(result["node_count"], 255790)
    case.assertEqual(result["strategy_cells"], 595230311)
    case.assertEqual(result["accumulator_bytes"], 595230311 * 16)
    case.assertEqual(len(result["nodes"]), 10)
    case.assertEqual([a["to"] for a in result["nodes"][0]["actions"]], [0, 4, 8])
    case.assertAlmostEqual(result["oop_ev"] + result["ip_ev"], 11, places=7)
    if iterations >= 100:
        case.assertLess(result["mean_gap_pct"], .5)
    for node in result["nodes"]:
        rows = node["combos"]
        case.assertEqual(len(rows), 1151 if node["actor"] == "oop" else 1176)
        case.assertAlmostEqual(sum(r["reach"] for r in rows), 1., places=9)
        for row in rows:
            case.assertAlmostEqual(sum(row["strategy"]), 1., places=9)
            case.assertGreater(row["reach"], 0)
            ev = sum(p * e for p, e in zip(row["strategy"], row["action_ev"], strict=True))
            case.assertAlmostEqual(ev, row["ev"], places=8)


def compare(case, left, right):
    """Every suit combination of every exported decision, not just the root."""
    case.assertEqual(left["iterations"], right["iterations"])
    difference = {}
    for field in ("gap", "oop_ev", "ip_ev", "mean_gap_pct"):
        difference[field] = abs(left[field] - right[field])
    metrics = ("strategy", "action_ev", "reach", "ev")
    worst = {m: 0. for m in metrics}
    rows = actions = 0
    flips = []
    for n, other in zip(left["nodes"], right["nodes"], strict=True):
        for k in ("source_id", "actions", "actor", "pot"):
            case.assertEqual(n[k], other[k])
        for a, b in zip(n["combos"], other["combos"], strict=True):
            case.assertEqual(a["combo"], b["combo"])
            rows += 1
            actions += len(a["strategy"])
            for m in metrics:
                aa, bb = a[m], b[m]
                if isinstance(aa, list):
                    d = max(abs(x - y) for x, y in zip(aa, bb, strict=True))
                else:
                    d = abs(aa - bb)
                worst[m] = max(worst[m], d)
            aa, bb = a["action_ev"], b["action_ev"]
            i, j = aa.index(max(aa)), bb.index(max(bb))
            if i != j:
                flips.append(dict(node=n["id"], combo=a["combo"], left=i, right=j,
                                  left_regret=aa[i] - aa[j], right_regret=bb[j] - bb[i]))
    return dict(rows=rows, actions=actions, globals=difference, max_delta=worst,
                best_action_changes=flips)


def benchmark(case, args):
    client = run_server(case, high=True)
    q = config(client, 6, args.backend, args.iterations)
    q.update(street_menus=config(client, 9, "auto", 100, mixed=True)["street_menus"],
             collect_curve=True)
    plan = client.estimate(q)
    case.assertTrue(plan["fits"], plan)
    save = bool(args.archive or args.view or args.resume)
    report = dict(binary=hashlib.sha256(BINARY.read_bytes()).hexdigest(),
                  preflop=line(6), ranges=[len(q[p]) for p in ("oop", "ip")],
                  street_menus=q["street_menus"], bets=q["bets"], plan=plan)
    case.assertEqual(report["ranges"], [1151,1176])
    if args.restore:
        with args.restore.open("rb") as src:
            info = client.resume_checkpoint(src, args.iterations)
        case.assertEqual(info["request"], q)
        report.update(restored_from=info["resumed_from"], input_bytes=args.restore.stat().st_size)
        job = info["id"]
    else:
        job = client.submit(dict(q, save_checkpoint=save))
    state = wait(case, client, job, timeout=950)
    r = state["result"]
    check(case, r, args.iterations)
    case.assertEqual(r["backend"], args.backend)
    report.update({k:r[k] for k in ("backend","gpu","iterations","strategy_cells","node_count",
                                   "accumulator_bytes","oop_ev","ip_ev","mean_gap_pct","curve")})
    report.update(elapsed_ms=state["elapsed_ms"], checkpoint_bytes=state["checkpoint_bytes"])
    print("Complete",args.backend,state["elapsed_ms"],"ms, mean gap",r["mean_gap_pct"],flush=True)
    if args.snapshot:
        with args.snapshot.open("x", encoding="utf8") as out:
            json.dump(dict(format="pokerlab-snapshot-v1",request=q,result=r), out, separators=(",",":"))
    if args.reference:
        ref = json.loads(args.reference.read_text("utf-8"))
        case.assertEqual(dict(ref["request"], backend=args.backend), q)
        check(case, ref["result"], args.iterations)
        diff = compare(case, ref["result"], r)
        report.update(reference=hashlib.sha256(args.reference.read_bytes()).hexdigest(), comparison=diff)
        print("Maximum differences",diff["max_delta"],"changes",len(diff["best_action_changes"]),flush=True)
    if args.archive:
        start = time.monotonic()
        with args.archive.open("xb") as out:
            count = client.checkpoint_to(job, out)
        case.assertEqual(count, state["checkpoint_bytes"])
        case.assertEqual(count, args.archive.stat().st_size)
        case.assertGreater(count, 2**32)
        report.update(download_ms=round(1000*(time.monotonic()-start)))
        print("Saved",count,flush=True)
    if args.view:
        start = time.monotonic()
        view = client.view_job(job, ["5c","Jd"])["result"]
        for k in ("oop_ev","ip_ev","gap","node_count","iterations","curve"):
            case.assertEqual(view[k],r[k])
        index = {n["source_id"]:n for n in view["nodes"]}
        case.assertEqual(len(index),154)
        for n in r["nodes"]:
            case.assertEqual(index[n["source_id"]]["combos"],n["combos"])
        report.update(view_ms=round(1000*(time.monotonic()-start)),view_nodes=len(index))
        print("Viewed",len(index),flush=True)
    if args.resume:
        info = client.resume_job(job, args.resume)
        case.assertEqual(info["resumed_from"],args.iterations)
        continued = wait(case,client,info["id"],timeout=950)
        check(case,continued["result"],args.resume)
        report.update(continued_to=args.resume,continued_ms=continued["elapsed_ms"],
                      continued_mean_gap_pct=continued["result"]["mean_gap_pct"])
        if args.continued:
            with args.continued.open("x", encoding="utf8") as out:
                json.dump(dict(format="pokerlab-snapshot-v1",request=info["request"],
                               result=continued["result"]),out,separators=(",",":"))
    with args.output.open("x",encoding="utf8") as out:
        json.dump(report,out,indent=2)
        out.write("\n")
    if args.reference:
        for v in [*diff["globals"].values(),*diff["max_delta"].values()]:
            case.assertLessEqual(v,1e-6)
        case.assertEqual(len(diff["best_action_changes"]),0)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("output",type=Path)
    parser.add_argument("--iterations",type=int,default=100)
    parser.add_argument("--backend",choices=["cpu","cuda"],required=True)
    parser.add_argument("--archive",type=Path,help="Stream the resulting .rrcp to disk")
    parser.add_argument("--restore",type=Path,help="Upload an earlier .rrcp instead of starting a fresh solve")
    parser.add_argument("--view",action="store_true",help="View the same ranges on 5c Jd")
    parser.add_argument("--resume",type=int,help="Continue on the server to this absolute iteration")
    parser.add_argument("--continued",type=Path,help="Save the post-continuation JSON result")
    parser.add_argument("--snapshot",type=Path,help="Save a portable Lab JSON result")
    parser.add_argument("--reference",type=Path,help="Compare every exported action with a previous JSON result")
    opts = parser.parse_args()
    if opts.continued and not opts.resume or opts.resume and opts.resume<=opts.iterations:
        parser.error("Use --resume with a strictly higher iteration")
    outputs = [p.resolve() for p in (opts.output,opts.snapshot,opts.archive,opts.continued) if p]
    if len(set(outputs)) != len(outputs) or any(p.exists() for p in outputs):
        parser.error("Output files must be new and distinct")
    suite = unittest.TestCase()
    try:
        benchmark(suite, opts)
    finally:
        suite.doCleanups()
