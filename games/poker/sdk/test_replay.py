"""Offline replay contract and opt-in tests against a private loopback server."""
from contextlib import redirect_stdout
from io import StringIO
from itertools import combinations
import json
import math
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

from pokerlab import Client, prepare_replay
from pokerlab.__main__ import main


EXAMPLE = Path(__file__).resolve().parents[1] / "docs/examples/BB-replay.json"
MULTIWAY = EXAMPLE.with_name("multiway.json")


def example():
    return json.loads(EXAMPLE.read_text("utf-8"))


def action(seat, street, kind, to=0):
    return dict(seat=seat, street=street, action=kind, to=to)


class ReplayTest(unittest.TestCase):
    @patch("pokerlab.client.Client._request", return_value={"review_ready": False})
    def test_training_seed_is_explicit_and_never_imported_from_the_hand(self, request):
        doc = json.loads(MULTIWAY.read_text("utf-8"))
        doc["training_seed"] = 18
        plain = prepare_replay(doc, 1, seed=321, adaptive=True)
        self.assertNotIn("training_seed", plain["request"])
        for bad in (None, False, True, 1.0, "0", 2**53, -1):
            with self.assertRaisesRegex(ValueError, "training_seed"):
                prepare_replay(doc, 1, adaptive=True, training_seed=bad)
        with self.assertRaisesRegex(ValueError, "adaptive"):
            prepare_replay(doc, 1, training_seed=0)
        cli = ["review-replay", str(MULTIWAY), "--frame", "1", "--seed", "321"]
        with self.assertRaisesRegex(ValueError, "adaptive"):
            main([*cli, "--training-seed", "0"])
        request.assert_not_called()
        for seed in (0, 2**53 - 1):
            trained = prepare_replay(doc, 1, seed=321, adaptive=True, training_seed=seed)
            expected = dict(plain["request"], training_seed=seed)
            self.assertEqual(trained["request"], expected)
            with redirect_stdout(StringIO()):
                main([*cli, "--adaptive", "--training-seed", str(seed)])
            request.assert_called_once_with("POST", "study/review", expected)
            request.reset_mock()

    @patch("pokerlab.client.Client._request", return_value={"review_ready": True})
    def test_preflop_training_is_opt_in_and_preserves_wagers(self, request):
        doc = json.loads(MULTIWAY.read_text("utf-8"))
        args = dict(include_to=[9], seed=42, max_samples=256, budget_ms=1250)
        plain = prepare_replay(doc, 1, **args)
        self.assertEqual(plain["request"]["include_to"], [7, 9])
        self.assertEqual(plain["original"], dict(action="raise_to", to=7))
        doc.update(adaptive=True, stress=True, adaptive_error="ignore")
        self.assertEqual(prepare_replay(doc, 1, **args), plain)
        example = Path(__file__).resolve().parent / "examples" / "review-adaptive.json"
        trained = prepare_replay(doc, 1, adaptive=True, **args)
        self.assertEqual(trained["request"], json.loads(example.read_text("utf-8")))
        for key in ("adaptive", "stress"):
            for value in (None, 0, 1, "true", []):
                with self.assertRaises(ValueError):
                    prepare_replay(doc, 1, **{key: value})
        for stress in (False, True):
            for adaptive in (False, True):
                fields = dict(stress=stress, adaptive=adaptive, explain=True, optimize_sizes=True)
                query = prepare_replay(doc, 1, **args, **fields)["request"]
                expected = dict(plain["request"], **{k: v for k, v in fields.items() if v})
                self.assertEqual(query, expected)
                options = ["--" + k.replace("_", "-") for k, v in fields.items() if v]
                request.reset_mock()
                with redirect_stdout(StringIO()):
                    main(["review-replay", str(MULTIWAY), "--frame", "1", "--to", "9",
                          "--seed", "42", "--max-samples", "256", "--budget-ms", "1250", *options])
                request.assert_called_once_with("POST", "study/review", expected)

    def test_one_based_decision_and_original_total(self):
        doc = example()
        before = example()
        data = prepare_replay(doc, 12, include_to=[23, 17, 20, 17], seed=0, max_samples=16, budget_ms=2000)
        expected = dict(stacks=[200, 200], button=0, viewer=1, sb=1, bb=2, ante=0,
                        rake_bps=0, rake_cap=0, hole=["7d", "5h"], board=doc["replay"][11]["board"],
                        include_to=[17, 20, 23], seed=0, max_samples=16, budget_ms=2000, history=[
                            action(0, "preflop", "raise_to", 5), action(1, "preflop", "call"),
                            action(1, "flop", "check"), action(0, "flop", "raise_to", 5),
                            action(1, "flop", "call"), action(1, "turn", "check"),
                            action(0, "turn", "raise_to", 10), action(1, "turn", "call")])
        self.assertEqual(data, dict(request=expected, assumed_rake=True, original=dict(action="raise_to", to=20)))
        for i, f in enumerate(doc["replay"], 1):
            with self.subTest(frame=i):
                if f["legal"] is None:
                    with self.assertRaises(ValueError):
                        prepare_replay(doc, i)
                    continue
                request = prepare_replay(doc, i)["request"]
                self.assertEqual(request["board"], f["board"])
                previous = sum(h["actor"] is not None for h in doc["replay"][:i - 1])
                self.assertEqual(request["history"], expected["history"][:previous])
        data["request"]["board"].clear()
        data["request"]["hole"].clear()
        self.assertEqual(doc, before)

    def test_explicit_rake_and_sparse_roster(self):
        doc = example()
        doc["me"] = 8
        for f in doc["replay"]:
            f.update(rake_bps=300, rake_cap=4)
            f["seats"][0]["roster_index"] = 2
            f["seats"][1]["roster_index"] = 8
        data = prepare_replay(doc, 2)
        self.assertFalse(data["assumed_rake"])
        self.assertEqual(data["request"]["viewer"], 1)
        self.assertEqual(data["request"]["rake_bps"], 300)
        self.assertEqual(data["request"]["rake_cap"], 4)
        self.assertEqual(data["original"], dict(action="call", to=0))
        self.assertNotIn("include_to", data["request"])
        doc["me"] = 1
        with self.assertRaises(ValueError):
            prepare_replay(doc, 2)

    def test_private_and_future_fields_are_never_read(self):
        class Guard(dict):
            def __getitem__(self, key):
                if super().__getitem__(key) is hidden:
                    raise AssertionError("Private field was read")
                return super().__getitem__(key)

        hidden = object()
        doc = example()
        expected = prepare_replay(doc, 4)
        for i, f in enumerate(doc["replay"][:4]):
            for j, s in enumerate(f["seats"]):
                s.update(name=hidden, token=hidden, kind=hidden, rank=hidden)
                if j != doc["me"]:
                    s["cards"] = hidden
                f["seats"][j] = Guard(s)
            doc["replay"][i] = Guard(f, log=hidden, rake=hidden, payouts=hidden, token=hidden)
        following = doc["replay"][4]["events"][0]
        doc["replay"][4] = Guard(board=hidden, seats=hidden, log=hidden,
                                events=[Guard(following, note=hidden), hidden])
        doc["replay"][5:-1] = [hidden]
        doc["replay"][-1] = Guard(street="finished", board=hidden, seats=hidden, payouts=hidden)
        self.assertEqual(prepare_replay(Guard(doc, room=hidden, token=hidden), 4), expected)

    def test_invalid_replay_prefix(self):
        for edit in [
            lambda r: r[0]["events"].reverse(),
            lambda r: r[0]["seats"][1].update(roster_index=0),
            lambda r: r[0]["seats"][0].update(stack=2**53 - 2),
            lambda r: r[1].update(actor=True),
            lambda r: r[1]["legal"].update(call_add=4),
            lambda r: r[1]["events"][0].update(amount=2),
            lambda r: r[3]["events"][0].update(amount=9),
            lambda r: r[3]["seats"][0].update(stack=0),
            lambda r: r[4]["events"].clear(),
            lambda r: r[5]["seats"][1].update(paid=7),
            lambda r: r[6]["seats"][1].update(state="all_in"),
            lambda r: r[7]["events"].reverse(),
            lambda r: r[8].update(button=1),
            lambda r: r[8]["seats"][1]["cards"].reverse(),
            lambda r: r[9].update(pot=17),
            lambda r: r[9].update(rake_bps=200, rake_cap=20),
            lambda r: r[10].update(ante=True),
            lambda r: r[11]["board"].reverse(),
            lambda r: r[11]["board"].__setitem__(-1, "7d"),
            lambda r: r[12]["events"][0].update(all_in=True),
            lambda r: r[12]["events"][0].update(street="turn"),
            lambda r: r[12]["events"].insert(0, dict(r[12]["events"][0], seat=0)),
            lambda r: r[12].update(events=[], log=["Seat 2 bets 20"]),
            lambda r: r.pop(),
        ]:
            doc = example()
            edit(doc["replay"])
            with self.subTest(line=edit.__code__.co_firstlineno), self.assertRaises(ValueError):
                prepare_replay(doc, 12)

    def test_option_boundaries(self):
        for value in (None, True, -1, 0, 1.5, "12", 1000):
            with self.assertRaises(ValueError):
                prepare_replay(example(), value)
        for kwargs in [dict(include_to=x) for x in ([True], [-1], [1], [181], 17, list(range(2, 10)))] + [
            dict(seed=-1), dict(seed=True), dict(seed=2**53), dict(budget_ms=0), dict(budget_ms=2001),
            dict(max_samples=False), dict(max_samples=10001)
        ]:
            with self.subTest(kwargs=kwargs), self.assertRaises(ValueError):
                prepare_replay(example(), 12, **kwargs)

    def test_explain_is_explicit_and_boolean(self):
        doc = example()
        plain = prepare_replay(doc, 12)
        self.assertNotIn("explain", plain["request"])
        doc.update(explain=True, explanation={"ranges": ["PRIVATE"]})
        self.assertEqual(prepare_replay(doc, 12, explain=False), plain)
        plain["request"]["explain"] = True
        self.assertEqual(prepare_replay(doc, 12, explain=True), plain)
        for value in [None, 0, 1, "true", [], {}]:
            with self.subTest(value=value), self.assertRaisesRegex(ValueError, "explain"):
                prepare_replay(doc, 12, explain=value)

    def test_sizing_is_opt_in_and_separate_from_explanations(self):
        doc = json.loads(MULTIWAY.read_text("utf-8-sig"))
        plain = prepare_replay(doc, 8, include_to=[55])
        self.assertNotIn("optimize_sizes", plain["request"])
        doc.update(optimize_sizes=True, sizing={"candidate_to": 999}, fixed_to=[99])
        for search in (False, True):
            for explain in (False, True):
                packet = prepare_replay(doc, 8, include_to=[55], optimize_sizes=search, explain=explain)
                expected = dict(plain["request"])
                if search:
                    expected["optimize_sizes"] = True
                if explain:
                    expected["explain"] = True
                self.assertEqual(packet, dict(plain, request=expected))
                self.assertEqual(packet["request"]["include_to"], [49, 55])
        for value in [None, 0, 1, "true", [], {}]:
            with self.subTest(value=value), self.assertRaisesRegex(ValueError, "optimize_sizes"):
                prepare_replay(doc, 8, optimize_sizes=value)
        with self.assertRaises(ValueError):
            prepare_replay(doc, 8, include_to=[60, 61, 62, 63, 64, 65, 66, 67], optimize_sizes=True)

    @patch("pokerlab.client.Client._request", return_value={"review_ready": False})
    def test_cli_sends_only_clean_prefix(self, request):
        data = example()
        data.update(room="PRIVATE", token="PRIVATE", include_to=[99], url="https://example.invalid")
        for f in data["replay"]:
            f["log"] = ["PRIVATE"]
            f["seats"][0].update(name="PRIVATE", cards=["Ad", "As"])
        with tempfile.TemporaryDirectory() as d:
            file = Path(d) / "hand.json"
            file.write_text(json.dumps(data), "utf-8-sig")
            args = ["review-replay", str(file), "--frame", "4", "--to", "6", "--seed", "14"]
            with redirect_stdout(StringIO()) as out:
                main(args)
            request.assert_called_once_with("POST", "study/review", dict(stacks=[200, 200], button=0,
                sb=1, bb=2, ante=0, rake_bps=0, rake_cap=0, viewer=1, hole=["7d", "5h"],
                board=["2d", "5d", "6d"], include_to=[6], seed=14, history=[
                    action(0, "preflop", "raise_to", 5), action(1, "preflop", "call")]))
            self.assertEqual(json.loads(out.getvalue()), dict(assumed_rake=True,
                original=dict(action="check", to=0), result=dict(review_ready=False)))
            expected = dict(request.call_args.args[2], explain=True)
            request.reset_mock()
            with redirect_stdout(StringIO()):
                main([*args, "--explain"])
            request.assert_called_once_with("POST", "study/review", expected)
            request.reset_mock()
            with redirect_stdout(StringIO()):
                main([*args, "--explain", "--optimize-sizes"])
            request.assert_called_once_with("POST", "study/review", dict(expected, optimize_sizes=True))
            data["replay"][-1]["street"] = "river"
            file.write_text(json.dumps(data), "utf-8")
            request.reset_mock()
            with self.assertRaises(ValueError):
                main(args)
            request.assert_not_called()


@unittest.skipUnless(os.environ.get("POKERLAB_BIN"), "Set POKERLAB_BIN for loopback integration")
class ReplayLoopbackTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.env = {k: v for k, v in os.environ.items() if not k.startswith("POKERLAB_")}
        cls.env["PYTHONPATH"] = os.pathsep.join([str(Path(__file__).resolve().parent), cls.env.get("PYTHONPATH", "")])
        process = subprocess.Popen([os.environ["POKERLAB_BIN"], "--bind", "127.0.0.1:0"],
                                   env=cls.env, stdout=subprocess.PIPE, text=True)
        cls.addClassCleanup(process.stdout.close)
        cls.addClassCleanup(process.wait, timeout=10)
        cls.addClassCleanup(process.terminate)
        cls.url = process.stdout.readline().split()[1]
        if not cls.url.startswith("http://127.0.0.1:"):
            raise RuntimeError("Expected private loopback")

    def cli(self, *args):
        cmd = [sys.executable, "-B", "-m", "pokerlab", "--url", self.url, *map(str, args)]
        return json.loads(subprocess.check_output(cmd, env=self.env, timeout=45 if "--adaptive" in args else 15))

    def test_adaptive_replay_trains_final_menu_only_preflop(self):
        response = self.cli("review-replay", MULTIWAY, "--frame", 1, "--to", 9, "--training-seed", 1024,
                            "--seed", 42, "--max-samples", 128, "--budget-ms", 2000,
                            "--adaptive", "--stress", "--optimize-sizes")
        self.assertEqual(response["original"], dict(action="raise_to", to=7))
        result = response["result"]
        self.assertTrue(result["review_ready"])
        self.assertIn("jam_check", result)
        self.assertIn("sizing", result)
        self.assertNotIn("explanation", result)
        self.assertNotIn("adaptive_error", result)
        model = result["adaptive"]
        self.assertEqual((model["seed"], model["training_seed"], model["samples"]), (42, 1024, 128))
        keys = [(r["action"], r["to"]) for r in result["actions"]]
        self.assertTrue({("raise_to", 7), ("raise_to", 9)} <= set(keys))
        self.assertEqual([(r["action"], r["to"]) for r in model["actions"]], keys)
        inactive = self.cli("review-replay", MULTIWAY, "--frame", 8, "--max-samples", 16, "--adaptive")
        self.assertTrue(inactive["result"]["review_ready"])
        self.assertFalse({"adaptive", "adaptive_error"} & inactive["result"].keys())

    def test_cli_matches_direct_review_and_original_request(self):
        response = self.cli("review-replay", EXAMPLE, "--frame", 12, "--to", 17, "--to", 23,
                            "--seed", 42, "--max-samples", 64, "--budget-ms", 2000)
        expected = prepare_replay(example(), 12, include_to=[17, 23], seed=42, max_samples=64, budget_ms=2000)
        self.assertTrue(response["assumed_rake"])
        self.assertEqual(response["original"], expected["original"])
        result = response["result"]
        self.assertTrue(result["review_ready"])
        self.assertNotIn("explanation", result)
        self.assertNotIn("sizing", result)
        self.assertEqual((result["samples"], result["seed"]), (64, 42))
        self.assertTrue({17, 20, 23} <= {a["to"] for a in result["actions"] if a["action"] == "raise_to"})
        with tempfile.TemporaryDirectory() as d:
            path = Path(d) / "review.json"
            path.write_text(json.dumps(expected["request"]), "utf-8")
            direct = self.cli("review", path)
        self.assertEqual(result["actions"], direct["actions"])
        self.assertEqual(result["position"], direct["position"])

    def assert_explanation(self, q, result, expected_method):
        self.assertTrue(result["review_ready"])
        detail = result["explanation"]
        players = result["position"]["seats"]
        self.assertEqual(detail["range_method"], expected_method)
        others = set(range(len(players))) - {q["viewer"]}
        live = [i for i in others if players[i]["state"] != "folded"]
        self.assertCountEqual([r["seat"] for r in detail["ranges"]], live)
        deck = {v + s for v in "23456789TJQKA" for s in "cdhs"} - set(q["board"] + q["hole"])
        combos = {frozenset(pair) for pair in combinations(deck, 2)}
        for row in detail["ranges"]:
            pairs = row["combos"]
            self.assertEqual(len(pairs), len(combos))
            self.assertEqual({frozenset([c[:2], c[2:]]) for c, p in pairs}, combos)
            self.assertTrue(all(0 <= p <= 1 for c, p in pairs))
            self.assertAlmostEqual(math.fsum(p for c, p in pairs), 1, places=7)

        n = result["samples"]
        kinds = ("fold", "check", "call", "raise", "unreached")
        for action, response in zip(result["actions"], detail["responses"], strict=True):
            self.assertCountEqual([r["seat"] for r in response["seats"]], others)
            totals = {r["seat"]: r for r in response["seats"] if r["unreached"] < n}
            self.assertCountEqual([r["seat"] for r in response["by_class"]], totals.keys())
            for bucket in response["by_class"]:
                matrix = bucket["counts"]
                self.assertEqual(len(matrix), 169)
                self.assertTrue(all(len(row) == 5 and all(type(x) is int and x >= 0 for x in row)
                                    for row in matrix))
                self.assertEqual([sum(col) for col in zip(*matrix)], [totals[bucket["seat"]][k] for k in kinds])
            for r in response["seats"]:
                counts = [r[k] for k in kinds]
                self.assertTrue(all(type(x) is int and x >= 0 for x in counts))
                self.assertEqual(sum(counts), n)
                if players[r["seat"]]["state"] != "active":
                    self.assertEqual(r["unreached"], n)
            groups = response["branches"]
            labels = {g["response"] for g in groups}
            self.assertEqual(len(labels), len(groups))
            self.assertEqual(labels, {"fold", "check", "call", "raise", "none"})
            self.assertTrue(all(type(g["count"]) is int and g["count"] >= 0 for g in groups))
            self.assertTrue(all((g["mean_ev"] is None) == (g["count"] == 0) for g in groups))
            self.assertEqual(sum(g["count"] for g in groups), n)
            if len(live) == 1:
                empty = next(g["count"] for g in groups if g["response"] == "none")
                sole = next(r for r in response["seats"] if r["seat"] == live[0])
                self.assertEqual(empty, sole["unreached"])
            net = math.fsum(g["count"] * g["mean_ev"] for g in groups if g["count"])
            self.assertAlmostEqual(net / n, action["ev"], places=7)

    def test_explained_replay_cli_and_raw_config(self):
        for path, frame, amount, method in [(EXAMPLE, 12, 17, "exact"), (MULTIWAY, 8, 55, "conditional")]:
            with self.subTest(example=path.name):
                doc = json.loads(path.read_text("utf-8-sig"))
                q = prepare_replay(doc, frame, include_to=[amount], explain=True, seed=42,
                                   max_samples=64, budget_ms=2000)["request"]
                output = self.cli("review-replay", path, "--frame", frame, "--to", amount,
                                  "--explain", "--seed", 42, "--max-samples", 64, "--budget-ms", 2000)
                r = output["result"]
                self.assertEqual(r["samples"], 64)
                self.assert_explanation(q, r, method)
                with tempfile.TemporaryDirectory() as d:
                    config = Path(d) / "review.json"
                    config.write_text(json.dumps(q), "utf-8")
                    direct = self.cli("review", config)
                self.assertEqual(r["explanation"], direct["explanation"])
                plain = Client(self.url).review(dict(q, explain=False))
                self.assertNotIn("explanation", plain)
                self.assertEqual(r["actions"], plain["actions"])

    def test_explanation_folds_and_insufficient_samples(self):
        client = Client(self.url)
        for n, viewer, folded, method in [(3, 1, [0], "exact"), (9, 3, [], "exact"),
                                           (9, 4, [3], "exact"), (9, 5, [3, 4], "conditional")]:
            with self.subTest(players=n, folded=folded):
                q = dict(stacks=[200] * n, button=0, viewer=viewer, sb=1, bb=2, ante=0,
                         rake_bps=0, rake_cap=0, hole=["7d", "5h"], board=[], explain=True,
                         history=[action(i, "preflop", "fold") for i in folded], seed=7,
                         max_samples=32, budget_ms=2000)
                result = client.review(q)
                self.assert_explanation(q, result, method)
                ranges = result["explanation"]["ranges"]
                if not folded:
                    for seat in ranges:
                        for _, p in seat["combos"]:
                            self.assertAlmostEqual(p, 1 / math.comb(50, 2))
                elif len(folded) == 1:
                    # The folded range is hidden but still blocks cards for
                    # every remaining seat, none of whom has acted yet.
                    weights = dict(ranges[0]["combos"])
                    self.assertGreater(max(weights.values()), min(weights.values()))
                    for seat in ranges[1:]:
                        self.assertEqual(dict(seat["combos"]), weights)
                partial = client.review(dict(q, max_samples=1))
                self.assertFalse(partial["review_ready"])
                self.assertNotIn("explanation", partial)

    def test_search_cli_and_independent_comparison(self):
        doc = json.loads(MULTIWAY.read_text("utf-8-sig"))
        q = prepare_replay(doc, 8, include_to=[55], optimize_sizes=True, explain=True,
                           seed=42, max_samples=256, budget_ms=2000)["request"]
        output = self.cli("review-replay", MULTIWAY, "--frame", 8, "--to", 55, "--seed", 42,
                          "--max-samples", 256, "--budget-ms", 2000, "--optimize-sizes", "--explain")
        self.assertEqual(output["original"], dict(action="raise_to", to=49))
        result = output["result"]
        self.assert_explanation(q, result, "conditional")
        self.assertEqual(result["samples"], 256)
        detail = result["sizing"]
        self.assertEqual(detail["status"], "validated")
        self.assertEqual((detail["min_to"], detail["max_to"]), (44, 142))
        fixed = detail["fixed_to"]
        self.assertEqual(fixed, sorted(set(fixed)))
        self.assertEqual((fixed[0], fixed[-1]), (44, 142))
        self.assertTrue({49, 55}.isdisjoint(fixed))
        self.assertIn(detail["reference_to"], fixed)
        self.assertTrue(1 <= len(detail["rounds"]) <= 3)
        seen = set()
        for trial in detail["rounds"]:
            self.assertTrue(32 <= trial["samples"] <= 64)
            amounts = trial["amounts"]
            self.assertEqual(amounts, sorted(set(amounts)))
            self.assertTrue(amounts and all(44 <= v <= 142 for v in amounts))
            seen.update(amounts)
        self.assertIn(detail["candidate_to"], seen)
        seat = result["position"]["seats"][q["viewer"]]
        jam = seat["bet"] + seat["stack"]
        totals = [jam if r["action"] == "all_in" else r["to"]
                  for r in result["actions"] if r["action"] in ("raise_to", "all_in")]
        self.assertEqual(len(totals), len(set(totals)))
        self.assertTrue({49, 55, detail["candidate_to"], detail["reference_to"], *fixed} <= set(totals))
        # Turning off explanation collection must not affect selection or EV
        # when both calls reach the same sample limits.
        with tempfile.TemporaryDirectory() as d:
            path = Path(d) / "search.json"
            path.write_text(json.dumps(dict(q, explain=False)), "utf-8")
            direct = self.cli("review", path)
        self.assertNotIn("explanation", direct)
        self.assertEqual(direct["sizing"], detail)
        self.assertEqual(direct["actions"], result["actions"])
        # Reproduce the published EVs without any selection rounds. All
        # additional totals are supplied explicitly in the same order here.
        explicit = [amount for amount in totals if amount not in fixed]
        replayed = Client(self.url).review(dict(q, optimize_sizes=False, include_to=explicit))
        self.assertNotIn("sizing", replayed)
        self.assertEqual(replayed["actions"], result["actions"])
        self.assertEqual(replayed["explanation"], result["explanation"])

    def test_search_small_interval_and_eight_requested_totals(self):
        q = dict(stacks=[20, 100], button=0, viewer=0, sb=1, bb=2, ante=0,
                 rake_bps=0, rake_cap=0, hole=["As", "Kd"], board=[], history=[],
                 include_to=[7, 8, 9, 10, 11, 12, 13, 20], optimize_sizes=True,
                 seed=17, max_samples=128, budget_ms=2000)
        result = Client(self.url).review(q)
        s = result["sizing"]
        self.assertEqual(s["status"], "validated")
        self.assertEqual(s["rounds"][0], dict(samples=32, amounts=list(range(4, 21))))
        self.assertIn(s["reference_to"], s["fixed_to"])
        self.assertIn(s["candidate_to"], s["rounds"][-1]["amounts"])
        actor = result["position"]["seats"][0]
        self.assertEqual((actor["bet"], actor["stack"]), (1, 19))
        rows = result["actions"]
        self.assertEqual([(a["action"], a["to"]) for a in rows if a["action"] == "all_in"],
                         [("all_in", 0)])
        totals = {r["to"] for r in rows if r["action"] == "raise_to"}
        self.assertTrue(set(q["include_to"][:-1]) <= totals)
        self.assertNotIn(20, totals)
        self.assertTrue({s["candidate_to"], s["reference_to"]} <= totals | {20})

    def test_search_without_validation_preserves_review(self):
        client = Client(self.url)
        q = prepare_replay(example(), 12, optimize_sizes=True, seed=7,
                           max_samples=127, budget_ms=2000)["request"]
        regular = client.review(dict(q, optimize_sizes=False))
        self.assertNotIn("sizing", regular)
        result = client.review(q)
        self.assertTrue(result["review_ready"])
        self.assertEqual(result["actions"], regular["actions"])
        self.assertEqual(result["sizing"]["status"], "insufficient_samples")
        self.assertEqual(result["sizing"]["rounds"], [])
        for field in ("candidate_to", "reference_to"):
            self.assertIsNone(result["sizing"][field])

        # BTN/SB has just enough to call, only a short raise, or exactly
        # one full raise total. None offers a choice between raise sizes.
        for stack in (2, 3, 4):
            with self.subTest(stack=stack):
                query = dict(stacks=[stack, 100], button=0, viewer=0, sb=1, bb=2, ante=0,
                             rake_bps=0, rake_cap=0, hole=["As", "Kd"], board=[], history=[],
                             seed=17, max_samples=128, budget_ms=2000, optimize_sizes=True)
                r = client.review(query)
                self.assertTrue(r["review_ready"])
                s = r["sizing"]
                self.assertEqual(s["status"], "no_choice")
                self.assertIsNone(s["candidate_to"])
                self.assertIsNone(s["reference_to"])
                self.assertEqual(s["rounds"], [])
                if stack < 4:
                    self.assertEqual((s["min_to"], s["max_to"], s["fixed_to"]), (None, None, []))
                else:
                    self.assertEqual((s["min_to"], s["max_to"]), (4, 4))
                self.assertEqual(any(a["action"] == "all_in" for a in r["actions"]), stack > 2)

    def test_real_side_pots_and_short_calls(self):
        clients = [Client(self.url) for _ in range(4)]
        room = clients[0].create(name="First", capacity=4, bots=0, sb=2, bb=5, ante=1,
                                 min_buy_in=5, max_buy_in=500, buy_in=100, rake_bps=300, rake_cap=5)
        for i, buy in enumerate([45, 150, 190], 1):
            clients[i].join(room, f"Player{i}", buy)
        moves = [(0, "start"), (3, 17), (0, "call"), (1, "all_in"), (2, "call"), (3, "call"),
                 (0, "call"), (2, "check"), (3, 33), (0, "all_in"), (2, "call"), (3, "call"),
                 (2, "check"), (3, 17), (2, "call"), (2, "check"), (3, 55), (2, "all_in")]
        for seat, value in moves:
            c = clients[seat]
            request = dict(action="raise_to", to=value) if type(value) is int else dict(action=value)
            c.command(c.state()["seq"], **request)
        count = 0
        for viewer, c in enumerate(clients):
            doc = c.state()
            self.assertEqual(doc["hand"]["street"], "finished")
            for frame, f in enumerate(doc["replay"], 1):
                if f["actor"] != viewer:
                    continue
                packet = prepare_replay(doc, frame, seed=7, budget_ms=1000, max_samples=12)
                q = packet["request"]
                self.assertFalse(packet["assumed_rake"])
                self.assertEqual((q["rake_bps"], q["rake_cap"]), (300, 5))
                self.assertEqual(q["stacks"], [100, 45, 150, 190])
                result = c.review(q)
                pos = result["position"]
                for key in ("board", "pot", "actor", "street", "legal"):
                    self.assertEqual(pos[key], f[key])
                self.assertEqual(pos["seats"], [{k: s[k] for k in ("stack", "paid", "bet", "state")}
                                                for s in f["seats"]])
                k = len(q["history"])
                if k in (2, 8):
                    to = 44 if k == 2 else 55
                    self.assertEqual(packet["original"], dict(action="raise_to", to=to))
                    self.assertEqual(q["include_to"], [to])
                    self.assertTrue(any(a["action"] == "all_in" and not a["to"] for a in result["actions"]))
                if k == 16:
                    self.assertEqual(packet["original"], dict(action="call", to=0))
                    self.assertEqual(pos["legal"]["call_add"], 33)
                    self.assertNotIn("include_to", q)
                count += 1
        self.assertEqual(count, 17)


if __name__ == "__main__":
    unittest.main()
