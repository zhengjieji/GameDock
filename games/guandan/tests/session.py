"""Exercise a packaged server over loopback. Run python tests/session.py <binary>."""

import argparse
from concurrent.futures import ThreadPoolExecutor
import http.client
import json
from pathlib import Path
import subprocess
import time
from urllib.parse import urlsplit

from match import match


def private_counts(seat, hand):
    counts = [None] * 4
    counts[seat] = len(hand)
    return counts


class Table:
    def __init__(self, server):
        self.server = server
        self.http = http.client.HTTPConnection(server.hostname, server.port, timeout=10)
        self.code = None
        self.tokens = {}

    def post(self, path, actor=None, *, status=200, origin=None, **data):
        if self.code:
            data.setdefault("code", self.code)
        if actor is not None:
            data["token"] = self.tokens[actor]
        headers = {"Content-Type": "application/json"}
        if origin:
            headers["Origin"] = origin
        self.http.request("POST", "/api/" + path, json.dumps(data).encode(), headers)
        response = self.http.getresponse()
        payload = response.read()
        assert response.status == status, (path, actor, response.status, status)
        assert response.getheader("Cache-Control") == "no-store"
        if status == 422:
            return  # axum rejects out-of-range integers before the JSON handler.
        value = json.loads(payload)
        if status != 200:
            assert set(value) == {"error"} and value["error"], path
        if path in ("create", "join") and status == 200:
            token = value["token"]
            assert token and token not in self.tokens.values()
            value = value["state"]
            self.code = value["code"]
            self.tokens[value["me"]] = token
        serialized = json.dumps(value)
        assert not any(t in serialized for t in self.tokens.values()), path
        if isinstance(value, dict) and "me" in value:
            assert not {"hands", "deck", "token", "players", "decisions"} & value.keys()
            assert len(value["autoplay"]) == 4
            assert all(not enabled or human for enabled, human in zip(value["autoplay"], value["humans"]))
            ended = value["phase"].endswith("_end")
            assert ("review" in value) == ended and ("advice" in value) == ended
            assert ("end_hands" in value) == ended
            assert ("end_groups" in value) == ended
            assert ("ready" in value) == (value["phase"] == "round_end")
            if ended:
                assert not any(value["autoplay"])
                assert len(value["end_hands"]) == 4
                assert len(value["end_groups"]) == 4
                for hand, groups in zip(value["end_hands"], value["end_groups"]):
                    assert sorted(hand) == sorted(c for group in groups for c in group["cards"])
                    assert all(g["cards"] and {"kind", "high", "wild_as"} <= g.keys() for g in groups)
                assert value["end_hands"][value["me"]] == value["hand"]
            if "hand" in value:
                assert value["counts"] == private_counts(value["me"], value["hand"])
                assert "tracked_counts" not in value
            if actor is not None:
                assert value["me"] == actor
        return value

    def views(self):
        result = [self.post("state", seat) for seat in range(4)]
        first = result[0]
        for seat, view in enumerate(result):
            for key in ("events", "seq", "turn", "finish", "phase", "reports", "level", "trick"):
                assert first[key] == view[key], (seat, key)
            if seat != first["turn"]:
                assert view["options"] == []
        return result

    def unchanged(self, earlier):
        """A read may advance the clock but must not change the position."""
        current = self.post("state", earlier["me"])
        assert current["elapsed_ms"] >= earlier["elapsed_ms"]
        if earlier["turn_ms"] is None:
            assert current["remaining_ms"] is None
        else:
            assert current["remaining_ms"] == max(0, current["turn_ms"] - current["elapsed_ms"])
            assert current["remaining_ms"] <= earlier["remaining_ms"]
        for key in ("elapsed_ms", "remaining_ms"):
            current[key] = earlier[key]
        assert current == earlier


def hand_limits(table):
    hand = table.post("deal")
    assert len(set(hand)) == len(hand) == 27 and min(hand) >= 0 and max(hand) < 108
    # A double deck has two physical copies of every face.
    cards = list(range(0, 52, 4)) + list(range(54, 106, 4)) + [107]
    for endpoint in ("resolve", "arrange", "pick"):
        for invalid in ([], [13, 13], [108], [255], cards + [53], list(range(108))):
            table.post(endpoint, cards=invalid, level=7, status=400)
        for invalid in ([-1], [256]):
            table.post(endpoint, cards=invalid, level=7, status=422)
        for invalid in (0, 1, 15):
            table.post(endpoint, cards=[0], level=invalid, status=400)
    for invalid in (
        {"played": [1, 1]}, {"played": [0]}, {"played": [108]}, {"locked": [[0]]},
        {"locked": [[]]}, {"locked": [[1], [1]]}, {"locked": [list(range(1, 12))]},
        {"locked": [[1]], "played": [1]}, {"locked": [[i] for i in range(1, 28)]},
    ):
        table.post("arrange", cards=[0], level=7, status=400, **invalid)
    kept = table.post("arrange", cards=[0, 54], level=7, locked=[[1, 2]], played=[7, 8])
    assert sorted(c for group in kept["groups"] for c in group["cards"]) == [0, 54]
    for count in range(1, 28):
        chosen = cards[:count]
        arranged = table.post("arrange", cards=chosen, level=14, mode="balanced")
        assert sorted(c for group in arranged["groups"] for c in group["cards"]) == chosen
        if count > 10:
            assert table.post("resolve", cards=chosen, level=14) == []
    for mode in ("fewest", "control"):
        plan = table.post("arrange", cards=cards, level=2, mode=mode)
        assert sorted(c for group in plan["groups"] for c in group["cards"]) == cards
    plans = table.post("arrange", cards=list(range(0, 28, 4)), level=9, locked=[[9, 10]], compare=True)["options"]
    assert 1 <= len(plans) <= 3
    assert sorted(m for p in plans for m in p["modes"]) == ["balanced", "control", "fewest"]
    for p in plans:
        assert p["turns"] == len(p["groups"]) + 1 and not p["unresolved"]
        assert sorted(c for g in p["groups"] for c in g["cards"]) == list(range(0, 28, 4))
        assert all(x["lead"]["kind"] == x["reply"]["kind"] and
                   0 < x["covered"] <= x["possible"] for x in p["recoveries"])
    pin = table.post("arrange", cards=[50], level=9, locked=[[9, 14]], compare=True)["options"][0]
    assert pin["unresolved"] == 1 and pin["turns"] == 1 and not pin["exact"]
    follow = table.post("pick", cards=[4, 5, 12, 13, 14, 50], level=7, kind="pair", high=3)
    assert follow and all(p["kind"] == "pair" and p["high"] == 5 for p in follow)
    assert table.post("pick", cards=[4, 5], level=7, kind="pair", high=3) == []
    table.post("remaining", seat=6, cards=[3], level=9, status=400)
    table.post("remaining", seat=0, cards=[3], level=9, counts=[1, 1, 1, 1], status=400)
    table.post("remaining", seat=2, cards=[0], played=[0], level=9, status=400)
    last = table.post("remaining", seat=1, cards=[], level=9, counts=[27, 0, 27, 27], played=list(range(27)))
    assert last["turns"] == 0 and last["weak"] == 0
    hand = dict(level=2, cards=[50], locked=[[4, 8, 12, 16, 2]], compare=True)
    normal = table.post("arrange", **hand, declarations=[["straight", 6]])["options"][0]
    suited = table.post("arrange", **hand, declarations=[["flush", 6]])["options"][0]
    assert normal["flushes"] == 0 and suited["flushes"] == 1
    # The same five physical cards may have been pinned as a weaker straight.
    # Replaying an unrelated action must preserve its actual declaration.
    alternate = dict(level=2, seat=0, cards=[50], locked=hand["locked"],
                     played=list(range(20, 41)), counts=[6, 27, 27, 27])
    for kind in ("straight", "flush"):
        result = table.post("remaining", **alternate, declarations=[[kind, 6]])
        assert result["groups"][0]["kind"] == kind and result["groups"][0]["high"] == 6
        assert set(result["groups"][0]["cards"]) == set(hand["locked"][0])
        assert result["groups"][1]["cards"] == [50] and result["turns"] == 2
        assert result["bombs"] == int(kind == "flush") and not result["exact"]
    table.post("remaining", **alternate, declarations=[["bomb", 6]], status=400)
    table.post("arrange", **hand, declarations=[["bomb", 6]], status=400)
    table.post("arrange", **hand, declarations=[None, None], status=400)
    residue = dict(level=2, cards=[0], seat=2, counts=[27, 27, 1, 27], played=list(range(1, 27)))
    for invalid in (["play", 1, 0, 27], ["tribute", 5, 0, 27], ["return", 3, 0, 108]):
        table.post("remaining", **residue, exchanges=[invalid], status=400)
    plan = table.post("remaining", **residue, exchanges=[["tribute", 1, 0, 53], ["return", 0, 1, 30]])
    assert plan["turns"] == 1
    copies = table.post("resolve", cards=[13, 67], level=7)
    assert len(copies) == 1 and copies[0]["kind"] == "pair"
    assert sorted(copies[0]["cards"]) == [13, 67]
    bomb = [4, 5, 6, 7, 58, 59, 60, 61, 2, 56]
    ten = table.post("resolve", cards=bomb, level=2)
    assert len(ten) == 1 and ten[0]["kind"] == "bomb" and sorted(ten[0]["cards"]) == sorted(bomb)
    straight = table.post("resolve", cards=[12, 17, 20, 27, 22], level=7)
    assert {p["high"] for p in straight if p["kind"] == "straight"} == {8, 9}


def host_change(table):
    table.post("create", level=2, name="Host")
    for offset in (0, 4, 5):
        table.post("join", offset=offset, status=400)
    for seat in (1, 2, 3):
        assert table.post("join", seat=seat)["me"] == seat
    old_token = table.tokens[0]
    table.post("leave", 0)
    assert table.post("state", 1)["owner"] == 1
    # Seat zero must be reachable both automatically and by a relative seat.
    assert table.post("join")["me"] == 0
    table.post("state", token=old_token, status=400)
    table.post("leave", 0)
    assert table.post("join", offset=3)["me"] == 0
    for seat in (2, 3):
        table.post("leave", seat)
    assert table.post("join", offset=2)["me"] == 3
    table.post("join", offset=2, status=400)
    assert table.post("join", offset=1)["me"] == 2
    lobby = table.post("state", 1)
    assert lobby["owner"] == 1 and all(lobby["humans"])
    table.post("start", 0, seq=lobby["seq"], status=400)
    assert table.post("start", 1, seq=lobby["seq"])["phase"] == "play"
    for seat in (0, 2, 3, 1):
        table.post("leave", seat)


def friends(table):
    host = table.post("create", level=7, solo=False, pace=120, name="Host")
    assert host["phase"] == "lobby" and host["me"] == host["owner"] == 0
    table.post("join", seat=0, status=400)
    assert table.post("join", name="Partner")["me"] == 2
    first_token = table.tokens[2]
    table.post("leave", 2)
    table.post("state", token=first_token, status=400)
    for i in (1, 2, 3):
        assert table.post("join", seat=i, name="Player" + str(i))["me"] == i
    table.post("join", status=400)
    table.post("state", token=first_token, status=400)
    table.post("state", 0, status=400, origin="http://other.invalid")
    lobby = table.post("state", 0)
    table.post("start", 0, seq=host["seq"], status=409)
    table.post("start", 3, seq=lobby["seq"], status=400)
    start = table.post("start", 0, seq=lobby["seq"])
    assert start["humans"] == [True] * 4
    table.post("join", status=400)
    hands = [view["hand"] for view in table.views()]
    assert all(len(h) == 27 for h in hands)
    assert sorted(sum(hands, [])) == list(range(108))
    first, seq = start["turn"], start["seq"]
    other = (first + 1) % 4
    own, foreign = hands[first][0], hands[other][0]
    for path in ("hint", "review", "next"):
        table.post(path, first, seq=seq, status=400)
    table.post("act", other, action="play", cards=[foreign], seq=seq, status=400)
    table.post("act", first, action="pass", seq=seq, status=400)
    for cards in ([], [own, own], [foreign], [108], hands[first][:11]):
        table.post("act", first, action="play", cards=cards, seq=seq, status=400)
    table.post("act", first, action="play", cards=[-1], seq=seq, status=422)
    table.unchanged(start)

    # Four independent seats play a deterministic double win. After the first
    # exit, the partner gets the wind and leads without a new deal.
    state = start
    remaining = [h.copy() for h in hands]
    expected = [[] for _ in range(4)]
    played = []
    reports = [None] * 4
    assert start["reports"] == reports
    for _ in range(200):
        actor, revision = state["turn"], state["seq"]
        event_index = len(state["events"])
        expected[actor].append((event_index, remaining[actor].copy(), played.copy(), reports.copy()))
        if state["top"] is None:
            action, cards = "play", [remaining[actor].pop()]
            trick_start = event_index
            played.extend(cards)
        else:
            action, cards = "pass", []
        state = table.post("act", actor, seq=revision, action=action, cards=cards)
        assert state["seq"] == revision + 1
        assert state["trick"] == trick_start
        assert state["hand"] == remaining[actor]
        event = state["events"][event_index]
        if cards and 1 <= len(remaining[actor]) <= 10:
            reports[actor] = len(remaining[actor])
            assert event["report"] == reports[actor]
        else:
            if not remaining[actor]:
                reports[actor] = None
            assert "report" not in event
        assert state["reports"] == reports
        if cards and len(remaining[actor]) in (11, 10, 9, 1, 0):
            for seat, view in enumerate(table.views()):
                assert view["reports"] == reports
                assert view["hand"] == remaining[seat]
        if revision == seq:
            table.post("act", actor, seq=seq, action=action, cards=cards, status=409)
            table.post("act", other, seq=seq, action="pass", status=409)
        if state["phase"] == "round_end":
            break
    assert state["phase"] == "round_end"
    assert state["finish"] == [first, (first + 2) % 4]
    assert state["levels"][first % 2] == 10 and state["winner"] == first % 2
    assert sum(x["action"] == "wind" for x in state["events"]) == 1
    assert [(x["seat"], x["report"]) for x in state["events"] if "report" in x] == [
        (seat, left) for seat in state["finish"] for left in range(10, 0, -1)
    ]
    for i, view in enumerate(table.views()):
        assert view["end_hands"] == remaining and view["ready"] == [False] * 4
        assert view["review"] and len(view["review"]) == len(view["advice"]) == len(expected[i])
        assert table.post("review", i, seq=view["seq"]) == view["advice"]
        for step, choices, (index, held, public, reported) in zip(view["review"], view["advice"], expected[i]):
            assert step["seat"] == i and step["index"] == index
            assert step["hand"] == held and step["played"] == public
            assert step["reports"] == reported and step["counts"] == private_counts(i, held)
            assert "tracked_counts" not in step
            event = view["events"][step["index"]]
            assert event["seat"] == i and event["play"] == step["actual"]
            assert choices and 0 <= step["trick"] <= index
            assert step["assessment"]["play"] == step["actual"]
            for move in [step["assessment"], *choices]:
                plan = move["plan"]
                rest = move["groups"]
                played_ids = move["play"]["cards"] if move["play"] else []
                assert len(rest) == plan["turns"]
                assert sorted(c for group in rest for c in group["cards"]) == sorted(set(held) - set(played_ids))
                assert sum(g["kind"] in ("bomb", "flush", "kings") for g in rest) == plan["bombs"]
                assert isinstance(move["exact"], bool)
                assert plan["role"] in ("block", "run", "develop", "support")
                assert 0 <= plan["weak"] <= plan["turns"] <= len(held)
                assert 0 <= plan["secure"] <= plan["controls"] <= plan["turns"]
                assert (plan["turns"] == 0) == (bool(move["play"]) and len(move["play"]["cards"]) == len(held))
            for choice in choices:
                assert choice["reason"]
                if choice["play"]:
                    ids = choice["play"]["cards"]
                    assert ids and len(ids) == len(set(ids)) and set(ids) <= set(held)
                else:
                    assert step["top"] is not None

    # No one, including the host, can skip other players' chance to see the cards.
    seq = state["seq"]
    table.post("next", 0, seq=seq, status=400)
    table.post("next", 0, seq=seq - 1, round=1, status=409)
    table.post("next", 0, seq=seq + 1, round=1, status=409)
    table.post("next", 0, seq=seq, round=2, status=409)
    ready = table.post("next", 0, seq=seq, round=1)
    assert ready["seq"] == seq + 1 and ready["ready"] == [True, False, False, False]
    assert table.post("next", 0, seq=seq, round=1) == ready
    for view in table.views():
        assert view["ready"] == ready["ready"] and view["end_hands"] == remaining
        assert view["end_groups"] == ready["end_groups"] == state["end_groups"]
        assert view["turn_ms"] is None and view["remaining_ms"] is None

    def ready_at_once(seat):
        peer = Table(table.server)
        peer.tokens, peer.code = table.tokens, table.code
        try:
            return peer.post("next", seat, seq=seq, round=1)
        finally:
            peer.http.close()

    with ThreadPoolExecutor(max_workers=3) as pool:
        responses = sorted(pool.map(ready_at_once, [1, 2, 3]), key=lambda s: s["seq"])
    assert [r["seq"] for r in responses] == [seq + 2, seq + 3, seq + 4]
    assert [sum(r["ready"]) for r in responses[:-1]] == [2, 3]
    assert all(r["end_groups"] == state["end_groups"] for r in responses[:-1])
    state = responses[-1]
    table.post("next", 1, seq=seq, round=1, status=409)
    table.post("next", 1, seq=state["seq"], round=1, status=409)
    table.unchanged(state)
    assert state["round"] == 2 and state["level"] == 10
    assert state["reports"] == [None] * 4
    assert state["trick"] == 0
    table.post("review", first, seq=state["seq"], status=400)
    # A split pair of big jokers can cancel the entire exchange.
    while state["phase"] in ("tribute", "return"):
        actor = state["turn"]
        before = table.views()[actor]
        chosen = before["options"][0]
        phase, events = state["phase"], state["events"]
        state = table.post("act", actor, seq=state["seq"], action=phase, cards=[chosen])
        assert state["reports"] == [None] * 4
        if state["phase"] == phase:
            assert state["events"] == events and state["hand"] == before["hand"]
        else:
            assert [e["action"] for e in state["events"][len(events):]] == [phase, phase]
    hands = [view["hand"] for view in table.views()]
    assert state["phase"] == "play" and all(len(h) == 27 for h in hands)
    assert sorted(c for hand in hands for c in hand) == list(range(108))

    # A player leaving on their turn is replaced by a bot.
    leaver = state["turn"]
    table.post("leave", leaver)
    table.post("state", leaver, status=400)
    active = [i for i in range(4) if i != leaver]
    end = time.monotonic() + 6
    while time.monotonic() < end:
        current = table.post("state", active[0])
        if current["turn"] != leaver:
            break
        time.sleep(0.04)
    assert not current["humans"][leaver] and current["owner"] in active
    assert current["turn"] != leaver and current["events"][-1]["seat"] == leaver
    for i in active:
        table.post("leave", i)
    table.post("state", active[-1], status=400)


def solo(table):
    state = table.post("create", solo=True, level=2)
    assert state["me"] == state["turn"] == 0 and state["solo"]
    table.post("join", status=400)
    table.post("review", 0, seq=state["seq"], status=400)
    hints = table.post("hint", 0, seq=state["seq"])
    assert hints and hints[0]["reason"]
    table.unchanged(state)
    play = hints[0]["play"]
    assert set(play["cards"]) <= set(state["hand"])
    result = table.post("act", 0, seq=state["seq"], action="play", **play)
    assert result["top"]["kind"] == play["kind"]
    assert sorted(result["top"]["cards"]) == sorted(play["cards"])
    table.post("leave", 0)


def autoplay(table):
    state = table.post("create", solo=True, level=7, seconds=10, pace=2400)
    seq = state["seq"]
    table.post("autoplay", 0, seq=seq, enabled=True, status=409)
    table.post("autoplay", 0, seq=seq, round=2, enabled=True, status=409)
    table.post("autoplay", 0, seq=seq, round=1, status=400)
    time.sleep(.05)
    frozen = table.post("pause", 0, seq=seq, paused=True)
    on = table.post("autoplay", 0, seq=seq, round=1, enabled=True)
    assert on["autoplay"] == [True, False, False, False] and on["paused"]
    assert on["remaining_ms"] == on["turn_ms"] == 2400
    assert table.post("autoplay", 0, seq=seq, round=1, enabled=True) == on
    off = table.post("autoplay", 0, seq=on["seq"], round=1, enabled=False)
    assert not any(off["autoplay"]) and off["remaining_ms"] == frozen["remaining_ms"]
    table.post("autoplay", 0, seq=seq, round=1, enabled=True, status=409)
    active = table.post("pause", 0, seq=off["seq"], paused=False)
    on = table.post("autoplay", 0, seq=active["seq"], round=1, enabled=True)
    table.post("act", 0, seq=on["seq"], action="play", cards=on["hand"][:1], status=400)
    table.post("hint", 0, seq=on["seq"], status=400)
    table.post("leave", 0)

    lobby = table.post("create", level=2, seconds=0, pace=120)
    table.post("autoplay", 0, seq=lobby["seq"], round=1, enabled=True, status=400)
    for seat in (1, 2, 3):
        lobby = table.post("join", seat=seat)
    start = table.post("start", 0, seq=lobby["seq"])
    # Even a supplied seat index must not grant control of someone else's hand.
    first = start["turn"]
    order = [(first + n) % 4 for n in (1, 2, 3, 0)]
    for i, seat in enumerate(order):
        state = table.post("autoplay", seat, seq=start["seq"], round=1, enabled=True, seat=first)
        assert state["autoplay"] == [s in order[:i + 1] for s in range(4)]
    # The server runs the whole deal, even with clients only observing.
    deadline = time.monotonic() + 90
    while state["phase"] != "round_end":
        assert time.monotonic() < deadline
        time.sleep(.25)
        state = table.post("state", 0)
    for event in state["events"]:
        assert not event.get("timeout")
        assert bool(event.get("autoplay")) == (event["action"] in ("play", "pass"))
    for view in table.views():
        assert all(step["autoplay"] and not step.get("timeout") for step in view["review"])
    table.post("autoplay", 0, seq=state["seq"], round=1, enabled=True, status=400)
    # Ready state is tied to the occupied seat. The last waiting player
    # leaving triggers a new deal and transfers ownership to a remaining human.
    table.post("next", 0, seq=state["seq"], round=1)
    table.post("leave", 0)
    waiting = table.post("state", 1)
    assert waiting["owner"] == 1 and not any(waiting["ready"])
    for seat in (2, 3):
        waiting = table.post("next", seat, seq=state["seq"], round=1)
    assert waiting["ready"] == [False, False, True, True]
    table.post("leave", 1)
    nxt = table.post("state", 2)
    assert nxt["owner"] == 2 and nxt["round"] == 2 and not any(nxt["autoplay"])
    table.post("autoplay", 2, seq=nxt["seq"], round=1, enabled=True, status=409)
    table.post("autoplay", 2, seq=state["seq"], round=2, enabled=True, status=409)
    table.post("autoplay", 2, seq=nxt["seq"], round=2, enabled=True)
    table.post("leave", 2)
    remaining = table.post("state", 3)
    assert remaining["owner"] == 3 and not any(remaining["autoplay"])
    table.post("leave", 3)


def clocks(table):
    for invalid in (1, 4, 181):
        table.post("create", level=2, seconds=invalid, status=400)
    live = table.post("create", level=2, solo=True)
    assert live["seconds"] == 0 and live["turn_ms"] is None and not live["paused"]
    assert live["remaining_ms"] is None
    table.post("clock", 0, seq=live["seq"], status=400)
    table.post("clock", 0, seq=live["seq"], seconds=2, status=400)
    active = table.post("clock", 0, seq=live["seq"], seconds=10)
    assert active["turn_ms"] == 10000 and 0 < active["remaining_ms"] <= 10000
    time.sleep(0.06)
    speed = table.post("pace", 0, seq=active["seq"], pace=2400)
    assert speed["remaining_ms"] < active["remaining_ms"]
    table.post("pause", 0, seq=active["seq"], paused=True, status=409)
    frozen = table.post("pause", 0, seq=speed["seq"], paused=True)
    assert frozen["paused"] and frozen["remaining_ms"] <= speed["remaining_ms"]
    time.sleep(0.07)
    assert table.post("state", 0) == frozen
    table.post("act", 0, seq=frozen["seq"], action="play", cards=frozen["hand"][:1], status=400)
    table.post("hint", 0, seq=frozen["seq"], status=400)
    longer = table.post("clock", 0, seq=frozen["seq"], seconds=20)
    assert longer["paused"] and longer["remaining_ms"] == frozen["remaining_ms"] + 10000
    resumed = table.post("pause", 0, seq=longer["seq"], paused=False)
    assert not resumed["paused"] and resumed["remaining_ms"] <= longer["remaining_ms"]
    bot = table.post("act", 0, seq=resumed["seq"], action="play", cards=frozen["hand"][:1])
    assert bot["turn_ms"] == bot["pace"] == 2400 and not bot["humans"][bot["turn"]]
    stopped = table.post("pause", 0, seq=bot["seq"], paused=True)
    faster = table.post("pace", 0, seq=stopped["seq"], pace=150)
    assert faster["turn_ms"] == 2400 and faster["remaining_ms"] == stopped["remaining_ms"]
    time.sleep(0.05)
    assert table.post("state", 0) == faster
    table.post("leave", 0)

    lobby = table.post("create", level=5, solo=False)
    assert lobby["seconds"] == 30 and lobby["turn_ms"] is None
    lobby = table.post("join", seat=1)
    table.post("clock", 1, seconds=5, seq=lobby["seq"], status=400)
    lobby = table.post("clock", 0, seconds=5, seq=lobby["seq"])
    for i in (2, 3):
        lobby = table.post("join", seat=i)
    first = table.post("start", 0, seq=lobby["seq"])
    assert first["turn_ms"] == 5000 and not first["paused"]
    table.post("pause", 0, seq=first["seq"], paused=True, status=400)
    table.post("clock", 0, seq=first["seq"], seconds=180, status=400)
    # Disconnect all clients for a whole turn. The server must act exactly
    # once and the seat should still belong to its original token.
    table.http.close()
    time.sleep(5.15)
    leadoff = first["turn"]
    current = table.post("state", leadoff)
    assert current["seq"] == first["seq"] + 1 and current["turn"] == (leadoff + 1) % 4
    assert len(current["events"]) == 1
    event = current["events"][0]
    assert event["timeout"] and event["seat"] == leadoff and event["action"] == "play"
    assert event["play"] == current["top"]
    table.post("act", leadoff, seq=first["seq"], action="play", cards=current["hand"][:1], status=409)
    table.unchanged(current)
    for i in range(4):
        table.post("leave", i)


def four_seat_match(table):
    match(table, friends=True)


def solo_match(table):
    match(table, friends=False)


def main(binary, include_solo):
    with subprocess.Popen(
        [str(Path(binary).resolve()), "--bind", "127.0.0.1:0"],
        stdout=subprocess.PIPE, encoding="utf-8",
    ) as server:
        try:
            url = urlsplit(server.stdout.readline().split()[1])
            assert url.hostname == "127.0.0.1" and url.port
            checks = [hand_limits, host_change, friends, solo, autoplay, clocks, four_seat_match]
            if include_solo:
                checks.append(solo_match)
            for check in checks:
                table = Table(url)
                try:
                    check(table)
                finally:
                    table.http.close()
            print("PASS live reports, hidden hands, four-seat replay, readiness, exchanges, AI control and clocks")
        finally:
            server.terminate()
            try:
                server.wait(timeout=3)
            except subprocess.TimeoutExpired:
                server.kill()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("binary", type=Path)
    parser.add_argument("--solo-match", action="store_true", help="also play against three timed bots")
    args = parser.parse_args()
    main(args.binary, args.solo_match)
