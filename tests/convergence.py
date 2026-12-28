"""Cold HTTP convergence gate. Requires a local Release build and Python 3.10+."""
import json
import math
import os
from pathlib import Path
import subprocess
import time
import unittest
import urllib.request


FLOPS = {
    "rainbow": "As Kd 2h",
    "two-tone": "As Ks 2h",
    "monotone": "As Ks 2s",
    "paired": "As Ad 2h",
}
CONFIG = dict(
    oop=["AhAc", "3s4s", "QcQh", "Td9d"],
    ip=["KhKc", "QdQs", "JsTs", "8c8h"],
    pot=100, stack=100, bets=[50], max_raises=0,
    iterations=400, threads=2, root_only=True, collect_curve=True,
)
TARGETS_PCT = (0.5, 0.1, 0.05)


class Convergence(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        # Never time an external server or precomputed disk result.
        env = os.environ.copy()
        env.pop("POKERLAB_CACHE", None)
        binary = env.get("POKERLAB_BIN", "target/release/pokerlab" +
                         (".exe" if os.name == "nt" else ""))
        cls.proc = subprocess.Popen(
            [str(Path(binary).resolve()), "--bind", "127.0.0.1:0"],
            env=env, stdout=subprocess.PIPE, text=True,
        )
        cls.addClassCleanup(cls.stop)
        startup = cls.proc.stdout.readline().split()
        if len(startup) < 2 or not startup[1].startswith("http://127.0.0.1:"):
            raise RuntimeError(f"Expected loopback server, got {startup!r}")
        cls.base = startup[1] + "/api/"
        cls.transport = urllib.request.build_opener(urllib.request.ProxyHandler({}))

    @classmethod
    def stop(cls):
        cls.proc.terminate()
        cls.proc.wait(timeout=10)
        cls.proc.stdout.close()

    def api(self, path, data=None, status=200, method=None):
        request = urllib.request.Request(
            self.base + path, data=json.dumps(data).encode() if data is not None else None,
            headers={"Content-Type": "application/json"}, method=method,
        )
        with self.transport.open(request, timeout=5) as response:
            self.assertEqual(response.status, status)
            return json.load(response)

    def measure(self, board, algorithm, target_pct):
        cfg = dict(CONFIG, board=board.split(), algorithm=algorithm,
                   target_gap=target_pct * CONFIG["pot"] / 50)
        path = "jobs/" + self.api("jobs", cfg, status=202)["id"]
        deadline = time.monotonic() + 20
        while True:
            job = self.api(path)
            if job["status"] in ("done", "cancelled", "error"):
                break
            if time.monotonic() >= deadline:
                self.api(path, method="DELETE")
                self.fail("TIMEOUT after 20 seconds")
            time.sleep(0.02)
        if job["status"] != "done":
            detail = job.get("error") or job["status"]
            reason = "OVER_BUDGET" if any(s in detail.lower() for s in ("budget", "limit")) else "ERROR"
            self.fail(f"{reason}: {detail}")
        self.assertEqual(job["source"], "cpu", "cached samples invalidate timing")
        result = job["result"]
        self.assertEqual(result["algorithm"], algorithm)
        self.assertEqual(result["threads"], cfg["threads"])
        self.assertEqual(result["pairs"], 16)
        self.assertEqual(result["lock_count"], 0)
        self.assertEqual(result["nodes"][0]["board"], cfg["board"])
        self.assertAlmostEqual(result["oop_ev"] + result["ip_ev"], cfg["pot"])
        n = result["iterations"]
        self.assertLessEqual(n, cfg["iterations"])
        curve = result["curve"]
        self.assertEqual([p["iterations"] for p in curve], list(range(25, n+1, 25)))
        for point in curve:
            self.assertTrue(math.isfinite(point["gap"]) and point["gap"] >= 0)
            self.assertAlmostEqual(point["mean_gap_pct"], 50 * point["gap"] / cfg["pot"])
        self.assertEqual(curve[-1]["gap"], result["gap"])
        self.assertEqual(curve[-1]["mean_gap_pct"], result["mean_gap_pct"])
        self.assertTrue(all(p["gap"] > cfg["target_gap"] for p in curve[:-1]))
        hit = n % 25 == 0 and result["gap"] <= cfg["target_gap"]
        self.assertEqual(result["stop_reason"], "target" if hit else "iterations")
        if not hit:
            self.assertEqual(n, cfg["iterations"])
        return n, job["elapsed_ms"], result["mean_gap_pct"], hit, curve

    def test_convergence(self):
        print("texture algorithm target_pct iterations elapsed_ms actual_pct status", flush=True)
        for texture, board in FLOPS.items():
            for algorithm in ("cfr_plus", "dcfr"):
                previous = []
                for pct in TARGETS_PCT:
                    with self.subTest(texture=texture, algorithm=algorithm, target_pct=pct):
                        n, elapsed, actual, hit, curve = self.measure(board, algorithm, pct)
                        self.assertEqual(previous, curve[:len(previous)])
                        previous = curve
                        print(texture, algorithm, pct, n, elapsed, f"{actual:.7f}",
                              "PASS" if hit else "OVER_BUDGET", flush=True)
                        self.assertTrue(hit, f"OVER_BUDGET at {n} iterations, {actual:.7f}%")


if __name__ == "__main__":
    unittest.main()
