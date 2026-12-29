"""Compare v0.6 binaries against the compact solver. No outside services."""
import argparse
import hashlib
import itertools
import json
import os
from pathlib import Path
import random
import time

from checkpoints import Checkpoints


def digest(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def comparable(result):
    return {key: val for key, val in result.items()
            if key not in ("gpu", "strategy_cells", "accumulator_bytes")}


def request(n, stack, iterations, backend, *, bets=(50,), board=("Js", "8h", "4c")):
    hands = [a + b for a, b in itertools.combinations(
        [r+s for r in "23456789TJQKA" for s in "cdhs" if r+s not in board], 2)]
    rng = random.Random(7585)
    return dict(board=list(board), oop=rng.sample(hands, n), ip=rng.sample(hands, n),
                pot=100, stack=stack, bets=list(bets), iterations=iterations, threads=4,
                backend=backend, algorithm="dcfr", save_checkpoint=True,
                export_runout=["5c", "Jd"][:5-len(board)])


def run(t, args):
    report = dict(old=digest(args.old), new=digest(args.new), unchanged={}, expanded={})
    compare, expanded = {}, {}
    for backend in (["cpu", "cuda"] if args.cuda else ["cpu"]):
        # Widths which straddle a warp or fit entirely in its first few lanes.
        for size in (2, 3, 5, 6, 9, 96):
            cfg = request(size, 40, 15, backend)
            if size == 9:
                cfg.update(algorithm="cfr_plus", stack=100, collect_curve=True)
                cfg["locks"] = [dict(node=0, combo=cfg["oop"][1], strategy=[.3, .7])]
                cfg["oop"][0] = dict(combo=cfg["oop"][0], weight=.725)
            if size == 6:
                cfg["ip"] = cfg["ip"][:-1]
            compare[f"{backend}-{size}"] = cfg
        expanded.update({
            f"{backend}-38-continued": request(38, 100, 40, backend),
            f"{backend}-192-short": request(192, 40, 20, backend),
            # Independent calibration. Both sides enumerate every legal holding
            # and check down without betting. Symmetry implies EV=pot/2.
            f"{backend}-1176-showdown": request(1176, 40, 1, backend, bets=()),
        })
    os.environ["POKERLAB_BIN"] = str(args.old)
    baseline = {}
    with t.server():
        for name, cfg in compare.items():
            job = t.submit(cfg)
            state = t.wait(job)
            cp = t.api("/"+job+"/checkpoint")
            t.assertEqual(cp[4], 1)
            baseline[name] = state, cp
        for name, cfg in expanded.items():
            job = t.submit(cfg)
            deadline = time.monotonic()+15
            while True:
                t.assertLess(time.monotonic(), deadline)
                state = t.api("/"+job)
                if state["status"] in ("error", "done", "cancelled"):
                    break
                time.sleep(.02)
            t.assertEqual(state["status"], "error")
            t.assertRegex(state["error"], "Tree memory limit|Board cache exceeds budget")
            report["expanded"][name] = {"old_error": state["error"]}
    os.environ["POKERLAB_BIN"] = str(args.new)
    with t.server():
        for name, cfg in compare.items():
            old, v1 = baseline[name]
            job = t.submit(cfg)
            new = t.wait(job)
            t.assertEqual(comparable(new["result"]), comparable(old["result"]))
            v2 = t.api("/"+job+"/checkpoint")
            t.assertEqual(v2[4], 2)
            t.assertEqual(t.api("/checkpoint-view?runout=5c,Jd", v1),
                          t.api("/checkpoint-view?runout=5c,Jd", v2))
            expected = t.wait(t.submit(dict(cfg, iterations=21)))
            for file in (v1, v2):
                resumed = t.api("/resume?iterations=21", file, 202)
                restored = t.wait(resumed["id"])
                t.assertEqual(comparable(restored["result"]), comparable(expected["result"]))
                if cfg["backend"] == "cuda":
                    t.assertEqual(restored["result"]["gpu"]["iterations"], 6)
            r = new["result"]
            metrics = dict(v1_bytes=len(v1), v2_bytes=len(v2), equal=True,
                           continued_v1_and_v2=True, old_ms=old["elapsed_ms"], new_ms=new["elapsed_ms"],
                           cells=r["strategy_cells"], host_bytes=r["accumulator_bytes"])
            t.assertEqual(r["strategy_cells"]*16, r["accumulator_bytes"])
            if cfg["backend"] == "cuda":
                metrics.update(old_workspace=old["result"]["gpu"]["workspace_bytes"],
                               workspace=r["gpu"]["workspace_bytes"], score_bytes=r["gpu"]["score_bytes"])
            report["unchanged"][name] = metrics
            print(name, len(v1), "->", len(v2), flush=True)
        for name, cfg in expanded.items():
            job = t.submit(cfg)
            new = t.wait(job)
            r = new["result"]
            file = t.api("/"+job+"/checkpoint")
            t.assertEqual(t.api("/checkpoint-info", file)["iterations"], cfg["iterations"])
            view = t.api("/checkpoint-view?runout=5c,Jd", file)["result"]
            t.assertEqual(view["nodes"], r["nodes"])
            t.assertAlmostEqual(r["oop_ev"]+r["ip_ev"], 100., places=8)
            if "showdown" in name:
                t.assertAlmostEqual(r["oop_ev"], 50., places=8)
                t.assertAlmostEqual(r["gap"], 0., places=8)
                t.assertEqual(r["pairs"], 1176*1081)
            else:
                t.assertGreater(len(file), 32<<20)
                t.assertLessEqual(len(file), 100<<20)
                total = cfg["iterations"]+1
                resumed = t.api("/resume?iterations="+str(total), file, 202)
                restored = t.wait(resumed["id"])
                expected = t.wait(t.submit(dict(cfg, iterations=total)))
                t.assertEqual(comparable(restored["result"]), comparable(expected["result"]))
            metrics = report["expanded"][name]
            metrics.update(checkpoint_bytes=len(file), nodes=r["node_count"], time_ms=new["elapsed_ms"],
                           cells=r["strategy_cells"], host_bytes=r["accumulator_bytes"],
                           oop_ev=r["oop_ev"], mean_gap_pct=r["mean_gap_pct"], gpu=r["gpu"])
            if cfg["backend"] == "cuda":
                cpu = report["expanded"][name.replace("cuda-", "cpu-")]
                t.assertAlmostEqual(cpu["oop_ev"], r["oop_ev"], places=8)
                t.assertAlmostEqual(cpu["mean_gap_pct"], r["mean_gap_pct"], places=8)
            print(name, new["elapsed_ms"], r["mean_gap_pct"], flush=True)
    with args.output.open("x", encoding="utf-8") as f:
        json.dump(report, f, indent=2, ensure_ascii=False)
        f.write("\n")


if __name__ == "__main__":
    p = argparse.ArgumentParser()
    p.add_argument("old", type=Path)
    p.add_argument("new", type=Path)
    p.add_argument("output", type=Path)
    p.add_argument("--cuda", action="store_true")
    run(Checkpoints(), p.parse_args())
