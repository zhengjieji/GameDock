"""Local account, authorization and crash recovery regression suite."""
from concurrent.futures import ThreadPoolExecutor, as_completed
import http.client
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time
import unittest
import urllib.request
import urllib.error

from websockets.exceptions import ConnectionClosed
from websockets.sync.client import connect


ROOT = Path(__file__).resolve().parents[1]
SHOWDOWN = json.loads((ROOT / "sdk/examples/showdown.json").read_text(encoding="utf-8"))
CALL = json.loads((ROOT / "sdk/examples/call-equity.json").read_text(encoding="utf-8"))
RANGES = json.loads((ROOT / "sdk/examples/range-equity.json").read_text(encoding="utf-8"))
BIN = Path(os.environ.get("POKERLAB_BIN", ROOT / "target/release/pokerlab")).resolve()
TABLE = dict(name="PrivateHero", capacity=4, bots=0, sb=1, bb=2,
             buy_in=200, min_buy_in=40, max_buy_in=400)
RIVER = dict(board=["2c", "5d", "8s", "Jh", "Kc"], oop=["AsAd", "7h6h"],
             ip=["QcQd"], pot=100, stack=160, bets=[50], raises=[100],
             max_raises=1, iterations=100, save_checkpoint=True)
REVIEW = dict(stacks=[200, 180, 160], button=0, sb=1, bb=2, ante=0, rake_bps=0, rake_cap=0,
              viewer=1, hole=["Qc", "Qd"], board=[],
              history=[dict(seat=0, street="preflop", action="raise_to", to=7)],
              include_to=[23, 31], seed=9913, max_samples=16, budget_ms=2000)


class Security(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.base = Path(self.temp.name)
        self.accounts = self.base / "server" / "accounts.json"
        self.keyfile = self.base / "server" / "state.key"
        self.state = self.base / "state"
        self.proc = None
        self.addCleanup(self.stop)
        self.keys = {}
        for name, role in (("alice", "member"), ("bob", "member"), ("practice", "player"),
                           ("study", "analyst")):
            self.provision("add", name, "--role", role)
        self.env = dict(os.environ, POKERLAB_ACCOUNTS=str(self.accounts),
                        POKERLAB_STATE_KEY_FILE=str(self.keyfile), POKERLAB_STATE=str(self.state))
        self.env.pop("POKERLAB_CACHE", None)
        self.start()

    def provision(self, action, name, *args):
        before = set((self.base/"admin").glob("*.key"))
        output = subprocess.check_output([sys.executable, "-B", str(ROOT/"deploy/accounts.py"),
                                          "--dir", str(self.base), action, name, *args], text=True)
        if action in ("add", "rotate"):
            path, = set((self.base/"admin").glob("*.key")) - before
            self.keys[name] = path.read_text().strip()
            self.assertNotIn(self.keys[name], output)
            self.assertNotIn(self.keys[name], self.accounts.read_text())

    def start(self):
        self.proc = subprocess.Popen([str(BIN), "--bind", "127.0.0.1:0"], stdout=subprocess.PIPE,
                                     text=True, env=self.env)
        line = self.proc.stdout.readline()
        self.assertTrue(line.startswith("PokerLab"), line)
        self.url = line.split()[1]

    def stop(self):
        if self.proc:
            self.proc.kill()
            self.proc.wait(timeout=8)
            self.proc.stdout.close()
            self.proc = None

    def refuses_start(self, env=None):
        with subprocess.Popen([str(BIN), "--bind", "127.0.0.1:0"], env=env or self.env,
                              stdout=subprocess.PIPE, stderr=subprocess.PIPE) as proc:
            try:
                out, _ = proc.communicate(timeout=5)
                self.assertFalse(out)
                self.assertNotEqual(proc.returncode, 0)
            finally:
                proc.kill()

    def request(self, path, data=None, headers=None, method=None):
        req = urllib.request.Request(self.url + path, headers=headers or {}, data=data, method=method)
        try:
            return urllib.request.build_opener(urllib.request.ProxyHandler({})).open(req, timeout=8)
        except urllib.error.HTTPError as e:
            return e

    def api(self, path, body=None, session=None, seat=None, method=None, want=200, raw=False):
        headers = {"Content-Type": "application/octet-stream" if raw else "application/json"}
        if session:
            headers["X-Session"] = session
        if seat:
            headers.update({"X-Token": seat["token"], "X-Room": seat["room"]})
        data = body if raw or body is None else json.dumps(body).encode()
        with self.request("/api/" + path, data, headers, method) as reply:
            payload = reply.read()
            if want is None:
                return reply.status
            self.assertEqual(reply.status, want, (path, payload[:160]))
            return payload if raw else json.loads(payload)

    def login(self, name):
        result = self.api("auth/session", dict(username=name, key=self.keys[name]))
        self.assertTrue(result["required"] and result["authenticated"])
        self.assertEqual(result["username"], name)
        self.assertGreater(result["expires_at"], time.time())
        return result["session"]

    def game(self):
        alice, bob = self.login("alice"), self.login("bob")
        a = self.api("create", TABLE, alice)
        join = dict(room=a["room"], name="Guest", buy_in=200)
        self.api("join", join, alice, want=409)
        b = self.api("join", join, bob)
        state = self.api("state", session=alice, seat=a)
        start = self.api("command", dict(seq=state["seq"], action="start"), alice, a)
        return alice, bob, a, b, start

    def test_review_pause_restores(self):
        alice = self.login("alice")
        a = self.api("create", dict(TABLE, bots=1), alice)
        lobby = self.api("state", session=alice, seat=a)
        start = self.api("command", dict(seq=lobby["seq"], action="start"), alice, a)
        pause = self.api("command", dict(seq=start["seq"], action="call", review=True), alice, a)
        self.assertTrue(pause["hand"]["review_paused"])
        self.assertFalse(pause["hand"]["timeout_ready"])
        self.assertIsNone(pause["hand"].get("turn_deadline_ms"))
        self.stop()
        self.start()
        alice, bob = self.login("alice"), self.login("bob")
        self.api("join", dict(room=a["room"], name="Guest", buy_in=200), bob, want=409)
        self.api("command", dict(seq=pause["seq"], action="advance"), alice, a, want=409)
        time.sleep(.6)
        self.assertEqual(self.api("state", session=alice, seat=a), pause)
        resume = dict(seq=pause["seq"], action="resume_review")
        self.api("command", resume, bob, a, want=401)
        after = self.api("command", resume, alice, a)
        self.assertEqual(after["seq"], pause["seq"] + 1)
        self.assertFalse(after["hand"].get("review_paused"))
        self.assertEqual(after["hand"]["events"], pause["hand"]["events"])
        self.api("command", resume, alice, a, want=409)
        time.sleep(.6)
        self.assertGreater(self.api("state", session=alice, seat=a)["seq"], after["seq"])

    def test_read_only_flop_pack_roles(self):
        member, analyst, player = map(self.login, ("alice", "study", "practice"))
        seat = self.api("create", TABLE, member)
        before = self.api("state", session=member, seat=seat)
        catalog = self.api("study/practice-pack", session=analyst)
        entries = catalog["entries"]
        self.assertEqual(len(entries), 120)
        self.assertEqual(len({row["entry"] for row in entries}), 120)
        # Exercise the original source and both new preflop routes. The
        # same public flop on different routes does not identify a lesson.
        paired = [r for r in entries[40:] if r["board"] == ["As", "Ks", "7d"]]
        self.assertEqual(len(paired), 2)
        self.assertNotEqual(paired[0]["line"], paired[1]["line"])
        bodies = [dict(entry=r["entry"], line=r["line"], runout=[]) for r in [entries[0], *paired]]
        calls = [("study/practice-pack", None)] + [("study/practice-pack/flop", body) for body in bodies]
        for path, data in calls:
            self.api(path, data, seat=seat, want=401)
            self.api(path, data, player, seat, want=403)
            public = self.api(path, data, analyst)
            self.assertEqual(public, self.api(path, data, member, seat))
            if data:
                self.assertFalse(public["request"]["save_checkpoint"])
        self.assertFalse(self.api("study/practice-library", session=analyst)["enabled"])
        for body in bodies:
            self.api("study/practice-library/flop", body, analyst, want=403)
        self.assertEqual(before["seq"], self.api("state", session=member, seat=seat)["seq"])

    def test_study_review_roles_and_seat_independence(self):
        path = "study/review"
        member, analyst, player = map(self.login, ("alice", "study", "practice"))
        seat = self.api("create", TABLE, member)
        before = self.api("state", session=member, seat=seat)
        self.api(path, REVIEW, want=401)
        self.api(path, REVIEW, seat=seat, want=401)
        self.api(path, REVIEW, seat["token"], want=401)
        self.api(path, REVIEW, player, want=403)
        self.api(path, REVIEW, player, seat, want=403)
        self.api("study/showdown", SHOWDOWN, seat=seat, want=401)
        self.api("study/showdown", SHOWDOWN, player, seat, want=403)
        self.api("study/call-equity", CALL, seat=seat, want=401)
        self.api("study/call-equity", CALL, player, seat, want=403)
        self.api("study/range-equity", RANGES, seat=seat, want=401)
        self.api("study/range-equity", RANGES, player, seat, want=403)
        ranges = self.api("study/range-equity", RANGES, analyst)
        self.assertEqual(ranges, self.api("study/range-equity", RANGES, member, seat))
        self.assertEqual(ranges["pairs"], 5)
        self.assertEqual(ranges["runouts"], 990)
        for who, ticket in ((member, seat), (analyst, None)):
            call = self.api("study/call-equity", CALL, who, ticket)
            self.assertEqual(call["method"], "exact")
            self.assertAlmostEqual(call["call_ev"], -50/13)
        result = self.api("study/showdown", SHOWDOWN, analyst)
        self.assertEqual(result["boards"], 820)
        self.assertEqual(self.api("study/showdown", SHOWDOWN, member, seat), result)

        # A review reconstructs a supplied decision. Nothing in the lobby,
        # including a valid seat belonging to someone else, changes its EV.
        expected = self.api(path, REVIEW, member)
        self.assertTrue(expected["review_ready"])
        self.assertEqual(expected["range_model"], "conditioned_v2")
        self.assertEqual(expected["samples"], REVIEW["max_samples"])
        self.assertEqual(expected["position"]["actor"], REVIEW["viewer"])
        self.assertEqual(len(expected["position"]["seats"]), len(REVIEW["stacks"]))
        raises = {row["to"] for row in expected["actions"] if row["action"] == "raise_to"}
        self.assertTrue(raises.issuperset(REVIEW["include_to"]))
        self.assertTrue(all(isinstance(row["ev"], (int, float)) for row in expected["actions"]))
        expected.pop("elapsed_ms")
        for session, ticket in ((analyst, None), (analyst, seat),
                                (member, dict(room=seat["room"], token="invalid"))):
            result = self.api(path, REVIEW, session, ticket)
            result.pop("elapsed_ms")
            self.assertEqual(result, expected)
        self.assertEqual(self.api("state", session=member, seat=seat), before)
        self.api("auth/session", session=analyst, method="DELETE")
        self.api(path, REVIEW, analyst, seat, want=401)

    def test_study_review_headers_and_public_assets(self):
        session = self.login("study")
        path = "/api/study/review"
        payload = json.dumps(REVIEW).encode()
        bad_origin = "https://cross-origin.invalid"
        for extra, status in (({"X-Session": session, "Origin": self.url}, 200),
                              ({"X-Session": session, "Origin": bad_origin}, 403),
                              ({"Authorization": "Bearer " + session}, 401),
                              ({"X-Token": session}, 401)):
            with self.request(path, payload, {"Content-Type": "application/json", **extra}) as reply:
                self.assertEqual(reply.status, status)
                if status == 200:
                    self.assertTrue(json.load(reply)["review_ready"])
                    self.assertEqual(reply.headers["Cache-Control"], "no-store")

        # The sign-in screen loads the same public bundle before login.
        for name, mime in (("/history-study.js", "text/javascript"),
                           ("/showdown.js", "text/javascript"),
                           ("/call-equity.js", "text/javascript"),
                           ("/call-equity.css", "text/css"),
                           ("/range-spec.js", "text/javascript"),
                           ("/call-tools.js", "text/javascript"),
                           ("/call-tools.css", "text/css"),
                           ("/showdown-tools.js", "text/javascript"),
                           ("/showdown-tools.css", "text/css"),
                           ("/review.js", "text/javascript"), ("/review.css", "text/css")):
            with self.subTest(asset=name), self.request(name) as asset:
                self.assertEqual(asset.status, 200)
                self.assertEqual(asset.headers.get_content_type(), mime)
                self.assertEqual(asset.headers["X-Content-Type-Options"], "nosniff")
                self.assertIn("frame-ancestors 'none'", asset.headers["Content-Security-Policy"])
                self.assertTrue(asset.read().strip())
            with self.request(name, headers={"Origin": bad_origin}) as denied:
                self.assertEqual(denied.status, 403)

    def test_study_review_json_body_limits(self):
        headers = {"X-Session": self.login("study"), "Content-Type": "application/json"}
        equity = dict(hero="AsKd", board=[], players=3, samples=100, seed=3)
        for path, body, cap in (("/api/study/review", REVIEW, 32 * 1024),
                                ("/api/study/showdown", SHOWDOWN, 8192),
                                ("/api/study/call-equity", CALL, 256 * 1024),
                            ("/api/study/range-equity", RANGES, 256 * 1024),
                                ("/api/study/equity", equity, 8192)):
            # Trailing JSON whitespace preserves the request's meaning and
            # MIME type on both sides of the byte limit.
            data = json.dumps(body).encode().ljust(cap, b" ")
            for size, status in ((cap, 200), (cap + 1, 413)):
                with self.subTest(path=path, size=size), self.request(
                        path, data.ljust(size, b" "), headers) as reply:
                    self.assertEqual(reply.status, status)
                    if status == 200:
                        self.assertTrue(json.load(reply))

    def test_sessions_roles_and_abuse_limit(self):
        self.assertTrue(self.api("auth/session")["required"])
        self.api("state", want=401)
        self.api("create", TABLE, want=401)
        who = self.login("practice")
        self.api("jobs", RIVER, who, want=403)
        self.api("jobs/estimate", RIVER, want=401)
        self.api("jobs/estimate", RIVER, who, want=403)
        self.api("study/equity", {}, who, want=403)
        other = self.login("study")
        self.api("create", TABLE, other, want=403)
        self.assertTrue(self.api("jobs/estimate", RIVER, other)["fits"])
        self.assertEqual(self.api("auth/session", session=other)["role"], "analyst")
        attempts = [self.api("auth/session", dict(username="alice", key="0"*64), want=None)
                    for _ in range(13)]
        self.assertEqual(attempts[0], 401)
        self.assertEqual(attempts[-1], 429)
        self.api("auth/session", session=who, method="DELETE")
        self.api("create", TABLE, who, want=401)

    def test_ws_and_seat_isolation(self):
        alice, bob, a, b, v = self.game()
        self.api("state", session=bob, seat=a, want=401)
        self.api("decisions", dict(seq=v["seq"], decision_id="d"), bob, a, want=401)
        self.api("command", dict(seq=v["seq"], action="fold"), bob, a, want=401)
        url = self.url.replace("http:", "ws:") + "/api/ws"
        for ticket in (a, dict(a, session=bob)):
            with connect(url, proxy=None) as ws:
                ws.send(json.dumps(ticket))
                with self.assertRaises(ConnectionClosed):
                    ws.recv(timeout=3)
        with connect(url, proxy=None, additional_headers={"X-Session": bob}) as ws:
            ws.send(json.dumps(b))
            seen = json.loads(ws.recv(timeout=3))
            self.assertEqual(seen["hand"]["seats"][0]["cards"], [])
            for text in (alice, bob, "token", "account", a["token"], b["token"], "alice"):
                self.assertNotIn(text, json.dumps(seen))
        with connect(url, proxy=None) as ws:
            ws.send(json.dumps(dict(a, session=alice)))
            self.assertEqual(json.loads(ws.recv(timeout=3)), v)
            self.api("auth/session", session=alice, method="DELETE")
            with self.assertRaises(ConnectionClosed):
                ws.recv(timeout=3)

    def test_job_ownership_and_checkpoint_transfer(self):
        alice, bob, seat, _, state = self.game()
        job = self.api("jobs", RIVER, alice, want=202)["id"]
        path = "jobs/" + job
        for _ in range(100):
            current = self.api(path, session=alice)
            if current["status"] == "done":
                break
            time.sleep(.03)
        self.assertEqual(current["status"], "done")
        for method, suffix in (("GET", ""), ("DELETE", ""), ("PATCH", ""),
                               ("GET", "/nodes/0"), ("POST", "/strategy"), ("GET", "/checkpoint"),
                                 ("POST", "/view"), ("POST", "/resume")):
            self.api(path + suffix, session=bob, method=method, want=404)
        self.api("decisions", dict(seq=state["seq"], job=job, decision_id="mine"), bob, seat, want=401)
        foreign = self.api("jobs", RIVER, bob, want=202)["id"]
        self.api("decisions", dict(seq=state["seq"], job=foreign, decision_id="foreign"), alice, seat, want=404)
        data = self.api(path + "/checkpoint", session=alice, raw=True)
        self.api("jobs/checkpoint-info", data, bob, raw=True)
        # Only authorized users can open the uploaded bytes. Having that file
        # does not grant access to the original job, even for an analyst.
        analyst = self.login("study")
        player = self.login("practice")
        for session, status in ((None, 401), (player, 403)):
            self.api("jobs/checkpoint-view", data, session, raw=True, want=status)
            self.api("jobs/checkpoint-open", data, session, raw=True, want=status)
            self.api(path + "/view", dict(runout=[]), session, want=status)
            self.api(path + "/resume", dict(iterations=200), session, want=status)
        self.api(path + "/view", dict(runout=[]), analyst, want=404)
        self.api(path + "/resume", dict(iterations=200), analyst, want=404)
        resumed = self.api(path + "/resume", dict(iterations=200), alice, want=202)
        self.api("jobs/" + resumed["id"], session=bob, want=404)
        owned = self.api(path + "/view", dict(runout=[]), alice)
        imported = json.loads(self.api("jobs/checkpoint-view", data, analyst, raw=True))
        self.assertEqual(owned, imported)
        self.assertEqual(imported["request"]["board"], RIVER["board"])
        opened = json.loads(self.api("jobs/checkpoint-open", data, analyst, raw=True, want=202))
        handle = "jobs/" + opened["id"]
        self.api(handle, session=analyst)
        for user in (alice, bob):
            self.api(handle, session=user, want=404)
            self.api(handle + "/checkpoint", session=user, raw=True, want=404)
            self.api(handle + "/view", dict(runout=[]), user, want=404)
            self.api(handle + "/resume", dict(iterations=200), user, want=404)
        restored = json.loads(self.api("jobs/resume?iterations=200", data, bob, raw=True, want=202))
        self.api("jobs/" + restored["id"], session=bob)
        self.api("jobs/" + restored["id"], session=alice, want=404)

    def test_private_studies_bypass_shared_plaintext_caches(self):
        directory = self.base / "cache"
        directory.mkdir()
        self.stop()
        self.env["POKERLAB_CACHE"] = str(directory)
        self.start()
        for name in ("alice", "bob", "alice"):
            token = self.login(name)
            job = self.api("jobs", dict(RIVER, save_checkpoint=False), token, want=202)
            for _ in range(100):
                reply = self.api("jobs/" + job["id"], session=token)
                if reply["status"] == "done":
                    break
                time.sleep(.03)
            self.assertEqual(reply["status"], "done")
            self.assertEqual(reply["source"], "cpu")
        self.assertFalse(list(directory.iterdir()))

    def test_crash_recovery_and_concurrent_commands(self):
        alice, bob, a, b, state = self.game()
        saved = self.state / (a["room"] + ".rr1")
        for secret in (a["token"], b["token"], alice, self.keys["alice"], "PrivateHero", "deck"):
            self.assertNotIn(secret.encode(), saved.read_bytes())
        self.refuses_start()
        self.stop()
        pending = saved.with_suffix(".rr1.pending")
        pending.write_bytes(b"partial")
        self.start()
        self.assertFalse(pending.exists())
        self.api("state", session=alice, seat=a, want=401)
        alice, bob = self.login("alice"), self.login("bob")
        self.assertEqual(self.api("state", session=alice, seat=a), state)
        command = dict(seq=state["seq"], action="raise_to", to=20)
        with ThreadPoolExecutor(max_workers=8) as workers:
            statuses = list(workers.map(lambda _: self.api("command", command, alice, a, want=None), range(8)))
        self.assertEqual(sorted(statuses), [200]+[409]*7)
        current = self.api("state", session=bob, seat=b)
        self.assertEqual(current["hand"]["pot"], 22)
        self.assertEqual(current["hand"]["seats"][0]["stack"], 180)
        self.stop()
        self.start()
        self.api("command", command, self.login("alice"), a, want=409)
        self.assertEqual(self.api("state", session=self.login("bob"), seat=b), current)

    def test_decision_cache_survives_restart_once(self):
        alice, _, a, _, state = self.game()
        q = dict(seq=state["seq"], decision_id="stored", max_samples=16, budget_ms=800, use_book=True)
        suggestion = self.api("decisions", q, alice, a)
        wager = dict(q, decision_id="wager", include_to=23)
        comparison = self.api("decisions", wager, alice, a)
        self.stop()
        self.start()
        alice = self.login("alice")
        self.assertEqual(self.api("decisions", q, alice, a), suggestion)
        self.assertEqual(self.api("decisions", wager, alice, a), comparison)
        self.api("decisions", dict(wager, include_to=24), alice, a, want=409)
        apply = dict(seq=q["seq"], decision_id="stored")
        result = self.api("decisions/apply", apply, alice, a)
        self.stop()
        self.start()
        alice = self.login("alice")
        self.api("decisions/apply", apply, alice, a, want=409)
        self.assertEqual(self.api("state", session=alice, seat=a), result)

    def test_storage_failure_tamper_and_wrong_key(self):
        alice, _, a, _, state = self.game()
        saved = self.state / (a["room"] + ".rr1")
        pending = saved.with_suffix(".rr1.pending")
        pending.write_bytes(b"cannot overwrite")
        self.api("command", dict(seq=state["seq"], action="fold"), alice, a, want=503)
        self.api("health", want=503)
        self.api("state", session=alice, seat=a, want=503)
        self.stop()
        self.start()
        self.assertEqual(self.api("state", session=self.login("alice"), seat=a), state)
        self.stop()
        wrong = self.base / "wrong.key"
        wrong.write_text("1"*64)
        self.refuses_start(dict(self.env, POKERLAB_STATE_KEY_FILE=str(wrong)))
        self.refuses_start({k:v for k,v in self.env.items() if k != "POKERLAB_ACCOUNTS"})
        data = bytearray(saved.read_bytes())
        data[-1] ^= 1
        saved.write_bytes(data)
        self.refuses_start()

    def test_mixed_generations_and_incomplete_backups_refuse_start(self):
        alice, _, a, _, before = self.game()
        other = self.api("create", TABLE, alice)
        saved = self.state / (a["room"] + ".rr1")
        head = saved.with_suffix(".rr1.head")
        old, first = saved.read_bytes(), head.read_bytes()
        command = dict(seq=before["seq"], action="raise_to", to=20)
        after = self.api("command", command, alice, a)
        self.stop()
        new, second = saved.read_bytes(), head.read_bytes()
        self.assertNotEqual(first, second)
        # Failure in one room must not perform recovery writes in another.
        unfinished = self.state / (other["room"] + ".rr1.pending")
        unfinished.write_bytes(b"partial")
        for snapshot, receipt in ((None, second), (new, None), (new, second[:-1]),
                                  (old, second), (new, first)):
            for path, data in ((saved, snapshot), (head, receipt)):
                if data is None:
                    path.unlink()
                else:
                    path.write_bytes(data)
            files = {p: p.read_bytes() for p in self.state.glob("*.rr1*")}
            self.refuses_start()
            self.assertEqual(files, {p: p.read_bytes() for p in self.state.glob("*.rr1*")})
        head.write_bytes(second)
        self.start()
        self.assertFalse(unfinished.exists())
        alice = self.login("alice")
        self.assertEqual(self.api("state", session=alice, seat=a), after)
        self.api("command", command, alice, a, want=409)

    def test_interruption_before_and_after_commit(self):
        alice, _, a, _, before = self.game()
        saved = self.state / (a["room"] + ".rr1")
        head = saved.with_suffix(".rr1.head")
        pending = saved.with_suffix(".rr1.pending")
        staging = saved.with_suffix(".rr1.head.pending")
        old, first = saved.read_bytes(), head.read_bytes()
        command = dict(seq=before["seq"], action="raise_to", to=20)
        after = self.api("command", command, alice, a)
        self.stop()
        new, second = saved.read_bytes(), head.read_bytes()
        # Reproduce the on-disk boundaries with real authenticated snapshots.
        saved.write_bytes(old)
        head.write_bytes(first)
        pending.write_bytes(new)
        staging.write_bytes(second)
        self.start()
        self.assertEqual(self.api("state", session=self.login("alice"), seat=a), before)
        self.assertFalse(pending.exists() or staging.exists())
        self.stop()
        for previous in (old, None):
            if previous is None:
                saved.unlink()  # Creating a room has no previous canonical file.
            else:
                saved.write_bytes(previous)
            head.write_bytes(second)
            pending.write_bytes(new)
            self.start()
            alice = self.login("alice")
            self.assertEqual(self.api("state", session=alice, seat=a), after)
            self.api("command", command, alice, a, want=409)
            self.assertFalse(pending.exists())
            self.assertEqual(saved.read_bytes(), new)
            self.stop()

    def test_interrupted_retirement_cannot_reopen_a_room(self):
        alice = self.login("alice")
        seats = [self.api("create", TABLE, alice) for _ in range(3)]
        first = self.api("state", session=alice, seat=seats[0])
        self.api("command", dict(seq=first["seq"], action="leave"), alice, seats[0])
        self.assertFalse(list(self.state.glob(seats[0]["room"] + ".rr1*")))
        self.stop()
        for seat in seats[1:]:
            saved = self.state / (seat["room"] + ".rr1")
            saved.with_suffix(".rr1.head").rename(saved.with_suffix(".rr1.retiring"))
        saved.unlink()
        self.start()
        alice = self.login("alice")
        for seat in seats:
            self.api("state", session=alice, seat=seat, want=404)
        self.assertFalse(list(self.state.glob("*.rr1*")))

    def test_force_kill_concurrent_rooms_and_retry(self):
        alice, bob = self.login("alice"), self.login("bob")
        games = []
        for _ in range(8):
            a = self.api("create", TABLE, alice)
            self.api("join", dict(room=a["room"], name="Guest", buy_in=200), bob)
            lobby = self.api("state", session=alice, seat=a)
            state = self.api("command", dict(seq=lobby["seq"], action="start"), alice, a)
            games.append((a, state, dict(seq=state["seq"], action="raise_to", to=20)))

        confirmed = {}
        with ThreadPoolExecutor(max_workers=len(games)) as pool:
            requests = {pool.submit(self.api, "command", cmd, alice, a): i
                        for i, (a, _, cmd) in enumerate(games)}
            for reply in as_completed(requests):
                try:
                    confirmed[requests[reply]] = reply.result()
                except (OSError, http.client.IncompleteRead):
                    if not confirmed:
                        raise
                if self.proc:
                    self.stop()
        self.assertTrue(confirmed)
        self.start()
        alice = self.login("alice")
        expected = []
        for i, (a, before, cmd) in enumerate(games):
            current = self.api("state", session=alice, seat=a)
            if i in confirmed:
                self.assertEqual(current, confirmed[i])
            if current["seq"] == before["seq"]:
                self.assertEqual(current, before)
                current = self.api("command", cmd, alice, a)
            self.assertEqual(current["seq"], before["seq"] + 1)
            self.assertEqual(current["hand"]["pot"], 22)
            self.assertEqual(current["hand"]["seats"][0]["stack"], 180)
            self.api("command", cmd, alice, a, want=409)
            expected.append(current)
        self.stop()
        self.start()
        alice = self.login("alice")
        self.assertEqual([self.api("state", session=alice, seat=a)
                          for a, _, _ in games], expected)
        self.assertFalse(list(self.state.glob("*.pending")))

    def test_rotate_account_revoke_and_change_role(self):
        original = self.keys["alice"]
        self.stop()
        self.provision("rotate", "alice")
        self.provision("role", "alice", "--role", "analyst")
        self.provision("remove", "bob")
        self.start()
        self.api("auth/session", dict(username="alice", key=original), want=401)
        self.api("auth/session", dict(username="bob", key=self.keys["bob"]), want=401)
        self.api("create", TABLE, self.login("alice"), want=403)


if __name__ == "__main__":
    unittest.main()
