"""CUDA hardware gate. Run with POKERLAB_BIN set to a native release build."""
import json
import sys
import time
from pathlib import Path

from convergence import CONFIG, Convergence


def run(test, file):
    results = []

    def solve(config):
        before = time.perf_counter()
        path = "jobs/" + test.api("jobs", config, status=202)["id"]
        while True:
            job = test.api(path)
            if job["status"] in ("done", "cancelled", "error"):
                break
            test.assertLess(time.perf_counter()-before, 60)
            time.sleep(.005)
        test.assertEqual(job["status"], "done", job.get("error"))
        test.assertEqual(job["source"], config["backend"])
        r = job["result"]
        test.assertEqual(r["backend"], config["backend"])
        test.assertAlmostEqual(r["oop_ev"]+r["ip_ev"], config["pot"], places=7)
        test.assertEqual(config["iterations"], r["iterations"])
        if config["backend"] == "cuda":
            test.assertEqual(r["gpu"]["iterations"], r["iterations"])
        return dict(elapsed_ms=job["elapsed_ms"], **r)

    boards = [["As", "Ks", "2h"], ["As", "Ad", "2h"], ["As", "Kd", "2h", "6d"]]
    for i, board in enumerate(boards):
        for algorithm in ("cfr_plus", "dcfr"):
            cfg = dict(CONFIG, algorithm=algorithm, board=board, collect_curve=False, iterations=100)
            if i == 2:
                cfg.update(stack=200, bets=[33, 75], raises=[60], max_raises=1,
                           allow_all_in=True, iterations=120)
            gpu = solve(dict(cfg, backend="cuda"))
            cpus = [solve(dict(cfg, threads=n, backend="cpu")) for n in (1, 4)]
            cpu = cpus[-1]
            diff = max(abs(a-b) for l, r in zip(cpu["nodes"][0]["combos"], gpu["nodes"][0]["combos"])
                       for a, b in zip(l["strategy"], r["strategy"]))

            def record(row):
                return {k: v for k, v in row.items() if k not in ("nodes", "curve")}
            results.append(dict(config=cfg, cuda=record(gpu), cpu=[record(c) for c in cpus],
                                max_root_delta=diff))
            print(board, algorithm, [c["elapsed_ms"] for c in cpus], gpu["elapsed_ms"],
                  "EV/gap deltas", round(cpu["oop_ev"]-gpu["oop_ev"], 7),
                  round(cpu["gap"]-gpu["gap"], 7), "root", round(diff, 7), flush=True)
            for c in cpus:
                test.assertLess(abs(c["oop_ev"]-gpu["oop_ev"]), .01)
                test.assertLess(abs(c["gap"]-gpu["gap"]), .02)
            test.assertLess(diff, .01)
    file.write_text(json.dumps(results,indent=2)+"\n")


if __name__ == "__main__":
    Convergence.setUpClass()
    try:
        run(Convergence(), Path(sys.argv[1]))
    finally:
        Convergence.doClassCleanups()
