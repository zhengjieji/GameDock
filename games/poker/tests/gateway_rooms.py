"""Authenticated gateway, encrypted seat recovery and room lifecycle checks."""
from concurrent.futures import ThreadPoolExecutor
import http.client
import json
import os
from pathlib import Path
import secrets
import subprocess
import tempfile
import time
import unittest
from urllib.parse import urlsplit

from websockets.exceptions import ConnectionClosed, InvalidStatus
from websockets.sync.client import connect

from security import BIN, RIVER, TABLE as DEFAULT_TABLE

TABLE = dict(DEFAULT_TABLE, name="Alice")


class Gateway(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name)
        self.secret = secrets.token_hex(32)
        key = root / "gateway.key"
        key.write_text(self.secret, encoding="ascii")
        state = root / "state.key"
        state.write_text(secrets.token_hex(32), encoding="ascii")
        self.env = dict(os.environ, POKERLAB_PLATFORM_KEY_FILE=str(key),
                        POKERLAB_STATE_KEY_FILE=str(state), POKERLAB_STATE=str(root/"rooms"))
        self.env.pop("POKERLAB_ACCOUNTS", None)
        self.env.pop("POKERLAB_CACHE", None)
        self.proc = None
        self.addCleanup(self.stop)
        self.start()
        self.member = self.identity("owner")
        self.service = self.identity("dock_service")
        self.friend = self.identity("u" + "1" * 20)

    def start(self):
        self.proc = subprocess.Popen([str(BIN), "--bind", "127.0.0.1:0"],
                                     stdout=subprocess.PIPE, text=True, env=self.env)
        line = self.proc.stdout.readline()
        self.assertTrue(line.startswith("PokerLab"), line)
        self.url = line.split()[1]

    def stop(self):
        if self.proc:
            self.proc.kill()
            self.proc.wait(timeout=5)
            self.proc.stdout.close()
            self.proc = None

    def identity(self, user, room=None):
        headers = {"X-Platform-Key": self.secret, "X-Platform-User": user,
                   "X-Platform-Role": "player" if room else "member"}
        if room:
            headers["X-Platform-Room"] = room
        return headers

    def api(self, path, identity, data=None, seat=None, status=200):
        headers = {"Content-Type": "application/json", **identity}
        if seat:
            headers.update({"X-Room": seat["room"], "X-Token": seat["token"]})
        conn = http.client.HTTPConnection(urlsplit(self.url).netloc, timeout=5)
        try:
            conn.request("POST" if data else "GET", "/api/" + path,
                         json.dumps(data) if data else None, headers)
            response = conn.getresponse()
            result = json.loads(response.read())
            self.assertEqual(response.status, status, (path, result.get("error")))
            return result
        finally:
            conn.close()

    def stream(self, identity):
        return connect("ws://" + urlsplit(self.url).netloc + "/api/ws",
                       additional_headers=identity, close_timeout=1, proxy=None)

    def test_control_api_never_accepts_player_sessions(self):
        for path, data in [("rooms", None), ("results", None),
                           ("ack", dict(ids=["x"])), ("close", dict(code="AAAAAA", id="x"))]:
            url = "platform/" + path
            self.api(url, {}, data, status=401)
            self.api(url, {**self.service, "X-Platform-Key": "00"*32}, data, status=401)
            self.api(url, {**self.service, "X-Platform-Role": "player"}, data, status=403)
            self.api(url, {**self.service, "X-Platform-Room": "ABCDEF"}, data, status=401)
            self.api(url, {**self.member, "X-Session": "hub:member:dock_service:"}, data, status=403)
            self.api(url, self.identity("g"+"3"*20, "ABCDEF"), data, status=403)
        self.api("create", self.service, TABLE, status=403)
        self.api("platform/resume", self.service, status=403)

    def test_memory_only_results_with_bot_after_last_player_leaves(self):
        self.stop()
        del self.env["POKERLAB_STATE"]
        del self.env["POKERLAB_STATE_KEY_FILE"]
        self.start()
        self.assertEqual(self.api("platform/rooms", self.service), {"rooms": [], "solves": 0})
        seat = self.api("create", self.member, dict(TABLE, bots=1))
        info = self.api("platform/resume", self.member)
        deal = self.api("command", self.member, dict(seq=info["seq"], action="start"), seat)
        final = self.api("command", self.member, dict(seq=deal["seq"], action="fold"), seat)
        self.api("command", self.member, dict(seq=final["seq"], action="leave"), seat)
        self.assertFalse(self.api("platform/rooms", self.service)["rooms"])
        result, = self.api("platform/results", self.service)["results"]
        self.assertEqual(result["room_id"], info["id"])
        self.assertEqual(list(result["replays"]), ["owner"])
        self.assertEqual(result["players"][0]["delta"], -1)
        self.assertEqual(result["players"][1]["delta"], 1)
        self.assertTrue(result["players"][1]["bot"])
        self.api("platform/ack", self.service, {"ids": [result["id"]]})
        self.assertFalse(self.api("platform/results", self.service)["results"])

    def test_platform_solves_use_one_shared_worker(self):
        # Tiny ranges with enough iterations to observe the worker before
        # this isolated process is stopped by the test fixture.
        query = dict(RIVER, board=RIVER["board"][:4], iterations=3000, save_checkpoint=False)
        self.api("jobs", self.member, query, status=202)
        for _ in range(20):
            if self.api("platform/rooms", self.service)["solves"] == 1:
                break
            time.sleep(.01)
        else:
            self.fail("Solver did not occupy the platform slot")
        self.api("solve/river", self.member, RIVER, status=429)
        self.api("jobs/estimate", self.member, RIVER, status=429)
        waiting = self.api("jobs", self.friend, query, status=202)
        status = self.api("jobs/" + waiting["id"], self.friend)
        self.assertEqual(status["status"], "queued")
        self.assertEqual(self.api("platform/rooms", self.service)["solves"], 1)

    def test_close_matches_instance_and_disconnects_stream(self):
        seat = self.api("create", self.member, dict(TABLE, bots=1))
        room, = self.api("platform/rooms", self.service)["rooms"]
        self.assertEqual(room["code"], seat["room"])
        self.assertTrue(room["solo"] and room["can_join"])
        self.assertEqual(len(room["players"]), 2)
        self.assertTrue(room["players"][0]["host"])
        self.assertEqual(room["players"][1]["uid"], "")
        self.assertTrue(room["players"][1]["bot"])
        self.assertNotIn(seat["token"], json.dumps(room))
        self.assertEqual(room["phase"], "waiting")
        self.assertRegex(room["id"], r"^[0-9a-f]{32}$")
        self.api("platform/close", self.service, dict(code=seat["room"], id="stale"), status=409)
        info = self.api("platform/resume", self.member)
        self.api("command", self.member, dict(action="start", seq=info["seq"]), seat)
        active, = self.api("platform/rooms", self.service)["rooms"]
        self.assertEqual(active["phase"], "playing")
        self.assertFalse(active["can_join"])
        self.assertNotIn("cards", json.dumps(active))
        with self.stream(self.member) as ws:
            ws.send(json.dumps(seat))
            ws.recv(timeout=3)
            response = self.api("platform/close", self.service, dict(code=room["code"], id=room["id"]))
            self.assertTrue(response["closed"])
            with self.assertRaises(ConnectionClosed):
                ws.recv(timeout=3)
        self.assertEqual(self.api("platform/rooms", self.service)["rooms"], [])
        self.assertEqual(self.api("platform/results", self.service)["results"], [])
        self.assertFalse(self.api("platform/resume", self.member)["active"])
        self.api("create", self.member, TABLE)
        replacement, = self.api("platform/rooms", self.service)["rooms"]
        self.assertNotEqual(room["id"], replacement["id"])

    def test_results_survive_leave_close_restart_and_partial_ack(self):
        first = self.api("create", self.member, TABLE)
        second = self.api("join", self.friend, dict(room=first["room"], name="Bob", buy_in=200))
        room, = self.api("platform/rooms", self.service)["rooms"]
        self.assertFalse(room["solo"])
        for number, (who, seat) in enumerate(((self.member, first), (self.friend, second)), 1):
            info = self.api("platform/resume", self.member)
            state = self.api("command", self.member, dict(seq=info["seq"], action="start"), first)
            final = self.api("command", who, dict(seq=state["seq"], action="fold"), seat)
            self.assertEqual(final["hand"]["street"], "finished")
            items = self.api("platform/results", self.service)["results"]
            self.assertEqual(len(items), number)
            result = items[-1]
            self.assertEqual(result["room_id"], room["id"])
            self.assertEqual(result["room"], first["room"])
            self.assertEqual(result["id"], f"{room['id']}-{number}")
            self.assertGreater(result["ended"], 0)
            self.assertEqual([p["delta"] for p in result["players"]],
                             [-1, 1] if number == 1 else [1, -1])
            for i, player in enumerate(result["players"]):
                self.assertEqual(player["bb"], 2)
                self.assertEqual(player["win"], player["delta"] > 0)
                self.assertFalse(player["bot"])
                view = result["replays"][player["uid"]]
                self.assertEqual(view["me"], i)
                self.assertTrue(view["replay"])
                for frame in view["replay"] + [view["hand"]]:
                    self.assertEqual(len(frame["seats"][i]["cards"]), 2)
                    self.assertEqual(frame["seats"][1-i]["cards"], [])
            self.assertNotIn(first["token"], json.dumps(result))
            self.assertNotIn("deck", json.dumps(result))
        self.assertEqual(self.api("platform/rooms", self.service)["rooms"][0]["phase"], "between")
        self.api("command", self.friend, dict(seq=final["seq"], action="leave"), second)
        self.api("platform/close", self.service, dict(code=room["code"], id=room["id"]))
        self.stop()
        self.start()
        self.assertFalse(self.api("platform/rooms", self.service)["rooms"])
        self.assertEqual(self.api("platform/results", self.service)["results"], items)
        ack = {"ids": [items[0]["id"], items[0]["id"]]}
        self.assertEqual(self.api("platform/ack", self.service, ack)["acked"], 1)
        self.assertEqual(self.api("platform/ack", self.service, ack)["acked"], 0)
        self.stop()
        self.start()
        self.assertEqual(self.api("platform/results", self.service)["results"], items[1:])
        self.api("platform/ack", self.service, {"ids": [items[1]["id"]]})
        self.stop()
        self.start()
        self.assertFalse(self.api("platform/results", self.service)["results"])

    def test_identity_and_recovery(self):
        self.api("health", {}, status=401)
        self.api("health", {"X-Platform-Key": self.secret})
        self.api("auth/session", {"X-Session": "hub:member:owner:"}, status=401)
        self.api("auth/session", self.identity("g" + "a" * 20), status=401)
        self.api("auth/session", self.member, {"username": "owner"}, status=403)
        me = self.api("auth/session", self.member)
        self.assertTrue(me["authenticated"] and me["required"])
        self.assertEqual(me["username"], "owner")
        self.assertFalse(self.api("platform/resume", self.member)["active"])
        self.api("create", self.member, dict(TABLE, name="Bot 1"), status=409)
        host = self.api("create", self.member, TABLE)
        self.api("create", self.member, TABLE, status=409)
        room = host["room"]
        guest = self.identity("g" + "a" * 20, room)
        self.api("create", guest, TABLE, status=403)
        self.api("join", guest, dict(name="Guest 1", room="ZZ0000", buy_in=200), status=403)
        self.api("state", guest, seat=host, status=401)
        self.api("state", {**guest, "X-Session": "hub:member:owner:"}, seat=host, status=401)
        form = dict(name="Guest 1", room=room, buy_in=200)
        self.api("join", guest, dict(form, name="BOT2"), status=409)
        with ThreadPoolExecutor(2) as pool:
            one, two = pool.map(lambda _: self.api("join", guest, form), range(2))
        self.assertEqual(one, two)
        info = self.api("platform/resume", guest)
        self.assertEqual(info["token"], one["token"])
        self.assertFalse(info["host"])
        self.assertEqual(len(self.api("state", self.member, seat=host)["players"]), 2)
        hand = self.api("command", self.member, dict(seq=info["seq"], action="start"), host)
        self.assertEqual(hand["hand"]["street"], "preflop")
        self.api("command", self.member, dict(seq=hand["seq"], action="kick", seat=1), host, 409)
        self.stop()
        self.start()
        ticket = self.api("platform/resume", self.member)
        self.assertTrue(ticket["active"] and ticket["running"] and ticket["host"])
        self.assertFalse(ticket["can_join"])
        restored = self.api("state", self.member, seat=ticket)
        self.assertEqual(restored["hand"], hand["hand"])
        self.assertEqual(restored["seq"], hand["seq"])
        self.api("command", self.member, dict(seq=restored["seq"], action="fold"), ticket)
        latest = self.api("state", guest, seat=one)
        self.assertEqual(latest["hand"]["street"], "finished")
        self.api("command", guest, dict(seq=latest["seq"], action="leave"), one)
        self.assertFalse(self.api("platform/resume", guest)["active"])

    def test_host_transfer_and_kick(self):
        host = self.api("create", self.member, TABLE)
        room = host["room"]
        guest = self.identity("g" + "b" * 20, room)
        form = dict(name="Guest 2", room=room, buy_in=200)
        seat = self.api("join", guest, form)
        other = self.api("join", self.friend, dict(form, name="Friend"))
        with self.assertRaises(InvalidStatus):
            self.stream({})
        with self.stream(guest) as ws:
            ws.send(json.dumps({**host, "session": "hub:member:owner:"}))
            with self.assertRaises(ConnectionClosed):
                ws.recv(timeout=3)
        with self.stream(guest) as ws, self.stream(self.member) as live:
            ws.send(json.dumps(seat))
            live.send(json.dumps(host))
            current = json.loads(ws.recv(timeout=3))
            live.recv(timeout=3)
            move = dict(action="transfer", seat=2, seq=current["seq"])
            self.api("command", guest, move, seat, 409)
            transfer = self.api("command", self.member, move, host)
            self.assertFalse(transfer["host"])
            self.assertEqual(json.loads(live.recv(timeout=3))["owner"], 2)
            ws.recv(timeout=3)
            kick = dict(action="kick", seat=1, seq=transfer["seq"])
            self.api("command", self.member, kick, host, 409)
            result = self.api("command", self.friend, kick, other)
            self.assertEqual(result["removed_user"], guest["X-Platform-User"])
            public = live.recv(timeout=3)
            for secret in ("removed_user", "presence", "account", guest["X-Platform-User"], seat["token"]):
                self.assertNotIn(secret, public)
            with self.assertRaises(ConnectionClosed):
                ws.recv(timeout=3)
        self.api("join", guest, dict(form, name="Changed"), status=409)
        self.assertFalse(self.api("platform/resume", guest)["active"])
        self.api("state", guest, seat=seat, status=401)
        info = self.api("platform/resume", self.friend)
        self.assertTrue(info["host"] and info["can_join"])
        self.api("command", self.friend, dict(action="leave", seq=info["seq"]), other)
        self.assertTrue(self.api("platform/resume", self.member)["host"])

    def test_live_heartbeat_and_offline_recovery(self):
        """One real 15-second lapse. Longer deadlines use Rust's clock fixtures."""
        host = self.api("create", self.member, TABLE)
        other = self.api("join", self.friend, dict(name="Friend", room=host["room"], buy_in=200))
        with self.stream(self.friend) as watch:
            watch.send(json.dumps(other))
            with self.stream(self.member) as departing:
                departing.send(json.dumps(host))
                departing.recv(timeout=3)
                before = json.loads(watch.recv(timeout=3))
            offline = json.loads(watch.recv(timeout=21))
            self.assertTrue(before["players"][0]["online"])
            self.assertFalse(offline["players"][0]["online"])
            self.assertTrue(offline["players"][1]["online"])
            self.assertEqual(offline["owner"], 0)
            ticket = self.api("platform/resume", self.member)
            self.assertEqual(ticket["token"], host["token"])
            self.assertEqual(ticket["seq"], offline["seq"])
            self.api("state", self.member, seat=ticket)
            rejoined = json.loads(watch.recv(timeout=3))
            self.assertTrue(rejoined["players"][0]["online"])
            self.assertEqual(len(rejoined["players"]), 2)


if __name__ == "__main__":
    unittest.main()
