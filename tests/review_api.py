"""Short offline-review acceptance test against a fresh loopback PokerLab.

Install the Python SDK dependencies, then run python -B tests/review_api.py.
POKERLAB_BIN can point to a non-default server build.
"""
import http.client
import json
import math
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import threading
import unittest
from urllib.parse import urlsplit

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "sdk"))
from pokerlab import ApiError, Client


def move(seat, action, to=0, street="preflop"):
    return dict(seat=seat, action=action, to=to, street=street)


def query(**updates):
    config = dict(stacks=[100, 130], button=0, sb=2, bb=5, ante=0, rake_bps=500,
                  rake_cap=6, viewer=0, hole=["As", "Ks"], board=[], history=[],
                  max_samples=16, budget_ms=1500, seed=10538)
    return dict(config, **updates)


def public_position(frame):
    result = {k: frame[k] for k in ("actor", "board", "legal", "pot", "street")}
    result["seats"] = [{k: seat[k] for k in ("stack", "bet", "paid", "state")}
                       for seat in frame["seats"]]
    return result


def prefix(frames, index):
    """Use only visible fields through this actor's decision, never its answer."""
    deal, frame = frames[0], frames[index]
    actor = frame["actor"]
    history = []
    for previous in frames[1:index + 1]:
        for event in previous["events"]:
            name = event["kind"]
            if name in ("raise", "bet"):
                history.append(move(event["seat"], "raise_to", event["to"], event["street"]))
            elif name in ("call", "check", "fold"):
                history.append(move(event["seat"], name, street=event["street"]))
    return query(**{k: deal[k] for k in ("button", "sb", "bb", "ante", "rake_bps", "rake_cap")},
                 stacks=[s["stack"] + s["paid"] for s in deal["seats"]],
                 viewer=actor, hole=frame["seats"][actor]["cards"], board=frame["board"],
                 history=history, max_samples=8)


def by_action(result):
    return {(row["action"], row["to"]): row for row in result["actions"]}


class ReviewAPI(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        binary = os.getenv("POKERLAB_BIN", ROOT / "target/release" /
                           ("pokerlab.exe" if os.name == "nt" else "pokerlab"))
        work = tempfile.TemporaryDirectory()
        cls.addClassCleanup(work.cleanup)
        child = subprocess.Popen(
            [str(Path(binary).resolve()), "--bind", "127.0.0.1:0"],
            cwd=work.name, env={k: v for k, v in os.environ.items() if not k.startswith("POKERLAB_")},
            stdout=subprocess.PIPE, text=True,
        )
        cls.addClassCleanup(child.stdout.close)
        cls.addClassCleanup(child.wait, timeout=5)
        cls.addClassCleanup(child.terminate)
        # Bound even the initial readline in case the server fails to start.
        guard = threading.Timer(60, child.kill)
        guard.daemon = True
        guard.start()
        cls.addClassCleanup(guard.cancel)
        cls.url = child.stdout.readline().split()[1]
        parsed = urlsplit(cls.url)
        if parsed.scheme != "http" or parsed.hostname != "127.0.0.1" or not parsed.port:
            raise AssertionError("Expected an ephemeral loopback server")
        cls.port = parsed.port
        cls.sdk = Client(cls.url, timeout=5)  # No room, ticket or login on the study client.

    def http(self, config, status=200):
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=5)
        try:
            conn.request("POST", "/api/study/review", json.dumps(config),
                         {"Content-Type": "application/json"})
            response = conn.getresponse()
            payload = response.read()
            self.assertIn(response.status, status if isinstance(status, tuple) else (status,), payload[:250])
            if response.status == 200:
                report = json.loads(payload)
                eligible = (config.get("stress", False) and not config["board"]
                            and report["review_ready"] and ("all_in", 0) in by_action(report))
                fields = {"jam_check", "jam_check_error"}.intersection(report)
                self.assertEqual(len(fields), int(eligible))
                if "jam_check_error" in report:
                    self.assertIsInstance(report["jam_check_error"], str)
                    self.assertTrue(report["jam_check_error"].strip())
                    self.assertTrue(report["actions"])
                if not config.get("explain", False):
                    self.assertNotIn("explanation", report)
                return report
            self.assertNotIn(b'"actions":', payload)
        finally:
            conn.close()

    def check_report(self, config, report):
        self.assertEqual(report["method"], "paired_rollout")
        self.assertEqual(report["range_model"], "conditioned_v2")
        evidence = any(m["seat"] != config["viewer"] for m in config["history"])
        self.assertEqual(report["range_basis"], "public_actions" if evidence else "uniform")
        self.assertTrue(report["review_ready"])
        self.assertEqual(report["review_status"], "ready")
        self.assertEqual(report["stop_reason"], "samples")
        self.assertEqual(report["samples"], config["max_samples"])
        self.assertEqual(report["seed"], config["seed"])
        self.assertFalse({"frequencies", "frequency", "strategy", "selected", "ev", "action",
                          "hole", "deck", "payouts", "token", "room"}.intersection(report))
        rows, pos = report["actions"], report["position"]
        self.assertEqual(len(rows), len(by_action(report)))
        legal = pos["legal"]
        hero = pos["seats"][pos["actor"]]
        expected = {"check"} if legal["check"] else {"fold", "call"}
        if legal["all_in"] and hero["stack"] > legal["call_add"]:
            expected.add("all_in")
        self.assertEqual({r["action"] for r in rows if r["action"] != "raise_to"}, expected)
        for i, row in enumerate(rows):
            self.assertEqual(set(row), {"action", "to", "ev", "se", "difference_se", "difference_loo"})
            self.assertTrue(math.isfinite(row["ev"]) and math.isfinite(row["se"]) and row["se"] >= 0)
            if row["action"] == "raise_to":
                self.assertTrue(legal["min_raise_to"] <= row["to"] < legal["max_raise_to"])
            else:
                self.assertEqual(row["to"], 0)
            if row["action"] == "fold":
                self.assertEqual((row["ev"], row["se"]), (0, 0))
            self.assertEqual(len(row["difference_se"]), len(rows))
            self.assertEqual(len(row["difference_loo"]), len(rows))
            self.assertEqual(row["difference_se"][i], 0)
            self.assertEqual(row["difference_loo"][i], [0, 0])
            for j, other in enumerate(rows):
                se = row["difference_se"][j]
                self.assertTrue(math.isfinite(se) and se >= 0)
                self.assertEqual(se, other["difference_se"][i])
                lo, hi = row["difference_loo"][j]
                self.assertEqual([-hi, -lo], other["difference_loo"][i])
                self.assertTrue(lo - 1e-8 <= row["ev"] - other["ev"] <= hi + 1e-8)

    def room(self, stacks):
        users = [Client(self.url, timeout=5) for _ in stacks]
        host = users[0]
        room = host.create(name="P0", capacity=len(users), bots=0, sb=3, bb=7, ante=2,
                           rake_bps=450, rake_cap=9, min_buy_in=7, max_buy_in=500, buy_in=stacks[0])
        for i, user in enumerate(users[1:], 1):
            user.join(room, f"P{i}", stacks[i])
        return users, host.command(host.state()["seq"], "start")

    def review_frame(self, users, state, before, targets=()):
        actor = before["actor"]
        frames = users[before["seats"][actor]["roster_index"]].state()["replay"]
        # Match the live actor and exact seats. The pot and street alone
        # could select the wrong decision during a check/check sequence.
        [index] = [i for i, f in enumerate(frames)
                   if f["actor"] == actor and f["street"] == before["street"]
                   and f["board"] == before["board"] and f["seats"] == before["seats"]]
        self.assertIsNone(state["hand"]["actor"])
        self.assertEqual(public_position(frames[index]), public_position(before))
        cfg = prefix(frames, index)
        cfg["include_to"] = list(targets)
        result = self.sdk.review(cfg)
        self.check_report(cfg, result)
        self.assertEqual(result["position"], public_position(before))
        return cfg, result

    def test_real_rooms_two_through_nine_all_streets(self):
        for n in range(2, 10):
            with self.subTest(seats=n):
                stacks = [183 + 11 * i for i in range(n)]
                users, state = self.room(stacks)
                recorded = {}
                sizes = dict(preflop=19, flop=11, turn=0, river=23)
                for _ in range(n * 4):
                    actor = state["hand"]["actor"]
                    own = users[actor].state()["hand"]
                    street = own["street"]
                    if street not in recorded:
                        recorded[street] = own
                        size = sizes[street]
                    else:
                        size = 0
                    action = "raise_to" if size else "check" if own["legal"]["check"] else "call"
                    state = users[actor].command(state["seq"], action, to=size)
                self.assertEqual(set(recorded), set(sizes))
                self.assertEqual(state["hand"]["rake"], min(9, 55 * n * 450 // 10000))
                for street, before in recorded.items():
                    size = sizes[street]
                    targets = [size] if size else []
                    cfg, result = self.review_frame(users, state, before, targets)
                    self.assertEqual(cfg["stacks"], stacks)
                    self.assertIn(("raise_to" if size else "check", size), by_action(result))

    def test_real_short_call_underraise_and_two_side_pots(self):
        users, state = self.room([13, 21, 42, 131])
        decisions = []
        for actor, action, to in [(3, "raise_to", 19), (0, "call", 0), (1, "call", 0),
                                  (2, "call", 0), (2, "check", 0), (3, "raise_to", 14),
                                  (2, "all_in", 0), (3, "call", 0)]:
            self.assertEqual(state["hand"]["actor"], actor)
            decisions.append(users[actor].state()["hand"])
            state = users[actor].command(state["seq"], action, to=to)
        settled = state["hand"]
        self.assertEqual((settled["pot"], settled["rake"], sum(settled["payouts"])), (118, 5, 113))
        self.assertEqual({e["pot_index"] for e in settled["events"] if e["kind"] == "payout"}, {0, 1, 2})
        cfg, short = self.review_frame(users, state, decisions[1])
        self.assertEqual(short["position"]["legal"]["call_add"], 11)
        self.assertEqual(set(by_action(short)), {("fold", 0), ("call", 0)})
        self.http(dict(cfg, include_to=[11]), 422)  # An all-in call is not a raise.
        cfg, jam = self.review_frame(users, state, decisions[6], [21])
        self.assertIsNone(jam["position"]["legal"]["min_raise_to"])
        self.assertEqual(set(by_action(jam)), {("fold", 0), ("call", 0), ("all_in", 0)})
        self.http(dict(cfg, include_to=[20]), 422)
        cfg, facing = self.review_frame(users, state, decisions[7])
        self.assertEqual(cfg["history"][-1], move(2, "raise_to", 21, "flop"))
        cfg["history"][-1] = move(2, "all_in", street="flop")
        alias = self.http(cfg)
        self.assertEqual(alias["actions"], facing["actions"])
        self.assertEqual(alias["position"], facing["position"])

    def test_hand_calculated_royal_side_pots_refund_and_odd_chip(self):
        # At this river the viewer has an unbeatable royal flush. No random
        # opponent assignment can change the call EV. Fold is worth zero at
        # the decision, regardless of investments on earlier streets.
        board = ["Qs", "Js", "Ts", "2h", "3c"]
        line = [move(0, "all_in"), move(1, "call"), move(2, "call")]
        line += [move(i, "check", street=s) for s in ("flop", "turn") for i in (1, 2)]
        line += [move(1, "raise_to", 40, "river")]
        side = query(stacks=[20, 60, 100], viewer=2, board=board, history=line)
        # Main pot 60 + side pot 80, one 6-chip cap, 40 still to pay.
        expected = [(side, 94), (dict(side, rake_bps=0, rake_cap=0), 100)]

        line = [move(0, "call"), move(1, "check")]
        line += [move(i, "check", street=s) for s in ("flop", "turn") for i in (1, 0)]
        line += [move(1, "check", street="river"), move(0, "all_in", street="river")]
        short = query(stacks=[100, 30], viewer=1, board=board, history=line)
        # The bet is 95 but only 25 is callable. Return 70, rake 3 on 60.
        # When the royal is on the board, BB gets the odd chip left of BTN.
        tie = dict(short, board=["As", "Ks", "Qs", "Js", "Ts"], hole=["2h", "3c"])
        expected += [(short, 57 - 25), (tie, 29 - 25)]
        for cfg, value in expected:
            with self.subTest(call_ev=value):
                result = self.http(cfg)
                self.check_report(cfg, result)
                rows = by_action(result)
                self.assertEqual(set(rows), {("fold", 0), ("call", 0)})
                call = rows["call", 0]
                fold_index = result["actions"].index(rows["fold", 0])
                self.assertEqual((call["ev"], call["se"]), (value, 0))
                self.assertEqual(call["difference_loo"][fold_index], [value, value])
                self.assertEqual(call["difference_se"][fold_index], 0)

    def test_weighted_history_changes_outcomes_and_new_sizes_preserve_pairs(self):
        folded = query(stacks=[100] * 4, viewer=1, board=["8c", "5s", "Th"],
                       history=[move(3, "raise_to", 17), move(0, "fold"),
                                move(1, "call"), move(2, "fold")])
        result = self.http(folded)
        self.check_report(folded, result)
        self.assertEqual(result["position"]["pot"], 39)  # Includes the folded big blind.
        self.assertEqual([s["state"] for s in result["position"]["seats"]],
                         ["folded", "active", "folded", "active"])

        # Both lines reach exactly the same pot, stacks and flop. What
        # differs is the button's evidence, an open versus a limp-call.
        flop = query(viewer=1, board=["8c", "5s", "Th"], max_samples=64,
                     history=[move(0, "raise_to", 20), move(1, "call")])
        limp = dict(flop, history=[move(0, "call"), move(1, "raise_to", 20), move(0, "call")])
        base, changed = self.http(flop), self.sdk.review(limp)
        self.check_report(flop, base)
        self.check_report(limp, changed)
        self.assertEqual(base["position"], changed["position"])
        self.assertNotEqual(by_action(base)["check", 0]["ev"], by_action(changed)["check", 0]["ev"])
        self.assertTrue(any(r["se"] > 0 for r in base["actions"]))

        # Deliberately include repeats and the exact jam. No duplicate
        # all-in row. Old EVs and their paired error matrices are unchanged.
        extras = [17, 31, 37, 54, 59, 71]
        self.assertGreater(len(set(extras) - {to for _, to in by_action(base)}), 0)
        enriched = dict(flop, include_to=extras + [17, 110])
        updated = self.sdk.review(enriched)
        self.check_report(enriched, updated)
        self.assertEqual(updated["position"], base["position"])
        self.assertEqual(set(by_action(updated)), set(by_action(base)) | {("raise_to", v) for v in extras})
        self.assertIn(("all_in", 0), by_action(updated))
        indexes = {key: i for i, key in enumerate(by_action(updated))}
        for key, row in by_action(base).items():
            other = by_action(updated)[key]
            for field in ("ev", "se"):
                self.assertEqual(row[field], other[field])
            for field in ("difference_se", "difference_loo"):
                self.assertEqual(row[field], [other[field][indexes[k]] for k in by_action(base)])
        repeated = self.http(enriched)
        self.assertEqual(updated["actions"], repeated["actions"])

    def stress_report(self, cfg):
        report = self.http(cfg)
        self.check_report(cfg, report)
        self.assertIn("jam_check", report, report.get("jam_check_error"))
        jam = report["jam_check"]
        self.assertEqual(jam["method"], "prefix_jam_self_play")
        self.assertEqual((jam["seed"], jam["samples"]), (cfg["seed"], cfg["max_samples"]))
        pos = report["position"]
        hero = pos["seats"][cfg["viewer"]]
        self.assertEqual(jam["to"], hero["bet"] + hero["stack"])
        self.assertTrue(math.isfinite(jam["ev"]) and math.isfinite(jam["se"]) and jam["se"] >= 0)
        if pos["legal"]["check"]:
            self.assertTrue(math.isfinite(jam["check_ev"]))
            self.assertNotIn("fold_ev", jam)
        else:
            self.assertEqual(jam["fold_ev"], 0)
            self.assertNotIn("check_ev", jam)
        if cfg.get("explain"):
            index = next(i for i, row in enumerate(report["actions"]) if row["action"] == "all_in")
            branches = report["explanation"]["responses"][index]["branches"]
            folds = next(b["count"] for b in branches if b["response"] == "fold")
            self.assertEqual(jam["base_all_fold_frequency"], folds / report["samples"])
        return report

    def test_stress_matches_preflop_drill_and_preserves_baseline(self):
        cfg = query(viewer=1, history=[move(0, "call")], rake_bps=0, rake_cap=0,
                    max_samples=128, budget_ms=2000)
        drill = self.sdk.preflop_drill(dict(
            players=2, stacks=cfg["stacks"], sb=cfg["sb"], bb=cfg["bb"], hero="AsKs",
            history=[dict(action="call")], answer=dict(action="raise_to", to=17),
            max_samples=cfg["max_samples"], seed=cfg["seed"], budget_ms=cfg["budget_ms"], stress=True))
        cfg["include_to"] = [m["to"] for m in drill["choices"] if m["action"] == "raise_to"]
        baseline = self.http(cfg)
        self.assertEqual(self.http(dict(cfg, stress=False))["actions"], baseline["actions"])
        checked = self.stress_report(dict(cfg, stress=True, explain=False))
        self.assertEqual(checked["actions"], baseline["actions"])
        self.assertEqual(checked["position"], drill["position"])
        self.assertEqual(checked["jam_check"], drill["jam_check"])
        self.assertEqual(checked["jam_check"]["training"], "full_hu_cfr_plus")
        self.assertIn("check_ev", checked["jam_check"])
        self.assertNotIn("sizing", checked)
        # The internal all-fold count must still refer to the matching row
        # when size search inserts extra actions and explanations are public.
        both = self.stress_report(dict(cfg, stress=True, explain=True, optimize_sizes=True))
        self.assertEqual(both["sizing"]["status"], "validated")

    def test_stress_rotated_button_prior_all_in_and_short_raise(self):
        # Seat 3 has paid 1 ante and jammed to 9. Seat 1 folded. Only seat 2
        # can still respond, and its remaining 93 chips cap the price.
        cfg = query(stacks=[125, 40, 100, 10], button=2, viewer=0, sb=1, bb=2, ante=1,
                    history=[move(1, "fold"), move(2, "raise_to", 6), move(3, "all_in")],
                    stress=True, explain=True)
        jam = self.stress_report(cfg)["jam_check"]
        self.assertEqual(jam["to"], 124)
        self.assertEqual([(r["seat"], r["call_add"]) for r in jam["responses"]], [(2, 93)])
        self.assertEqual((jam["uncontested_frequency"], jam["showdown_frequency"]), (0, 1))

        # A short all-in raise is legal even without a full raise interval.
        short = query(stacks=[100, 9, 100], sb=1, bb=2, viewer=1,
                      history=[move(0, "raise_to", 6)], stress=True)
        report = self.stress_report(short)
        self.assertIsNone(report["position"]["legal"]["min_raise_to"])
        rows = report["jam_check"]["responses"]
        self.assertEqual([(r["seat"], r["call_add"]) for r in rows], [(2, 7), (0, 3)])

    def test_stress_odd_raked_heads_up_uses_sampled_training(self):
        # A called jam pays 40 minus one chip of rake. Splitting 39 must
        # respect the button, so the even-payout HU shortcut cannot apply.
        cfg = query(stacks=[20, 20], button=1, viewer=1, sb=1, bb=2,
                    rake_bps=250, rake_cap=1, stress=True)
        jam = self.stress_report(cfg)["jam_check"]
        self.assertEqual(jam["training"], "sampled")
        self.assertGreater(jam["train_samples"], 0)
        self.assertEqual(jam["train_iterations"], 0)
        self.assertEqual([(r["seat"], r["call_add"]) for r in jam["responses"]], [(0, 18)])

    def test_stress_excludes_postflop_short_call_and_closed_betting(self):
        flop = query(viewer=1, history=[move(0, "call"), move(1, "check")],
                     board=["3c", "5s", "Th"], stress=True)
        result = self.http(flop)
        self.check_report(flop, result)
        self.assertIn(("all_in", 0), by_action(result))
        short = query(stacks=[100, 9], viewer=1, sb=1, bb=2, history=[move(0, "all_in")], stress=True)
        closed = query(stacks=[100, 9, 100], sb=1, bb=2, stress=True,
                       history=[move(0, "raise_to", 6), move(1, "all_in"), move(2, "call")])
        for cfg in (short, closed):
            with self.subTest(stacks=cfg["stacks"]):
                result = self.http(cfg)
                self.check_report(cfg, result)
                self.assertEqual(set(by_action(result)), {("call", 0), ("fold", 0)})
        unfinished = self.http(query(max_samples=7, stress=True))
        self.assertFalse(unfinished["review_ready"])
        self.assertEqual(unfinished["actions"], [])

    def test_insufficient_samples_withhold_all_estimates(self):
        for n in (1, 7):
            report = self.sdk.review(query(max_samples=n))
            self.assertEqual(report["samples"], n)
            self.assertFalse(report["review_ready"])
            self.assertEqual(report["review_status"], "insufficient_samples")
            self.assertEqual(report["actions"], [])
            self.assertFalse({"selected", "action", "frequency", "ev", "strategy"}.intersection(report))
        enough = query(max_samples=8)
        self.check_report(enough, self.sdk.review(enough))

    def test_rejects_private_or_future_inputs_and_illegal_lines(self):
        cfg = query(viewer=1, history=[move(0, "call"), move(1, "check")], board=["3c", "5s", "Th"])
        self.check_report(cfg, self.http(cfg))
        # A trailing element after a fixed-size hole pair can fail at the
        # JSON parser (400) before reaching semantic validation (422).
        self.http(dict(cfg, hole=["As", "Qh", "Js"]), (400, 422))
        cases = [
            dict(opponent_hole=["Ad", "Ac"]), dict(deck=["7h"]), dict(runout=["Qd", "2s"]),
            dict(room="ROOM"), dict(token="fake"), dict(payouts=[90, 0]), dict(original="call"),
            dict(history=[dict(move(0, "call"), cards=["Ad", "Ac"]), move(1, "check")]),
            dict(history=[dict(move(0, "call"), river="2s"), move(1, "check")]),
            dict(board=cfg["board"] + ["Qd"]), dict(board=cfg["board"] + ["Qd", "2s"]),
            dict(board=[]), dict(board=["2c", "2h"]), dict(board=["As", "5h", "6h"]),
            dict(board=["2c", "2c", "2h"]), dict(board=["1s", "Js", "Kh"]),
            dict(hole=["As", "As"]), dict(hole=["Xx", "3d"]),
            dict(stacks=[100]), dict(stacks=[100] * 10), dict(stacks=[100, 0]),
            dict(viewer=0), dict(viewer=2), dict(button=2), dict(sb=6), dict(bb=0),
            dict(rake_bps=10001), dict(rake_cap=0), dict(ante=1_000_000_001),
            dict(history=[move(0, "call"), move(1, "check", street="flop")]),
            dict(history=[move(1, "call"), move(0, "check")]),
            dict(history=[move(0, "call", 3), move(1, "check")]),
            dict(history=[move(0, "raise_to", 9), move(1, "call")]),
            dict(history=[move(0, "small_blind"), move(1, "check")]),
            dict(history=[move(0, "fold"), move(1, "check")]),
            dict(history=[move(0, "call")] * 257),
            dict(seed=2**53), dict(seed=-1), dict(max_samples=0), dict(max_samples=10001),
            dict(budget_ms=0), dict(budget_ms=2001), dict(include_to=[5] * 9),
            dict(stress=None), dict(stress=1), dict(stress="true"),
            dict(include_to=[5, 4]), dict(include_to=[126]), dict(include_to=[True]),
        ]
        for changes in cases:
            with self.subTest(changes=changes):
                self.http(dict(cfg, **changes), 422)
        with self.assertRaises(ApiError) as error:
            self.sdk.review(dict(cfg, viewer=0))
        self.assertEqual(error.exception.status, 422)


if __name__ == "__main__":
    unittest.main(verbosity=2)
