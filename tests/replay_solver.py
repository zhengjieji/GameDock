"""Run against the public loopback HTTP API. Set POKERLAB_BIN if needed.

python -B tests/replay_solver.py           # CPU, no external packages
python -B tests/replay_solver.py --cuda    # also require actual CUDA training
"""
import math
import sys
import time
import unittest

import checkpoints


CUDA = "--cuda" in sys.argv
FLOP = ["As", "Kd", "2h"]
LINE = ["Td", "7h"]
HISTORY = [0, 17, 17, 10, 10, 0]
OTHER = [17, 17, 10, 10, 0]
START, END = 3, 8


def game():
    # The pots are identical after betting 17 and after checking, then
    # calling 17. The two lines must still have different river menus.
    return dict(
        board=FLOP, oop=["AhAc"], ip=["KsKh", dict(combo="QcQd", weight=0.375)],
        pot=100, stack=90, bets=[], min_bet=2, threads=3, algorithm="dcfr",
        iterations=START, collect_curve=True, root_only=False, export_runout=LINE,
        backend="cpu", exact_actions=[
            dict(prior=[[0, 17, 17], [10, 10]], path=[0], to=[37, 63]),
            dict(prior=[[17, 17], [10, 10]], path=[0], to=[23]),
            dict(prior=[[0, 17, 17]], path=[], to=[10]),
            dict(prior=[[17, 17]], path=[], to=[10]),
            dict(prior=[], path=[], to=[17]), dict(path=[0], to=[17]),
        ],
    )


def follow(result, totals):
    nodes = result["nodes"]
    node = nodes[0]
    for amount in totals:
        [edge] = [a for a in node["actions"] if a["label"] != "Fold" and a["to"] == amount]
        child = edge["child"]
        if child is None:
            [draw] = edge["runouts"]
            child = draw["child"]
        node = nodes[child]
    return node


def lock(result, history, combo, strategy):
    return dict(node=follow(result, history)["source_id"], combo=combo, strategy=strategy)


def policy(result):
    # Device and number of newly executed GPU steps differ across a resume.
    return {k: v for k, v in result.items() if k not in ("gpu", "backend")}


class ReplaySolver(unittest.TestCase):
    def setUp(self):
        self.local = checkpoints.Checkpoints()
        self.api = self.local.api

    def check_policy(self, result, line):
        self.assertEqual(result["export_runout"], line)
        self.assertAlmostEqual(result["oop_ev"] + result["ip_ev"], 100, places=8)
        self.assertEqual(result["exported_nodes"], len(result["nodes"]))
        self.assertEqual(result["lock_count"], 3)
        for node in result["nodes"]:
            self.assertEqual(node["board"], (FLOP + line)[:len(node["board"])])
        locked = [c for n in result["nodes"] for c in n["combos"] if c["locked"]]
        self.assertEqual(len(locked), 3 if line == LINE else 0)
        if len(line) < 2:
            return
        for history, expected in ((HISTORY, [0, 37, 63]), (OTHER, [0, 23])):
            river = follow(result, history)
            self.assertEqual(river["board"], FLOP + line)
            self.assertEqual(river["pot"], 154)
            self.assertEqual([a["to"] for a in river["actions"]], expected)
        if line == LINE:
            # Top set beats the IP player's set of kings. Lock OOP to call
            # each bet. Check loses the 27 already paid. Betting loses 27
            # plus the new bet. These numbers are independent of the solver.
            [row] = [c for c in follow(result, HISTORY)["combos"] if c["combo"] == "KsKh"]
            self.assertGreater(row["reach"], 0)
            self.assertTrue(row["locked"])
            self.assertEqual(row["strategy"], [0.25, 0.5, 0.25])
            for ev, expected in zip(row["action_ev"], (-27, -64, -90), strict=True):
                self.assertAlmostEqual(ev, expected, places=8)
            self.assertAlmostEqual(row["ev"], -61.25, places=8)

    def inspect_job(self, job, cfg, offset=0):
        state = self.local.wait(job)
        result = state["result"]
        self.assertEqual(state["source"], cfg["backend"])
        self.assertEqual(result["backend"], cfg["backend"])
        self.assertEqual(state["resumed_from"], offset)
        self.assertEqual(result["iterations"], cfg["iterations"])
        if cfg["backend"] == "cuda":
            self.assertEqual(result["gpu"]["iterations"], cfg["iterations"] - offset)
        self.assertTrue(state["indexed_view"] and state["checkpoint_ready"])
        plan = self.api("/estimate", cfg)
        self.assertTrue(plan["complete"] and plan["fits"])
        for key in ("node_count", "strategy_cells", "exported_nodes"):
            self.assertEqual(plan[key], result[key])
        self.check_policy(result, LINE)
        river = follow(result, HISTORY)
        self.assertNotEqual(river["id"], river["source_id"])
        path = "/" + job
        self.assertEqual(self.api(f"{path}/nodes/{river['id']}"), river)
        query = dict(node=river["id"], combo="KsKh", board=river["board"])
        answer = self.api(path + "/strategy", query)
        self.assertEqual(answer["row"], next(c for c in river["combos"] if c["combo"] == "KsKh"))
        self.assertEqual(answer["actions"], [dict(to=a["to"], label=a["label"]) for a in river["actions"]])
        self.api(path + "/strategy", dict(query, board=FLOP + LINE[::-1]), 409)
        return result

    def exercise(self, backend):
        with self.local.server():
            pilot = self.local.wait(self.local.submit(dict(game(), iterations=1)))["result"]
            cfg = dict(game(), backend=backend, locks=[
                lock(pilot, HISTORY, "KsKh", [0.25, 0.5, 0.25]),
                lock(pilot, HISTORY + [37], "AhAc", [0, 1]),
                lock(pilot, HISTORY + [63], "AhAc", [0, 1]),
            ])
            job = self.local.submit(dict(cfg, save_checkpoint=True))
            base = self.inspect_job(job, cfg)
            data = self.api(f"/{job}/checkpoint")
            self.assertEqual(self.api("/checkpoint-info", data)["request"], cfg)
            for line in ([], LINE[:1], ["Td", "8c"], LINE[::-1], LINE):
                doc = self.api(f"/{job}/view", dict(runout=line))
                self.assertEqual(doc["request"], dict(cfg, export_runout=line))
                view = doc["result"]
                self.check_policy(view, line)
                self.assertEqual(view["nodes"][0]["combos"], base["nodes"][0]["combos"])
                if line[:1] == LINE[:1]:
                    self.assertEqual(follow(view, HISTORY[:3])["combos"],
                                     follow(base, HISTORY[:3])["combos"])
                if line == LINE:
                    self.assertEqual(policy(view), policy(base))
                if line == LINE[::-1]:
                    swapped = doc
            self.api(f"/{job}/view", dict(runout=["Ah"]), 422)
            self.assertEqual(self.api(f"/{job}/checkpoint"), data)

        # Start with an empty registry. Reopen a different projection, then
        # resume the archived game and compare with uninterrupted training.
        with self.local.server():
            self.assertEqual(self.api("/checkpoint-view?runout=7h,Td", data), swapped)
            opened = self.api("/checkpoint-open?runout=7h,Td", data, 202)
            self.assertEqual(opened["request"], swapped["request"])
            restored = self.local.wait(opened["id"])
            self.assertTrue(restored["indexed_view"])
            self.assertEqual(restored["result"], swapped["result"])
            path = "/" + opened["id"]
            same = self.api(path + "/view", dict(runout=LINE))
            self.assertEqual(policy(same["result"]), policy(base))
            resumed = self.api(path + "/resume", dict(iterations=END), 202)
            longer = dict(cfg, iterations=END)
            self.assertEqual(resumed["request"], longer)
            after = self.inspect_job(resumed["id"], longer, START)
            fresh = self.inspect_job(self.local.submit(dict(longer, save_checkpoint=True)), longer)
            self.assertEqual(policy(after), policy(fresh))
            return policy(base), policy(swapped["result"]), policy(after)

    def test_multistreet_replay(self):
        cpu = self.exercise("cpu")
        if not CUDA:
            return
        gpu = self.exercise("cuda")
        # Compare every exported field, including all nodes, combo reaches,
        # strategy probabilities and action EVs, before and after resume.
        def delta(left, right, where):
            if isinstance(left, dict):
                self.assertEqual(left.keys(), right.keys(), where)
                return max((delta(x, right[k], f"{where}.{k}") for k, x in left.items()), default=0)
            if isinstance(left, (tuple, list)):
                self.assertEqual(len(left), len(right), where)
                return max((delta(x, right[i], f"{where}[{i}]") for i, x in enumerate(left)), default=0)
            if isinstance(left, float):
                self.assertTrue(math.isclose(left, right, abs_tol=1e-7, rel_tol=0), (where, left, right))
                return abs(left - right)
            self.assertEqual(left, right, where)
            return 0
        print("Maximum CPU/CUDA absolute difference:", delta(cpu, gpu, "report"))

    def test_invalid_history_fails_estimate_and_queued_job(self):
        with self.local.server():
            for prior in (None, [0, 0], [[]], [[0, 17]], [[0, 17, 0]], [[0, 17, 17, 17]],
                          [[17, 17], [11, 11]], [[0, 0], [0, 0], [0, 0]], [[0, 17, 17], [10, 10]]):
                with self.subTest(prior=prior):
                    cfg = game()
                    cfg["exact_actions"].append(dict(prior=prior, path=[0], to=[5]))
                    self.reject(cfg)
            jam = game()
            # Add the all-in to the existing turn key to isolate the illegal
            # attempt to play another street after the all-in was called.
            jam["exact_actions"][3]["to"].append(73)
            jam["exact_actions"].append(dict(prior=[[17, 17], [73, 73]], path=[], to=[5]))
            self.reject(jam)

    def reject(self, cfg):
        self.assertTrue(self.api("/estimate", cfg, 422)["error"])
        job = self.local.submit(dict(cfg, save_checkpoint=True))
        until = time.monotonic() + 5
        while time.monotonic() < until:
            state = self.api("/" + job)
            if state["status"] in ("error", "done", "cancelled"):
                self.assertEqual(state["status"], "error")
                self.assertTrue(state["error"])
                self.assertFalse(state["checkpoint_ready"])
                self.assertNotIn("result", state)
                return
            time.sleep(0.01)
        self.fail("Invalid action history did not produce a terminal response")


if __name__ == "__main__":
    if CUDA:
        sys.argv.remove("--cuda")
    unittest.main()
