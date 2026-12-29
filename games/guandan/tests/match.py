"""Validate a complete match on a running server, from two through ace."""

from collections import Counter
import time


def play_deal(table, state, friends):
    plans = {}
    deadline = time.monotonic() + 120
    while not state["phase"].endswith("_end"):
        assert time.monotonic() < deadline, (state["round"], state["phase"], state["turn"])
        seat, seq, phase = state["turn"], state["seq"], state["phase"]
        if not state["humans"][seat]:
            # Let the normal server clock drive the three bots.
            time.sleep((state["remaining_ms"] + 2) / 1000)
            state = table.post("state", 0)
            continue
        if state["me"] != seat:
            state = table.post("state", seat)
            assert state["seq"] == seq
        if phase in ("tribute", "return"):
            assert set(state["options"]) <= set(state["hand"])
            command = dict(action=phase, cards=[state["options"][0]])
        else:
            assert phase == "play" and not state["options"]
            if not friends:
                hints = table.post("hint", seat, seq=seq)
                play = hints[0]["play"]
            elif state["top"]:
                play = None
            else:
                # Each leader plays their arrangement while the other seats pass.
                # This forces a wind, two exits and double tribute or resistance.
                if seat not in plans:
                    plans[seat] = table.post("arrange", level=state["level"], cards=state["hand"])["groups"]
                play = plans[seat].pop()
            if play:
                assert set(play["cards"]) <= set(state["hand"])
                command = dict(action="play", **play)
            else:
                assert state["top"] is not None
                command = dict(action="pass")
        state = table.post("act", seat, seq=seq, **command)
        assert state["seq"] == seq + 1
    return state


def check_opening(events, previous):
    first = next(i for i, e in enumerate(events) if e["action"] == "play")
    lead = events[first]["seat"]
    if not previous:
        assert first == 0
        return
    double = len(previous) == 2
    payers = {(seat + 1) % 4 for seat in previous} if double else {previous[-1]}
    if events[0]["action"] == "resist":
        assert first == 1 and events[0]["seat"] in payers
        assert lead == events[0]["to"] == previous[0]
        return
    n = len(payers)
    gifts, returns = events[:n], events[n:first]
    assert [e["action"] for e in events[:first]] == ["tribute"] * n + ["return"] * n
    assert {e["seat"] for e in gifts} == payers
    assert {e["to"] for e in gifts} == set(previous[:n])
    assert {(e["seat"], e["to"]) for e in gifts} == {(e["to"], e["seat"]) for e in returns}
    assert all(e["play"]["kind"] == "single" for e in events[:first])
    strongest = max(gifts, key=lambda e: e["play"]["high"])
    assert strongest["to"] == previous[0] and strongest["seat"] == lead


def check_deal(table, state, previous, levels, views):
    events = state["events"]
    check_opening(events, previous)
    left, reports, finish, played = [27] * 4, [None] * 4, [], set()
    for event in events:
        assert not event.get("timeout")
        seat, announcement = event["seat"], None
        if event["action"] == "play":
            cards = event["play"]["cards"]
            assert cards and len(cards) == len(set(cards)) and played.isdisjoint(cards)
            played.update(cards)
            left[seat] -= len(cards)
            assert left[seat] >= 0
            if not left[seat]:
                finish.append(seat)
                reports[seat] = None
            elif left[seat] <= 10:
                reports[seat] = announcement = left[seat]
        assert event.get("report") == announcement
    assert state["reports"] == reports
    hands = state["end_hands"]
    for view in views:
        assert view["end_hands"] == hands and view["hand"] == hands[view["me"]]
        assert view["end_groups"] == state["end_groups"]
    # Compare the exact pile, physical card and substitution order with the
    # live Balanced command, including on the deal that passes ace.
    prior = [c for e in events if e["action"] == "play" for c in e["play"]["cards"]]
    for hand, groups in zip(hands, state["end_groups"]):
        if not hand:
            assert groups == []
            continue
        balanced = table.post("arrange", cards=hand, played=prior, level=state["level"], mode="balanced")
        assert groups == balanced["groups"]
        for group in groups:
            assert group in table.post("resolve", cards=group["cards"], level=state["level"])
    assert [len(hand) for hand in hands] == left
    assert sorted([*played, *(card for hand in hands for card in hand)]) == list(range(108))
    if len(finish) == 3:
        finish.append(left.index(max(left)))
    assert state["finish"] == finish
    team = finish[0] % 2
    assert state["winner"] == team
    if len(finish) == 2:
        assert finish[1] % 2 == team
        gain = 3
    else:
        assert len(finish) == 4 and finish[1] % 2 != team
        gain = 2 if finish[2] % 2 == team else 1
    passed = state["level"] == levels[team] == 14 and gain >= 2
    assert state["phase"] == ("match_end" if passed else "round_end")
    levels[team] = min(14, levels[team] + gain)
    assert state["levels"] == levels


def check_review(view):
    events, seat = view["events"], view["me"]
    indices = [i for i, e in enumerate(events) if e["seat"] == seat and e["action"] in ("play", "pass")]
    assert [step["index"] for step in view["review"]] == indices
    assert len(view["advice"]) == len(indices)
    # Rewind from the revealed cards, including both sides of every exchange.
    hands = [set(hand) for hand in view["end_hands"]]
    by_event = {step["index"]: step for step in view["review"]}
    for i in reversed(range(len(events))):
        e = events[i]
        if e["action"] in ("play", "tribute", "return"):
            for card in e["play"]["cards"]:
                if e["action"] != "play":
                    hands[e["to"]].remove(card)
                assert all(card not in hand for hand in hands)
                hands[e["seat"]].add(card)
        if i in by_event:
            assert hands[seat] == set(by_event[i]["hand"])
    assert all(len(hand) == 27 for hand in hands)
    assert set.union(*hands) == set(range(108))
    for step, advice in zip(view["review"], view["advice"]):
        assert step["seat"] == seat and step["level"] == view["level"]
        assert step["actual"] == events[step["index"]]["play"] == step["assessment"]["play"]
        assert advice and advice[0]["reason"]


def match(table, friends):
    state = table.post("create", level=2, solo=not friends, pace=120, seconds=0)
    if friends:
        for seat in (1, 2, 3):
            state = table.post("join", seat=seat)
        state = table.post("start", 0, seq=state["seq"])
    previous, levels, counts = [], [2, 2], Counter()
    for number in range(1, 51):
        expected = levels[previous[0] % 2] if previous else 2
        assert state["round"] == number and state["level"] == expected
        assert state["levels"] == levels and len(state["hand"]) == 27
        assert state["reports"] == [None] * 4 and not state["finish"]
        assert state["humans"] == [True, friends, friends, friends]
        end = play_deal(table, state, friends)
        views = table.views() if friends else [end]
        check_deal(table, end, previous, levels, views)
        counts.update(e["action"] for e in end["events"])
        for view in views:
            check_review(view)
        previous = end["finish"]
        if friends:
            assert len(previous) == 2
        print(f"Deal {number}: level {expected}, finish {previous}, levels {levels}", flush=True)
        if end["phase"] == "match_end":
            table.post("next", 0, seq=end["seq"], round=number, status=400)
            assert counts["tribute"] == counts["return"]
            print("PASS", "friends" if friends else "solo", "2 through ace", dict(counts))
            return
        if friends:
            for i, seat in enumerate((3, 0, 1, 2), 1):
                state = table.post("next", seat, seq=end["seq"], round=number)
                if i < 4:
                    assert sum(state["ready"]) == i and state["end_hands"] == end["end_hands"]
        else:
            state = table.post("next", 0, seq=end["seq"])
    raise AssertionError("Neither team passed ace in 50 deals")
