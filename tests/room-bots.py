"""Real multiplayer bot turns and offline recovery. Python 3.10+, local service only."""

from concurrent.futures import ThreadPoolExecutor
import json
import os
from pathlib import Path
import secrets
import subprocess
import tempfile
import time
import unittest
import urllib.error
import urllib.request

import rooms


class BotClock(unittest.TestCase):
    api, send, state = rooms.Rooms.api, rooms.Rooms.send, rooms.Rooms.state

    def setUp(self):
        self.transport = urllib.request.build_opener(urllib.request.ProxyHandler({}))
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.store = self.root / "tables"
        key = self.root / "store.key"
        key.write_text(secrets.token_hex(32), encoding="ascii")
        self.env = dict(os.environ, POKERLAB_STATE=str(self.store), POKERLAB_STATE_KEY_FILE=str(key))
        self.env.pop("POKERLAB_ACCOUNTS", None)
        self.proc = None
        self.addCleanup(self.stop)
        self.start()

    def start(self):
        executable = os.environ.get("POKERLAB_BIN", "target/release/pokerlab" + (".exe" if os.name == "nt" else ""))
        self.proc = subprocess.Popen([str(Path(executable).resolve()), "--bind", "127.0.0.1:0"],
                                     env=self.env, stdout=subprocess.PIPE, text=True)
        line = self.proc.stdout.readline()
        self.assertTrue(line.startswith("PokerLab"), line)
        self.url = line.split()[1]
        self.assertRegex(self.url, r"^http://127\.0\.0\.1:\d+$")

    def stop(self):
        if self.proc is not None:
            self.proc.kill()
            self.proc.wait(timeout=8)
            self.proc.stdout.close()
            self.proc = None

    def create(self, bots=0):
        return self.api("create", dict(name="Host", capacity=9, bots=bots, sb=10, bb=20,
                                       buy_in=1500, min_buy_in=100, max_buy_in=2500))

    def shared(self, kind, count=1):
        host = self.create()
        guest = self.api("join", dict(name="Guest", room=host["room"], buy_in=1500))
        for _ in range(count):
            self.send(host, "add_bot", kind=kind, buy_in=250)
        return host, guest

    def receipt(self, host):
        # A receipt changes only on a durable write, never on file reads.
        return (self.store / (host["room"] + ".rr1.head")).read_bytes()

    def generations(self):
        # Inspect directory metadata only during writes. Opening a receipt
        # on Windows can block the atomic rename we are trying to observe.
        with os.scandir(self.store) as entries:
            return {e.name[:6]: e.stat().st_mtime_ns for e in entries if e.name.endswith(".rr1.head")}

    def until(self, condition, message):
        deadline = time.monotonic() + 8
        while not condition():
            self.assertIsNone(self.proc.poll(), "server exited")
            self.assertLess(time.monotonic(), deadline, message)
            time.sleep(.015)

    def cover(self, host, guest):
        self.send(host, "start")
        self.send(host, "all_in")
        pending = self.send(guest, "fold")
        self.assertEqual(pending["hand"]["actor"], 2)
        return pending

    def test_offline_chains_stop_at_the_human_and_keep_solo_practice_frozen(self):
        solo, paused = self.create(1), self.create(1)
        self.send(solo, "start")
        self.send(paused, "start")
        waiting = self.send(solo, "all_in")
        review = self.send(paused, "call", review=True)
        self.assertTrue(review["hand"]["review_paused"])
        frozen = self.receipt(solo), self.receipt(paused)

        tables = [self.shared(kind, 7 if kind == "hybrid" else 3)
                  for kind in ("steady", "loose", "tight", "book", "search", "hybrid")]
        cases = []
        for host, guest in tables:
            # Host and Guest sit at 0 and 1. The BB at 2 waits. All remaining
            # seats are bots that must act once before the host can decide.
            before = time.monotonic()
            live = self.send(host, "start")
            self.assertEqual(live["hand"]["actor"], 3)
            actors = list(range(3, len(live["players"])))
            cases.append((host, guest, live, actors, before, [self.generations()[host["room"]]]))

        # No HTTP requests or sockets while these tables are playing.
        def complete():
            published = self.generations()
            for host, _, _, actors, before, receipts in cases:
                newest = published.get(host["room"], receipts[-1])
                if newest != receipts[-1]:
                    self.assertGreaterEqual(time.monotonic()-before, .420*len(receipts))
                    receipts.append(newest)
                self.assertLessEqual(len(receipts), len(actors)+1)
            return all(len(changes) == len(actors)+1 for _, _, _, actors, _, changes in cases)

        self.until(complete, "bots failed to finish their consecutive offline turns")
        self.assertEqual((self.receipt(solo), self.receipt(paused)), frozen)
        self.stop()
        self.start()
        for host, guest, live, actors, _, receipts in cases:
            self.assertEqual(self.generations()[host["room"]], receipts[-1])
            for i, seat in enumerate([host, guest]):
                state = self.state(seat)
                hand = state["hand"]
                self.assertEqual(state["seq"], live["seq"]+len(actors))
                self.assertEqual((state["hand_no"], hand["actor"]), (1, 0))
                self.assertEqual(hand["legal"] is None, i != 0)
                self.assertFalse(hand["timeout_ready"])
                self.assertEqual([e["seat"] for e in hand["events"][2:]], actors)
                self.assertEqual([j for j, player in enumerate(hand["seats"]) if player["cards"]], [i])
                self.assertNotIn("advice", state)
                self.assertNotIn(host["token"], json.dumps(state))
                self.assertNotIn(guest["token"], json.dumps(state))
                self.assertEqual(sum(p["stack"] for p in state["players"])+hand["pot"],
                                 3000+250*(len(actors)+1))
            self.send(host, "all_in", 409, seq=live["seq"])
        # Solo bots still need a viewer and explicit review pauses stay paused.
        self.assertEqual(self.state(solo)["seq"], waiting["seq"]+1)
        self.assertEqual(self.state(paused), review)
        resumed = self.send(paused, "resume_review")
        self.assertEqual(resumed["seq"], review["seq"]+1)
        self.assertEqual(resumed["hand"]["events"], review["hand"]["events"])

    def test_live_readers_and_a_newcomer_do_not_take_over_an_old_hand(self):
        host, guest = self.shared("search")
        new = dict(name="Newcomer", room=host["room"], buy_in=870)
        self.send(host, "start")
        self.api("join", new, status=409)
        self.send(host, "all_in")
        pending = self.send(guest, "fold")
        with ThreadPoolExecutor(max_workers=4) as pool:
            def finished():
                results = list(pool.map(self.state, [guest, host, guest, host]))
                for result in results:
                    self.assertIn(result["seq"], [pending["seq"], pending["seq"]+1])
                return all(state["hand"]["street"] == "finished" for state in results)
            self.until(finished, "covering raise was not resolved")
        old = self.state(host)
        self.assertEqual(old["seq"], pending["seq"]+1)
        self.assertEqual(old["hand_no"], 1)
        self.assertEqual(sum(p["stack"] for p in old["players"]), 3250)
        actions = [e["kind"] for e in old["hand"]["events"]
                   if e["seat"] == 2 and e["kind"] in ("call", "fold", "raise", "check")]
        self.assertEqual(len(actions), 1)
        self.assertIn(actions[0], ("call", "fold"))
        self.send(guest, "call", 409, seq=pending["seq"])
        joined = self.api("join", new)
        visible = self.state(joined)
        self.assertEqual(visible["me"], 3)
        self.assertEqual(visible["players"][3]["stack"], 870)
        self.assertEqual(len(visible["hand"]["seats"]), 3)
        self.assertEqual(visible["hand"]["seats"][1]["cards"], [])
        self.assertTrue(visible["replay"])
        for frame in visible["replay"][:-1]:
            self.assertIsNone(frame["legal"])
            self.assertTrue(all(not p["cards"] for p in frame["seats"]))
        self.assertEqual(self.state(host)["replay"], old["replay"])
        self.send(host, "start", 409, seq=old["seq"])
        self.send(host, "start", seq=visible["seq"])
        next_hand = self.state(joined)
        self.assertEqual(next_hand["hand_no"], 2)
        self.assertEqual(next_hand["replay"], [])
        revealed = [p["roster_index"] for p in next_hand["hand"]["seats"] if p["cards"]]
        self.assertEqual(revealed, [3])

    def test_failed_offline_commit_recovers_one_bot_action_without_a_reader(self):
        host, guest = self.shared("book")
        pending = self.cover(host, guest)
        before = self.receipt(host)
        # Create an isolated write conflict. Health checks never poll a seat.
        with (self.store / (host["room"] + ".rr1.pending")).open("xb") as f:
            f.write(b"incomplete")

        def unavailable():
            try:
                with self.transport.open(self.url+"/api/health", timeout=4):
                    return False
            except urllib.error.HTTPError as error:
                with error:
                    self.assertEqual(error.code, 503)
                return True

        self.until(unavailable, "the failed offline write did not stop the store")
        self.assertEqual(self.receipt(host), before)
        stamp = self.generations()[host["room"]]
        self.stop()
        self.start()
        self.until(lambda: self.generations().get(host["room"], stamp) != stamp,
                   "recovered bot stalled without a viewer")
        self.assertNotEqual(self.receipt(host), before)
        final = self.state(guest)
        self.assertEqual(final["seq"], pending["seq"]+1)
        self.assertEqual(final["hand_no"], 1)
        self.assertEqual(final["hand"]["street"], "finished")
        self.assertEqual(sum(p["stack"] for p in final["players"]), 3250)
        self.assertEqual(sum(e["seat"] == 2 and e["kind"] in ("call", "fold")
                             for e in final["hand"]["events"]), 1)
        self.stop()
        self.start()
        self.assertEqual(self.state(guest), final)


if __name__ == "__main__":
    unittest.main(verbosity=2)
