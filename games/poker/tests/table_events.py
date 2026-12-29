"""Exercise table movements through the HTTP API and verify the public replay."""
from itertools import combinations
import time
import unittest

import rooms
from acceptance import rank5


class TableEvents(rooms.Rooms):
    test_bot = test_river = test_room = None

    def deal(self, stacks, **stakes):
        host = self.api("create", dict(name="Dealer", bots=0, capacity=len(stacks),
                                       sb=2, bb=5, min_buy_in=5, max_buy_in=500,
                                       buy_in=stacks[0], **stakes))
        guests = [self.api("join", dict(room=host["room"], name=f"Player {i}", buy_in=s))
                  for i, s in enumerate(stacks[1:], 1)]
        return [host, *guests], self.send(host, "start")

    def check_public_replay(self, seats):
        views = [self.state(s) for s in seats]
        hand = views[0]["hand"]
        self.assertEqual(hand["street"], "finished")
        for event in hand["events"]:
            fields = {"kind", "seat", "street", "amount", "to", "all_in"}
            if event["kind"] in ("payout", "rake"):
                fields.add("pot_index")
            self.assertEqual(set(event), fields)
            self.assertIn(event["street"], ("preflop", "flop", "turn", "river"))
            self.assertIs(type(event["all_in"]), bool)
            self.assertGreaterEqual(event["amount"], 0)
            self.assertGreaterEqual(event["to"], 0)
        for state in views:
            replay = state["replay"]
            self.assertEqual(state["hand"]["events"], hand["events"])
            self.assertEqual([e for frame in replay for e in frame["events"]], hand["events"])
            self.assertEqual([s for frame in replay for s in frame["log"]], hand["log"])
            self.assertEqual(replay[-1]["seats"], state["hand"]["seats"])
            for frame in replay[:-1]:
                for seat in frame["seats"]:
                    if seat["roster_index"] != state["me"]:
                        self.assertEqual(seat["cards"], [])
                    self.assertNotIn("rank", seat)
            for seat in state["hand"]["seats"]:
                if "rank" in seat:
                    cards = seat["cards"] + hand["board"]
                    expected = max(map(rank5, combinations(cards, 5)))
                    self.assertEqual(seat["rank"], [*expected, *([0] * (6-len(expected)))])

    def test_last_call_reaches_felt_before_collect_then_refund_on_fold(self):
        (a, b), deal = self.deal([500, 250])
        self.send(a, "raise_to", 409, to=6)
        self.assertEqual(self.state(a)["hand"]["events"], deal["hand"]["events"])
        self.send(a, "raise_to", to=15)
        flop = self.send(b, "call")["hand"]
        self.assertEqual(flop["street"], "flop")
        self.assertEqual([s["bet"] for s in flop["seats"]], [0, 0])
        self.assertEqual([(e["kind"], e["seat"], e["amount"], e["to"], e["street"])
                          for e in flop["events"]], [
            ("small_blind", 0, 2, 2, "preflop"), ("big_blind", 1, 5, 5, "preflop"),
            ("raise", 0, 13, 15, "preflop"), ("call", 1, 10, 15, "preflop"),
            ("collect", None, 30, 0, "preflop"), ("flop", None, 0, 0, "flop"),
        ])
        self.send(b, "raise_to", to=20)
        self.send(a, "raise_to", to=65)
        end = self.send(b, "fold")["hand"]
        self.assertEqual([(e["kind"], e["amount"], e["to"]) for e in end["events"][6:]], [
            ("bet", 20, 20), ("raise", 65, 65), ("fold", 0, 20),
            ("return", 45, 20), ("collect", 40, 0), ("payout", 70, 0),
        ])
        self.assertEqual(end["seats"][0]["cards"], [])
        self.assertFalse(any("rank" in s for s in end["seats"]))
        self.check_public_replay([a, b])
        next_hand = self.send(a, "start")["hand"]
        self.assertEqual([e["seat"] for e in next_hand["events"]], [1, 0])

    def test_three_way_all_in_resolves_main_and_side_pots(self):
        seats, _ = self.deal([150, 100, 40], ante=3, rake_bps=500, rake_cap=7)
        self.send(seats[0], "all_in")
        self.send(seats[1], "all_in")
        final = self.send(seats[2], "call")
        hand = final["hand"]
        events = hand["events"]
        self.assertEqual([e["kind"] for e in events[:13]], [
            "ante", "ante", "ante", "small_blind", "big_blind", "raise", "call",
            "call", "return", "collect", "flop", "turn", "river",
        ])
        self.assertTrue(all(e["all_in"] for e in events[5:8]))
        self.assertEqual([e["amount"] for e in events[5:10]], [147, 95, 32, 50, 231])
        self.assertEqual([len(f["board"]) for f in final["replay"]], [0, 0, 0, 0, 3, 4, 5, 5])
        self.assertEqual(hand["pot"], 240)
        self.assertEqual(hand["rake"], 7)
        for i, fee in enumerate((6, 1)):
            movements = [e for e in events if e.get("pot_index") == i]
            self.assertEqual(movements[0]["kind"], "rake")
            self.assertEqual(movements[0]["amount"], fee)
            self.assertEqual(sum(e["amount"] for e in movements), 120)
            self.assertTrue(all(e["seat"] in range(3-i) for e in movements[1:]))
        for i, seat in enumerate(hand["seats"]):
            self.assertIn("rank", seat)
            paid = sum(e["amount"] for e in events if e["kind"] == "payout" and e["seat"] == i)
            self.assertEqual(hand["payouts"][i], paid)
        self.check_public_replay(seats)

    def test_short_ante_return_has_no_phantom_blind_or_empty_collect(self):
        seats, state = self.deal([30, 7], ante=20)
        hand = state["hand"]
        self.assertEqual(hand["pot"], 14)
        self.assertEqual([(e["kind"], e["amount"]) for e in hand["events"][:5]], [
            ("ante", 20), ("ante", 7), ("small_blind", 2), ("return", 15), ("flop", 0),
        ])
        self.assertFalse(any(e["kind"] == "collect" for e in hand["events"]))
        self.check_public_replay(seats)

    def test_nine_players_fold_to_big_blind(self):
        seats, state = self.deal([100] * 9)
        for i in [3, 4, 5, 6, 7, 8, 0, 1]:
            state = self.send(seats[i], "fold", seq=state["seq"])
        self.assertEqual([(e["kind"], e["seat"], e["amount"]) for e in state["hand"]["events"][-3:]],
                         [("return", 2, 3), ("collect", None, 4), ("payout", 2, 4)])
        self.check_public_replay(seats)

    def test_bot_uses_same_timeline(self):
        seat = self.host(bots=1)
        self.send(seat, "start")
        state = self.send(seat, "all_in")
        deadline = time.monotonic() + 5
        while state["hand"]["street"] != "finished" and time.monotonic() < deadline:
            time.sleep(.05)
            state = self.state(seat)
        response = state["hand"]["events"][3]
        self.assertEqual(response["seat"], 1)
        self.assertIn(response["kind"], ("call", "fold"))
        self.check_public_replay([seat])


if __name__ == "__main__":
    unittest.main(verbosity=2)
