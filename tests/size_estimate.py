"""Structural estimates from real weighted ranges. Never queues a solver job."""
import hashlib
import json
from pathlib import Path
import statistics
import sys
import time
import unittest

from workstation import BINARY, config, run_server


class Sizing(unittest.TestCase):
    def test_high_memory_requires_both_opt_ins(self):
        c = run_server(self, high=True)
        q = config(c, 6, "auto", 200)
        q.update(street_menus=config(c, 9, "auto", 200, True)["street_menus"])
        report = c.estimate(q)
        self.assertTrue(report["fits"] and report["complete"])
        self.assertEqual(report["max_iterations"], 223)
        self.assertEqual(report["tree_bytes"], 9662835600)
        self.assertEqual(report["strategy_cells"], 595230311)
        self.assertEqual(report["limits"]["tree_bytes"], 10000000000)
        self.assertEqual(report["limits"]["work"], 360000000000)
        turn = c.estimate(dict(q, export_runout=["5c"]))
        river = dict(q, export_runout=["5c", "Jd"])
        projected = c.estimate(river)
        self.assertTrue(turn["fits"] and projected["fits"])
        self.assertEqual([r["exported_nodes"] for r in (report, turn, projected)], [10, 46, 154])
        # Nine turn histories lead to 27 river histories. Each has two
        # decisions per seat, two actions per decision and one response
        # row per surviving hand. Later public cards cannot block earlier rows.
        def street_bytes(cards, histories, links, expected_hands):
            def survives(row):
                hand = row if isinstance(row, str) else row["combo"]
                return not {hand[:2], hand[2:]}.intersection(cards)
            hands = sum(survives(row) for seat in ("oop", "ip") for row in q[seat])
            self.assertEqual(hands, expected_hands)
            nodes, rows = 4 * histories, 2 * histories * hands
            profile = nodes * (1080 + 2 * 900) + rows * (1080 + 2 * 72) + links * 810
            response = nodes * 1800 + rows * (144 + 2 * 36)
            return profile + response
        # On the flop each player has five decisions with 13 actions in
        # total. All starting combinations are live on the known flop.
        flop_hands = len(q["oop"]) + len(q["ip"])
        self.assertEqual(flop_hands, 2327)
        flop_response = 10 * 1800 + flop_hands * (5 * 144 + 13 * 36)
        self.assertEqual(report["export_bytes"], 14_785_362 + flop_response)
        self.assertEqual(turn["export_bytes"] - report["export_bytes"],
                         street_bytes(["5c"], 9, 27, 2231))
        self.assertEqual(projected["export_bytes"] - turn["export_bytes"],
                         street_bytes(river["export_runout"], 27, 0, 2139))
        self.assertEqual(projected["limits"]["export_bytes"], 256000000)
        self.assertIn("export_bytes", c.estimate({k:v for k,v in q.items() if k != "export_runout"})["reasons"])
        self.assertTrue(c.estimate(dict(q, iterations=223))["fits"])
        self.assertEqual(c.estimate(dict(q, iterations=224))["reasons"], ["work"])
        ordinary = c.estimate(dict(q, large_tree=False))
        self.assertFalse(ordinary["fits"])
        self.assertIn("tree_bytes", ordinary["reasons"])
        self.assertEqual(ordinary["limits"]["tree_bytes"], 96000000)
        standard = run_server(self)
        self.assertIn("export_bytes", standard.estimate(river)["reasons"])
        self.assertEqual(standard.estimate(river)["limits"]["export_bytes"], 96000000)
        self.assertIn("tree_bytes", standard.estimate(q)["reasons"])
        self.assertIn("workstation", run_server(self, False).estimate(q)["reasons"])

    def test_workstation_sizes(self):
        client = run_server(self)
        six = config(client, 6, "auto", 200)
        nine = config(client, 9, "auto", 200)
        mixed = config(client, 9, "auto", 200, mixed=True)
        double = dict(six, street_menus=mixed["street_menus"])
        huge = dict(six, bets=[20, 50, 70, 100], raises=[50, 100], max_raises=4)
        cases = {}
        for name, request, nodes, cells, cap, reasons in [
            ("6max", six, 85264, 198409328, 118, ["work"]),
            ("9max", nine, 85264, 32144528, 739, []),
            ("9max-mixed", mixed, 255790, 63436664, 373, []),
            ("6max-mixed", double, 255790, 595230311, 38, ["tree_bytes", "work"]),
            ("truncated", huge, None, None, 0, ["node_count", "tree_bytes", "work"]),
        ]:
            samples = []
            prior = None
            for _ in range(5):
                start = time.perf_counter()
                plan = client.estimate(request)
                samples.append(round((time.perf_counter() - start) * 1000, 3))
                if prior is not None:
                    self.assertEqual(prior, plan)
                prior = plan
            self.assertEqual(plan["complete"], nodes is not None)
            self.assertEqual(plan["fits"], not reasons)
            self.assertCountEqual(plan["reasons"], reasons)
            self.assertEqual(plan["max_iterations"], cap)
            if nodes is not None:
                self.assertEqual((plan["node_count"], plan["strategy_cells"]), (nodes, cells))
                self.assertEqual(plan["fits"], plan["tree_bytes"] <= plan["limits"]["tree_bytes"]
                                 and cap >= request["iterations"])
            else:
                self.assertGreater(plan["node_count"], 2000000)
            cases[name] = dict(plan=plan, hands=[len(request[k]) for k in ("oop","ip")],
                               median_ms=statistics.median(samples), samples_ms=samples)
        self.assertTrue(client.estimate(dict(six, iterations=118))["fits"])
        self.assertFalse(client.estimate(dict(six, iterations=119))["fits"])
        self.assertEqual(client.estimate(dict(double, iterations=1))["reasons"], ["tree_bytes"])
        if OUTPUT:
            OUTPUT.write_text(json.dumps(dict(binary=hashlib.sha256(BINARY.read_bytes()).hexdigest(),
                                              cases=cases), indent=2) + "\n", encoding="utf-8")


OUTPUT = None
if __name__ == "__main__":
    if len(sys.argv) > 1 and sys.argv[1].endswith(".json"):
        OUTPUT = Path(sys.argv.pop(1))
    unittest.main()
