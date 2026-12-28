"""MIT. Exercise the released GNU executable at controlled wall times."""
import time
from pathlib import Path
import hashlib
import json
import struct
import subprocess

HERE = Path(__file__).resolve().parent
from security import BIN as EXE, Security, TABLE, connect, ConnectionClosed


class Calendar(Security):
    def start(self):
        if not hasattr(self, "epoch"):
            self.epoch = int(time.time()) + 120
            self.instant = self.base / "now"
            self.advance(0)
            library = self.base / "fixture.so"
            subprocess.run(["gcc", "-Wall", "-Werror", "-O2", "-shared", "-fPIC",
                            str(HERE / "test_clock.c"), "-o", library], check=True)
            self.env.update(RR_TEST_INSTANT=str(self.instant), LD_PRELOAD=str(library))
        super().start()

    def advance(self, offset):
        tmp = self.base / "tick"
        tmp.write_bytes(struct.pack("q", self.epoch+offset))
        tmp.replace(self.instant)

    def exercise(self):
        alice, bob, a, b, state = self.game()
        solo = self.api("create", dict(TABLE, bots=1), alice)
        lobby = self.api("state", session=alice, seat=solo)
        first = self.api("command", dict(seq=lobby["seq"], action="start"), alice, solo)
        idle, twin = (self.api("create", TABLE, alice) for _ in range(2))
        self.assertEqual(self.api("auth/session", session=alice)["expires_at"], self.epoch+43200)
        self.assertFalse(state["hand"]["timeout_ready"])
        self.advance(59)
        self.assertFalse(self.api("state", session=alice, seat=a)["hand"]["timeout_ready"])
        self.assertFalse(self.api("state", session=alice, seat=solo)["hand"]["timeout_ready"])
        with connect(self.url.replace("http:", "ws:")+"/api/ws", proxy=None) as ws:
            ws.send(json.dumps(dict(a, session=alice)))
            self.assertEqual(json.loads(ws.recv(timeout=3))["seq"], state["seq"])
            self.advance(60)
            # The stream may publish expiry before the automatic fold, or
            # send the committed settlement directly on its next wakeup.
            after = json.loads(ws.recv(timeout=4))
            if after["seq"] == state["seq"]:
                self.assertTrue(after["hand"]["timeout_ready"])
                self.assertIsNone(after["hand"]["legal"])
                after = json.loads(ws.recv(timeout=4))
            self.assertEqual(after["seq"], state["seq"]+1)
            self.assertEqual(after["hand"]["street"], "finished")
            self.assertEqual(after["hand"]["seats"][0]["state"], "folded")
            self.assertEqual(after["players"][0]["stack"], TABLE["buy_in"]-TABLE["sb"])
        self.api("command", dict(seq=state["seq"], action="all_in"), alice, a, want=409)
        self.assertEqual(self.api("state", session=alice, seat=a), after)
        waiting = self.api("state", session=alice, seat=solo)
        self.assertEqual(waiting["seq"], first["seq"])
        self.assertTrue(waiting["hand"]["timeout_ready"])
        self.assertIsNone(waiting["hand"]["legal"])
        ended = self.api("command", dict(seq=first["seq"], action="advance"), alice, solo)
        self.assertEqual(ended["hand"]["street"], "finished")
        self.advance(10799)
        self.api("state", session=alice, seat=twin)
        self.advance(10800)
        self.assertIn(self.api("state", session=alice, seat=idle, want=None), [404,410])
        self.api("state", session=alice, seat=twin)
        for n in (18000, 25200, 32400, 39600, 43199):
            self.advance(n)
            self.api("state", session=alice, seat=twin)
        self.assertTrue(self.api("auth/session", session=alice)["authenticated"])
        with connect(self.url.replace("http:", "ws:")+"/api/ws", proxy=None) as ws:
            ws.send(json.dumps(dict(twin, session=alice)))
            self.assertEqual(json.loads(ws.recv(timeout=3))["room"], twin["room"])
            self.advance(43200)
            self.api("state", session=alice, seat=twin, want=401)
            self.assertFalse(self.api("auth/session", session=alice)["authenticated"])
            with self.assertRaises(ConnectionClosed):
                ws.recv(timeout=4)
        # Rewinding UTC in the server must not revive a session already
        # observed expired. No replacement login has pruned the table yet.
        self.advance(43100)
        self.api("state", session=alice, seat=twin, want=401)
        self.assertFalse(self.api("auth/session", session=alice)["authenticated"])
        self.advance(43200)
        alice = self.login("alice")
        self.api("state", session=alice, seat=twin)
        self.api("state", session=bob, seat=b, want=401)
        # At the next day boot, all idle rooms should be gone.
        self.advance(86400)
        self.stop()
        self.start()
        alice = self.login("alice")
        for seat in [a, idle, twin, solo]:
            self.assertIn(self.api("state", session=alice, seat=seat, want=None), [404,410])
        self.assertEqual(list(self.state.glob("*.rr1*")), [])
        print(json.dumps(dict(
            executable_sha256=hashlib.sha256(EXE.read_bytes()).hexdigest(),
            clock="simulated UTC, real monotonic and network",
            turn_timeout_s=[59,60], multiplayer_auto_fold=True, solo_manual_advance=True,
            room_expiry_s=[10799,10800],
            login_expiry_s=[43199,43200], expired_ws_closed=True, rollback_rejected=True,
            login_again=True, next_day_expired_snapshots=0
        ), indent=2))


if __name__ == "__main__":
    test = Calendar()
    try:
        test.setUp()
        test.exercise()
    finally:
        test.doCleanups()
