"""Black-box test for the bundled HTTP app, using only Python 3.10+."""
import json
import os
import subprocess
import time
import unittest
import urllib.error
import urllib.request
from pathlib import Path


class Rooms(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.transport = urllib.request.build_opener(urllib.request.ProxyHandler({}))
        if os.environ.get("POKERLAB_URL"):
            cls.url = os.environ["POKERLAB_URL"]
            if not cls.url.startswith("http://127.0.0.1:") or not cls.url.split(":")[-1].isdigit():
                raise ValueError("The external test server must be bound to localhost")
            return
        binary = Path(os.environ.get("POKERLAB_BIN", "target/release/pokerlab" + (".exe" if os.name == "nt" else "")))
        cls.proc = subprocess.Popen([str(binary.resolve()), "--bind", "127.0.0.1:0"], stdout=subprocess.PIPE, text=True)
        cls.addClassCleanup(cls.stop)
        cls.url = cls.proc.stdout.readline().split()[1]

    @classmethod
    def stop(cls):
        cls.proc.terminate()
        cls.proc.wait(timeout=10)
        cls.proc.stdout.close()

    def api(self, path, data=None, auth=None, status=200, method=None):
        headers = {"Content-Type": "application/json"}
        if auth:
            headers.update({"X-Room": auth["room"], "X-Token": auth["token"]})
        payload = json.dumps(data).encode() if data is not None else None
        req = urllib.request.Request(self.url + "/api/" + path, data=payload, headers=headers, method=method)
        try:
            response = self.transport.open(req, timeout=5)
        except urllib.error.HTTPError as e:
            response = e
        with response:
            self.assertEqual(response.status, status)
            return json.load(response)

    def host(self, bots=0):
        return self.api("create", dict(name="Host", capacity=6, bots=bots, sb=2, bb=5,
                                       min_buy_in=100, max_buy_in=1500, buy_in=500))

    def state(self, who):
        return self.api("state", auth=who)

    def send(self, who, action, status=200, **args):
        seq = args.pop("seq") if "seq" in args else self.state(who)["seq"]
        return self.api("command", dict(action=action, seq=seq, **args), who, status)

    def test_room(self):
        host = self.host()
        with self.transport.open(self.url, timeout=5) as response:
            self.assertIn(b"PokerLab", response.read())
        self.api("state", auth=dict(room=host["room"], token="bad"), status=401)
        self.api("join", dict(room=host["room"], name="B", buy_in=90), status=409)
        guest = self.api("join", dict(room=host["room"], name="B", buy_in=250))
        self.send(guest,"start",409)
        self.send(host,"add_bot",kind="tight",buy_in=300)
        self.send(host,"remove_bot",seat=2)
        a = self.send(host,"start")
        b = self.state(guest)
        for view in (a,b):
            me = view["me"]
            self.assertEqual(len(view["hand"]["seats"][me]["cards"]), 2)
            self.assertEqual(view["hand"]["seats"][1-me]["cards"], [])
            for session in (host,guest):
                self.assertNotIn(session["token"], json.dumps(view))
        self.assertEqual(a["hand"]["pot"], 7)
        self.send(guest,"call",409)
        self.send(host,"raise_to",409,to=6)
        self.send(host,"call",seq=a["seq"])
        self.send(host,"call",409,seq=a["seq"])
        for i in range(7):
            state = self.send(guest if i == 0 or i % 2 else host, "check")
        self.assertEqual(state["hand"]["street"],"finished")
        self.assertEqual(len(state["hand"]["board"]),5)
        self.assertEqual(sum(p["stack"] for p in state["players"]),750)
        self.send(guest,"rebuy",buy_in=500)
        self.assertEqual(self.send(host,"start")["hand"]["actor"],1)
        self.send(guest,"fold")
        self.assertEqual(self.state(host)["hand"]["seats"][1]["cards"], [])
        self.send(host,"leave")
        self.assertTrue(self.state(guest)["host"])
        self.send(guest,"leave")
        self.api("state",auth=guest,status=410)

    def test_river(self):
        game = dict(board=["2c", "5d", "8s", "Jh", "Kc"],
                    oop=["AsAd", "7h6h"], ip=["QcQd"], pot=100, bet=50, iterations=10000)
        answer = self.api("solve/river", game)
        self.assertEqual(answer["pairs"], 2)
        self.assertAlmostEqual(answer["oop_ev"], 200/3, delta=1)
        self.assertLess(answer["gap"], 1.0)
        freq = {row["combo"]: row["bet_freq"] for row in answer["oop"]}
        self.assertAlmostEqual(freq["AsAd"], 1, delta=.03)
        self.assertAlmostEqual(freq["7h6h"], 1/3, delta=.03)
        self.assertAlmostEqual(answer["ip"][0]["call_freq"], 2/3, delta=.03)
        self.api("solve/river", dict(game, oop=["2c2s"]), status=422)

    def test_bot(self):
        a = self.host(bots=1)
        running = self.send(a,"start")
        self.assertEqual(running["hand"]["actor"],0)
        self.send(a,"all_in")
        deadline=time.monotonic()+5
        while time.monotonic()<deadline:
            v=self.state(a)
            if v["hand"]["street"]=="finished":
                self.assertEqual(sum(p["stack"] for p in v["players"]),1000)
                return
            time.sleep(.1)
        self.fail("bot timed out")


if __name__ == "__main__":
    unittest.main()
