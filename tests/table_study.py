"""Play actual server hands. Use the two consenting test seats to build tiny
independent reference trees. No server seed or other seat data in a query."""
import json
import unittest
import urllib.request
import urllib.error

import decisions
import rooms


class TableStudy(rooms.Rooms):
    test_bot = test_room = test_river = None
    table = decisions.Decisions.table
    result = decisions.Decisions.result

    def deal(self, street):
        seats, state = self.table()
        while state["hand"]["street"] != street:
            who = seats[state["hand"]["actor"]]
            choice = "check" if self.state(who)["hand"]["legal"]["check"] else "call"
            state = self.send(who, choice)
        h = state["hand"]
        actor = h["actor"]
        self.oop, self.ip = seats[actor], seats[1-actor]
        self.cards = {p: "".join(self.state(who)["hand"]["seats"][i]["cards"])
                      for p, i, who in (("oop", actor, self.oop), ("ip", 1-actor, self.ip))}
        return dict(board=h["board"], pot=h["pot"], stack=min(s["stack"] for s in h["seats"]),
                    min_bet=state["bb"], bets=[100], raises=[50], max_raises=1,
                    iterations=20, algorithm="dcfr", **{p: [v] for p, v in self.cards.items()})

    def bound(self, who, job, node, paid, unmatched=0):
        before = self.state(who)
        q = dict(seq=before["seq"], jobs=[job])
        path = "decisions/studies"
        self.assertEqual(self.api(path, dict(seq=q["seq"]), who)["studies"], [])
        match, = self.api(path, q, who)["studies"]
        self.assertFalse({"actions", "strategy", "ev", "combo", "cards"}.intersection(match))
        self.assertEqual(match["node"], node["id"])
        self.assertEqual(match["job"], job)
        self.assertEqual(match["pot"] + unmatched, before["hand"]["pot"])
        self.assertEqual(match["unmatched"], unmatched)
        self.assertEqual(match["invested"], paid)
        self.assertEqual(match["actor"], node["actor"])
        query = dict(seq=q["seq"], decision_id="tree", job=job, budget_ms=1000)
        advice = self.api("decisions", query, who)
        self.assertEqual(advice, self.api("decisions", query, who))
        self.assertEqual(advice["source"], "study")
        for k, v in match.items():
            self.assertEqual(advice["study"][k], v)
        row, = node["combos"]
        self.assertEqual(len(advice["actions"]), len(node["actions"]))
        for i, move in enumerate(advice["actions"]):
            self.assertAlmostEqual(move["frequency"], row["strategy"][i])
            self.assertAlmostEqual(move["root_ev"], row["action_ev"][i])
            self.assertAlmostEqual(move["ev"], row["action_ev"][i] + paid)
            if move["action"] == "fold":
                self.assertAlmostEqual(move["ev"], 0)
        self.assertEqual(self.state(who)["hand"], before["hand"])
        return advice

    def test_both_seats_reraise(self):
        cfg = self.deal("river")
        job, tree = self.result(cfg)
        nodes = tree["nodes"]
        root = nodes[0]
        self.bound(self.oop, job, root, 0)
        self.send(self.oop, "check")
        ip = nodes[root["actions"][0]["child"]]
        self.bound(self.ip, job, ip, 0)
        self.send(self.ip, "raise_to", to=10)
        facing = nodes[ip["actions"][1]["child"]]
        self.bound(self.oop, job, facing, 0)
        raise_edge = next(e for e in facing["actions"] if e["label"].startswith("Raise to "))
        self.send(self.oop, "raise_to", to=raise_edge["to"])
        reply = nodes[raise_edge["child"]]
        answer = self.bound(self.ip, job, reply, 10)
        self.assertIn("local_mean_gap_pct", answer["study"])
        self.send(self.ip, "call")
        self.api("decisions/studies", dict(seq=answer["seq"], jobs=[job]), self.ip, 409)

    def test_uncallable_excess(self):
        cfg = self.deal("river")
        job, tree = self.result(dict(cfg, allow_all_in=True))
        nodes = tree["nodes"]
        ip = nodes[nodes[0]["actions"][0]["child"]]
        jam = next(e for e in ip["actions"] if e["to"] == cfg["stack"])
        self.send(self.oop, "check")
        self.send(self.ip, "all_in")
        answer = self.bound(self.oop, job, nodes[jam["child"]], 0, unmatched=10)
        self.assertEqual([a["action"] for a in answer["actions"]], ["fold", "call"])

    def test_deal_to_real_river(self):
        cfg = dict(self.deal("turn"), max_raises=0, raises=[], iterations=4)
        job, tree = self.result(cfg)
        nodes = tree["nodes"]
        bet = nodes[0]["actions"][1]
        self.send(self.oop, "raise_to", to=bet["to"])
        facing = nodes[bet["child"]]
        matched = self.bound(self.ip, job, facing, 0)["study"]
        audit = tree["turn_quality"][str(facing["id"])]
        self.assertAlmostEqual(matched["own_path"], 1)
        self.assertAlmostEqual(matched["local_mean_gap_pct"],
                               50 * (audit["ip_gain"] + audit["oop_gain"]) / facing["pot"])
        self.assertIsNotNone(matched["continuation_shift"])
        state = self.send(self.ip, "call")
        river = state["hand"]["board"][-1]
        call = next(a for a in facing["actions"] if a["label"].startswith("Call "))
        child = next(e["child"] for e in call["runouts"] if e["card"] == river)
        self.bound(self.oop, job, nodes[child], 10)
        self.send(self.oop, "check")
        self.bound(self.ip, job, nodes[nodes[child]["actions"][0]["child"]], 10)

    def test_exact_size_and_zero_reach_only(self):
        cfg = self.deal("river")
        match, _ = self.result(cfg)
        short, _ = self.result(dict(cfg, root_only=True))
        blocked, _ = self.result(dict(cfg, locks=[dict(node=0, combo=cfg["oop"][0], strategy=[1, 0])]))
        wrong, _ = self.result(dict(cfg, bets=[90]))
        seq = self.send(self.oop, "raise_to", to=10)["seq"]
        q = dict(seq=seq, jobs=[short, blocked, wrong, match, match])
        path = "decisions/studies"
        self.api(path, q, self.oop, 409)
        self.api(path, q, dict(self.ip, token="no"), 401)
        for bad in (dict(jobs=[match]*33), dict(jobs=["bad"])):
            self.api(path, dict(q, **bad), self.ip, 422)
        # Serde rejects unknown fields before dispatch. Axum replies in text.
        invalid = urllib.request.Request(self.url + "/api/" + path, data=json.dumps(dict(q, unknown=1)).encode(),
                headers={"X-Room": self.ip["room"], "X-Token": self.ip["token"], "Content-Type": "application/json"})
        with self.assertRaises(urllib.error.HTTPError) as rejected:
            self.transport.open(invalid, timeout=4)
        with rejected.exception as response:
            self.assertEqual(response.code, 422)
        self.api(path, dict(q, seq=seq-1), self.ip, 409)
        one, = self.api(path, q, self.ip)["studies"]
        self.assertEqual(one["job"], match)
        for job in (wrong, short, blocked):
            self.api("decisions", dict(seq=seq, job=job, decision_id="miss"), self.ip, 409)

    def test_timing_and_retry(self):
        (who, other), state = self.table()
        q = dict(seq=state["seq"], decision_id="time", max_samples=24, budget_ms=1000)

        def request(seat, status):
            req = urllib.request.Request(self.url + "/api/decisions", data=json.dumps(q).encode(),
                  headers={"X-Room": seat["room"], "X-Token": seat["token"], "Content-Type": "application/json"})
            try:
                response = self.transport.open(req, timeout=4)
            except urllib.error.HTTPError as e:
                response = e
            with response:
                self.assertEqual(response.status, status)
                header = response.headers.get("Server-Timing")
                entries = dict(part.split(";dur=") for part in header.split(", ")) if header else {}
                return entries, json.load(response)

        self.assertFalse(request(other, 409)[0])
        first, advice = request(who, 200)
        self.assertEqual(list(first), ["acquire", "queue", "search", "validate", "commit", "total"])
        self.assertAlmostEqual(sum(float(t) for k, t in first.items() if k != "total"),
                               float(first["total"]), delta=.05)
        repeat, cached = request(who, 200)
        self.assertEqual(list(repeat), ["acquire", "total"])
        self.assertEqual(advice, cached)


if __name__ == "__main__":
    unittest.main()
