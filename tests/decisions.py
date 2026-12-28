"""Private training decisions, sampled models and exact root matching."""
import concurrent.futures
import json
from pathlib import Path
import time
import unittest
import urllib.error
import urllib.request

import rooms


class Decisions(rooms.Rooms):
    test_bot = test_river = test_room = None

    def test_published_contract(self):
        spec = self.api("openapi.json")
        source = Path(__file__).resolve().parents[1] / "apps/arena-server/openapi.json"
        self.assertEqual(spec, json.loads(source.read_text(encoding="utf-8")))
        self.assertEqual(spec["info"]["version"], self.api("health")["version"])
        self.assertEqual(spec["servers"][0]["url"], "/api")
        operations = [method["operationId"] for path in spec["paths"].values()
                      for method in path.values()]
        self.assertEqual(len(set(operations)), len(operations))

    def table(self, n=2, rake=False):
        config = dict(name="A", capacity=n, bots=0, sb=2, bb=5, min_buy_in=20,
                      max_buy_in=800, buy_in=500)
        if rake:
            config.update(rake_bps=500, rake_cap=15)
        h = self.api("create", config)
        seats = [h] + [self.api("join", dict(name=str(i), room=h["room"], buy_in=500-10*i))
                       for i in range(1, n)]
        return seats, self.send(h, "start")

    def river(self, n=2, rake=False):
        seats, state = self.table(n, rake)
        while state["hand"]["street"] != "river":
            h = state["hand"]
            who = seats[h["actor"]]
            legal = self.state(who)["hand"]["legal"]
            state = self.send(who, "check" if legal["check"] else "call", seq=state["seq"])
        who = seats[state["hand"]["actor"]]
        return who, self.state(who)

    def result(self, cfg):
        job = self.api("jobs", cfg, status=202)["id"]
        until = time.monotonic() + 20
        while time.monotonic() < until:
            v = self.api("jobs/"+job)
            if v["status"] == "done":
                return job, v["result"]
            self.assertNotEqual(v["status"], "error", v)
            time.sleep(.01)
        self.fail("solve did not complete")

    @staticmethod
    def config(state):
        h = state["hand"]
        s = h["seats"]
        hand = s[h["actor"]]["cards"]
        unseen = [r+c for r in "23456789TJQKA" for c in "cdhs"
                  if r+c not in h["board"] + hand]
        oop = "".join(reversed(hand))
        return dict(board=h["board"], oop=[oop], ip=["".join(unseen[:2])], pot=h["pot"],
                    stack=min(p["stack"] for p in s), min_bet=state["bb"], bets=[100],
                    iterations=50, algorithm="dcfr",
                    locks=[dict(node=0, combo=oop, strategy=[0, 1])])

    def test_buy_in(self):
        b = dict(sb=2, bb=5, min_buy_in=100, max_buy_in=1000, buy_in=450)
        self.assertEqual(self.api("buy-ins/check", b)["depth_bb"], 90)
        for amount, expected in ((99,False),(100,True),(1000,True),(1001,False)):
            self.assertEqual(self.api("buy-ins/check", dict(b,buy_in=amount))["allowed"], expected)
        self.api("buy-ins/check", dict(b, bb=0), status=422)

    def test_auth_before_and_after_search(self):
        seats, state = self.table()
        who, other = seats
        q = dict(seq=state["seq"],decision_id="first",budget_ms=250,max_samples=24)
        self.api("decisions", q, other, 409)
        self.api("decisions", q, dict(who,token="wrong"), 401)
        self.api("decisions", dict(q,seq=q["seq"]-1), who, 409)
        self.api("decisions", dict(q,budget_ms=0), who, 422)
        self.api("decisions", dict(q,max_samples=0), who, 422)
        self.api("decisions", q, who)
        self.api("decisions", q, other, 409)
        self.api("decisions", dict(q, max_samples=25), who, 409)
        apply = dict(seq=q["seq"], decision_id=q["decision_id"])
        self.api("decisions/apply", apply, other, 409)
        self.send(who,"call")
        self.api("decisions/apply", apply, who, 409)
        self.api("decisions", q, who, 409)

    def test_idempotent_race(self):
        seats, state = self.table()
        q = dict(seq=state["seq"],decision_id="race",budget_ms=1000,max_samples=128)
        def read(_):
            return self.api("decisions",q,seats[0])
        with concurrent.futures.ThreadPoolExecutor(8) as pool:
            views = list(pool.map(read, range(16)))
        self.assertTrue(all(r == views[0] for r in views))
        self.assertEqual(self.state(seats[0])["seq"], q["seq"])
        apply = dict(seq=q["seq"], decision_id=q["decision_id"])
        result = self.api("decisions/apply",apply,seats[0])
        self.assertEqual(result["seq"],q["seq"]+1)
        self.api("decisions/apply",apply,seats[0],409)

    def test_many_seats(self):
        for n in (2,3,6,9):
            seats,state=self.table(n)
            who=seats[state["hand"]["actor"]]
            q=dict(seq=state["seq"],decision_id="try",budget_ms=1000,max_samples=24)
            answer=self.api("decisions",q,who)
            self.assertEqual(answer["source"],"rollout")
            self.assertEqual(answer["samples"],24)
            self.assertAlmostEqual(sum(r["frequency"] for r in answer["actions"]),1.)
            self.assertFalse({"cards","token","seats"}.intersection(answer))
            self.assertEqual(answer["actions"][answer["selected"]]["action"],answer["action"])
            self.assertTrue(all(r["visits"]==24 and r["se"]>=0 for r in answer["actions"]))
            baseline=self.api("decisions",dict(q,decision_id="low",max_samples=1),who)
            self.assertTrue(baseline["fallback"])
            self.assertEqual(baseline["source"],"baseline")

    def test_exact_raise_compared_before_play(self):
        (actor, other), state = self.table()
        q = dict(seq=state["seq"], decision_id="compare", budget_ms=1000,
                 max_samples=32, include_to=73, use_book=True)
        self.api("decisions", q, other, 409)
        answer = self.api("decisions", q, actor)
        self.assertEqual(self.api("decisions", q, actor), answer)
        self.api("decisions", dict(q, include_to=74), actor, 409)
        self.assertEqual(self.state(actor)["hand"], state["hand"])
        row, = [r for r in answer["actions"] if r["action"] == "raise_to" and r["to"] == 73]
        self.assertEqual(answer["samples"], 32)
        self.assertTrue(all(r["visits"] == answer["samples"] for r in answer["actions"]))
        self.assertGreaterEqual(row["se"], 0)
        self.assertGreaterEqual(row["paired_se"], 0)
        self.assertEqual(answer["range_model"], "legacy_v1")
        self.api("decisions", dict(q, conditioned=True), actor, 409)
        self.api("decisions", dict(seq=q["seq"], decision_id="bad", conditioned=True, job="a"*32), actor, 409)
        fitted = self.api("decisions", dict(q, conditioned=True, decision_id="fit"), actor)
        self.assertEqual(fitted["range_model"], "conditioned_v1")
        v2 = dict(q, decision_id="v2", range_model="conditioned_v2")
        updated = self.api("decisions", v2, actor)
        self.assertEqual(updated["range_model"], "conditioned_v2")
        v3 = self.api("decisions", dict(q, decision_id="v3", range_model="conditioned_v3"), actor)
        self.assertEqual(v3["range_model"], "conditioned_v3")
        self.assertEqual(v3["samples"], 32)
        self.assertEqual(len([a for a in v3["actions"] if a["to"] == 73]), 1)
        self.assertEqual(updated, self.api("decisions", v2, actor))
        self.api("decisions", dict(v2, range_model="conditioned_v1"), actor, 409)
        self.api("decisions", dict(v2, conditioned=True), actor, 409)
        self.api("decisions", dict(seq=q["seq"], decision_id="bad_v2", range_model="legacy_v1", job="a"*32), actor, 409)
        for reply in (answer, fitted, updated, v3):
            for i, a in enumerate(reply["actions"]):
                self.assertEqual(a["difference_se"][i], 0)
                for j, b in enumerate(reply["actions"]):
                    self.assertEqual(a["difference_se"][j], b["difference_se"][i])
                    self.assertLessEqual(a["difference_se"][j], a["se"] + b["se"] + 1e-8)
                    self.assertGreaterEqual(a["difference_se"][j], abs(a["se"] - b["se"]) - 1e-8)
        self.assertGreaterEqual(row["ev"], -state["hand"]["seats"][0]["stack"])
        self.assertAlmostEqual(sum(r["frequency"] for r in answer["actions"]), 1.)
        self.assertIn("book_action", answer)
        # The review did not force a recommendation. The player can submit
        # the original wager at the unchanged version.
        played = self.send(actor, "raise_to", to=73, seq=q["seq"])
        self.assertEqual(played["hand"]["events"][-1]["to"], 73)
        self.api("decisions", q, actor, 409)

    def test_exact_raise_validation_and_all_in(self):
        (actor, other), state = self.table()
        q = dict(seq=state["seq"], decision_id="size", budget_ms=1000, max_samples=16)
        for target in [1, 5, 9, 501]:
            self.api("decisions", dict(q, include_to=target), actor, 409)
        invalid = [dict(include_to=target) for target in [0, -1, None, True, "73", 73.25]]
        for fields in invalid + [dict(conditioned="true"), dict(conditioned=1),
                                 dict(range_model=None), dict(range_model="missing"),
                                 dict(range_model={"conditioned_v2": None}), dict(range_model=2)]:
            # The JSON extractor rejects malformed fields before dispatch.
            request = urllib.request.Request(
                self.url + "/api/decisions", json.dumps(dict(q, **fields)).encode(),
                headers={"Content-Type": "application/json", "X-Room": actor["room"],
                         "X-Token": actor["token"]})
            with self.assertRaises(urllib.error.HTTPError) as e:
                self.transport.open(request, timeout=5)
            with e.exception as response:
                self.assertEqual(response.code, 422, fields)
        self.api("decisions", dict(q, include_to=73, job="a"*32), actor, 409)
        answer = self.api("decisions", dict(q, include_to=500), actor)
        self.assertEqual([r["to"] for r in answer["actions"] if r["action"] == "all_in"], [0])
        self.assertFalse(any(r["to"] == 500 for r in answer["actions"]))
        jam = self.send(actor, "all_in")
        self.api("decisions", dict(q, seq=jam["seq"], include_to=490), other, 409)

    def test_postflop_opening_bet_and_duplicate(self):
        actor, state = self.river()
        self.api("decisions", dict(seq=state["seq"], decision_id="late", range_model="conditioned_v3"), actor, 409)
        for size in [5, 37]:
            q = dict(seq=state["seq"], decision_id=f"bet_{size}", budget_ms=1000,
                     max_samples=16, include_to=size)
            answer = self.api("decisions", q, actor)
            matched = [r for r in answer["actions"] if r["action"] == "raise_to" and r["to"] == size]
            self.assertEqual(len(matched), 1)
            self.assertEqual(matched[0]["visits"], 16)
            self.assertGreaterEqual(matched[0]["se"], 0)

    def test_exact_bound_study(self):
        who,state = self.river()
        cfg=self.config(state)
        job,result=self.result(cfg)
        self.assertEqual(result["algorithm"],"dcfr")
        self.assertTrue(result["nodes"][0]["combos"][0]["locked"])
        q=dict(seq=state["seq"],decision_id="study",job=job)
        self.api("decisions", dict(q, include_to=state["hand"]["pot"]), who, 409)
        answer=self.api("decisions",q,who)
        self.assertEqual(answer["action"],"raise_to")
        self.assertEqual(answer["to"],state["hand"]["pot"])
        self.assertEqual(answer["source"],"study")
        self.assertEqual(answer["lock_count"],1)
        for change in (dict(pot=11),dict(min_bet=1),dict(stack=321),
                       dict(board=cfg["board"][::-1]),dict(oop=cfg["ip"],ip=cfg["oop"],locks=[])):
            bad,_=self.result(dict(cfg,**change))
            self.api("decisions",dict(q,job=bad,decision_id="miss"),who,409)
        response=self.api("decisions/apply",dict(seq=q["seq"],decision_id="study"),who)
        self.assertEqual(response["hand"]["pot"],2*cfg["pot"])

    def test_refuse_rake_and_multiway(self):
        for n,rake in ((2,True),(3,False)):
            who,state=self.river(n,rake)
            job,_=self.result(self.config(state))
            q=dict(seq=state["seq"],decision_id="study",job=job)
            self.api("decisions",q,who,409)

    def test_locked_suit_remap_and_parallel(self):
        cfg=dict(board=["As","Kd","2h","7s"],oop=["AhAc","3c4c"],ip=["KsKh","QdQh"],
                 pot=100,stack=50,bets=[50],iterations=25,algorithm="dcfr",
                 locks=[dict(node=0,combo="AhAc",strategy=[.125,.875])])
        _,a=self.result(cfg)
        _,b=self.result(dict(cfg,threads=4))
        self.assertAlmostEqual(a["oop_ev"],b["oop_ev"],places=9)
        self.assertAlmostEqual(a["gap"],b["gap"],places=9)
        self.assertEqual(a["nodes"][0]["combos"][0]["strategy"],[.125,.875])
        self.assertEqual(a["nodes"][0]["combos"][0]["combo"],"AhAc")


if __name__ == "__main__":
    unittest.main(verbosity=2)
