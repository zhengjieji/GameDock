"""MIT. Black-box room upgrades on private, temporary loopback processes.

python -B tests/room_upgrade.py OUTPUT.json OLD [NEXT ...] CURRENT

Only synthetic accounts are used. The JSON contains counts and public test
settings, never seat tickets, account material, room identifiers or cards.
"""
import argparse
from dataclasses import dataclass
import hashlib
import json
from pathlib import Path
import platform
import re
import subprocess

import security

USERS = ("alice", "bob")
RAKE = ("rake_bps", "rake_cap")
# street, sb, bb, ante, host buy-in, second seat buy-in, rake bps and cap
CASES = (
    ("preflop", 1, 2, 0, 80, 115, 0, 0),
    ("flop", 2, 5, 1, 325, 210, 375, 2),
    ("turn", 5, 10, 0, 1000, 875, 425, 5),
    ("river", 7, 13, 2, 1560, 1190, 550, 8),
)
SETTLED = ("finished", 3, 7, 2, 180, 140, 725, 9)


def check(condition, reason):
    if not condition:
        raise AssertionError(reason)


@dataclass(repr=False)
class Table:
    tickets: tuple
    views: tuple
    query: dict
    advice: dict
    actor: int

    @property
    def apply(self):
        return {key: self.query[key] for key in ("seq", "decision_id")}


class Upgrade(security.Security):
    def provision(self, action, name, *args):
        # Security normally provisions two additional role-testing accounts.
        if name in USERS:
            super().provision(action, name, *args)

    def start(self):
        # A renamed executable can share a version with the original build.
        # Identify its configuration namespace before opening the room store.
        env = {k: v for k, v in self.env.items()
               if not k.upper().startswith(("POKERLAB_", "RIVERROOM_"))}
        usage = subprocess.run([self.binary, "--help"], env=env, stdout=subprocess.PIPE,
                               stderr=subprocess.STDOUT, text=True, timeout=8).stdout
        match = re.search(r"Usage: (pokerlab|riverroom)\b", usage, re.IGNORECASE)
        check(match, "unrecognized server usage")
        prefix = match[1].upper()
        for suffix in ("ACCOUNTS", "STATE", "STATE_KEY_FILE"):
            env[f"{prefix}_{suffix}"] = self.env[f"POKERLAB_{suffix}"]
        self.proc = subprocess.Popen([self.binary, "--bind", "127.0.0.1:0"],
                                     stdout=subprocess.PIPE, text=True, env=env)
        banner = self.proc.stdout.readline().split()
        check(len(banner) >= 2 and banner[0].upper() == prefix and
              re.fullmatch(r"http://127\.0\.0\.1:[0-9]+", banner[1]), "unexpected server address")
        self.url = banner[1]
        health = self.api("health")
        check(health["status"] == "ok", "health check failed")
        self.version = health["version"]
        self.frame_rake = tuple(map(int, self.version.split(".")[:2])) >= (0, 13)

    def api(self, path, *args, **kwargs):
        try:
            return super().api(path, *args, **kwargs)
        except AssertionError:
            # The generic test helper includes a response preview on failures.
            # Do not expose any part of a private table or login response.
            raise AssertionError(f"unexpected response from {path}") from None

    def sign_in(self):
        self.sessions = tuple(self.login(name) for name in USERS)

    def seat(self, tickets, seat, path="state", body=None, want=200):
        return self.api(path, body, self.sessions[seat], tickets[seat], want=want)

    def pair(self, tickets):
        states = tuple(self.seat(tickets, i) for i in range(2))
        check(states[0]["seq"] == states[1]["seq"], "different public sequences")
        hands = [s["hand"] for s in states]
        check(hands[0]["board"] == hands[1]["board"]
              and hands[0]["actor"] == hands[1]["actor"]
              and hands[0]["log"] == hands[1]["log"], "different public hands")
        cards = hands[0]["board"].copy()
        for i, state in enumerate(states):
            check(state["me"] == i and state["host"] == (i == 0), "wrong seat or host")
            check(state["room"] == tickets[i]["room"], "wrong table")
            check(len(hands[i]["seats"][i]["cards"]) == 2, "own hole cards absent")
            cards.extend(hands[i]["seats"][i]["cards"])
            for frame in [hands[i], *state["replay"]]:
                for key in ("sb", "bb", "ante"):
                    check(frame[key] == state[key], "frame stakes differ from room")
                for key in RAKE:
                    if self.frame_rake:
                        check(type(frame.get(key)) is int and frame[key] == state[key],
                              "frame missing or changed the configured rake")
                    else:
                        check(key not in frame, "unexpected legacy frame format")
                if frame["street"] != "finished":
                    check(frame["rake"] == 0, "rake charged before settlement")
                if frame["street"] != "finished" or any(s["state"] == "folded" for s in frame["seats"]):
                    check(frame["seats"][1-i]["cards"] == [], "private cards leaked")
                check(frame["seats"][i]["roster_index"] == i, "roster changed")
                check(frame["seats"][i]["cards"] == hands[i]["seats"][i]["cards"],
                      "replay changed private cards")
            check((hands[i]["legal"] is not None) == (hands[i]["actor"] == i), "wrong action menu")
            self.api("state", session=self.sessions[1-i], seat=tickets[i], want=401)
        check(len(cards) == len(set(cards)), "invalid card ownership")
        return states

    def expected_views(self, previous):
        # Exactly two additions in 0.13. Derive them from the original room,
        # never from the server under test. All other fields, including the
        # actual fee, events, cards, deadlines and replay frames, must match.
        if not self.frame_rake:
            return previous
        def expected(state):
            amounts = {key: state[key] for key in RAKE}
            return dict(state, hand={**amounts, **state["hand"]},
                        replay=[{**amounts, **frame} for frame in state["replay"]])
        return tuple(expected(state) for state in previous)

    def deal(self, sb, bb, ante, first, second, rake_bps, rake_cap):
        settings = dict(security.TABLE, capacity=2, sb=sb, bb=bb, ante=ante,
                        rake_bps=rake_bps, rake_cap=rake_cap,
                        buy_in=first, min_buy_in=bb * 5, max_buy_in=bb * 200)
        host = self.api("create", settings, self.sessions[0])
        guest = self.api("join", dict(room=host["room"], name="Guest", buy_in=second), self.sessions[1])
        tickets = (host, guest)
        initial = self.seat(tickets, 0)
        state = self.seat(tickets, 0, "command", dict(seq=initial["seq"], action="start"))
        check(all(state[k] == settings[k] for k in ("sb", "bb", "ante", *RAKE)),
              "configured stakes or rake changed at deal")
        check([p["stack"] + p["paid"] for p in state["hand"]["seats"]] == [first, second],
              "wrong opening stacks")
        return tickets, state

    def settled_table(self):
        tickets, state = self.deal(*SETTLED[1:])
        # Each seat pays a dead ante of 2, 23 preflop and 56 on the flop.
        # A 7.25% fee on 162 would be 11, capped at 9 over the entire hand.
        for action, to in [("raise_to", 23), ("call", 0), ("raise_to", 17),
                           ("raise_to", 56), ("call", 0)] + [("check", 0)] * 4:
            state = self.seat(tickets, state["hand"]["actor"], "command",
                              dict(seq=state["seq"], action=action, to=to))
        views = self.pair(tickets)
        for view in views:
            hand = view["hand"]
            check(hand["street"] == "finished" and hand["pot"] == 162 and hand["rake"] == 9
                  and sum(hand["payouts"]) == 153, "wrong original settlement")
            replay = view["replay"]
            check({f["street"] for f in replay} == {c[0] for c in (*CASES, SETTLED)}
                  and replay[-1]["rake"] == 9 and replay[-1]["payouts"] == hand["payouts"],
                  "incomplete original replay")
        return tickets, views

    def open_table(self, index, street, sb, bb, ante, first, second, rake_bps, rake_cap):
        tickets, state = self.deal(sb, bb, ante, first, second, rake_bps, rake_cap)
        # Exactly one call and one BB check to reach the flop. Both players
        # then check each round until the target street begins.
        for action in (["call", "check"] + ["check"] * 4)[:2*index]:
            who = state["hand"]["actor"]
            state = self.seat(tickets, who, "command", dict(seq=state["seq"], action=action))
        views = self.pair(tickets)
        hand = views[0]["hand"]
        check(hand["street"] == street and len(hand["board"]) == (0, 3, 4, 5)[index],
              "wrong test street")
        check((hand["sb"], hand["bb"], hand["ante"]) == (sb, bb, ante), "wrong stakes")
        check([p["stack"] + p["paid"] for p in hand["seats"]] == [first, second], "wrong buy-ins")
        actor = hand["actor"]
        check(actor == int(index != 0), "unexpected heads-up betting order")
        query = dict(seq=state["seq"], decision_id=f"upgrade_{index}", max_samples=16,
                     budget_ms=1500, use_book=index % 2 == 0)
        advice = self.seat(tickets, actor, "decisions", query)
        check(advice["source"] == "rollout" and advice["samples"] == query["max_samples"]
              and advice["version"] == self.version, "original advice missing")
        check(advice["seq"] == query["seq"] and advice["decision_id"] == query["decision_id"],
              "advice associated with wrong turn")
        choice = advice["actions"][advice["selected"]]
        check(all(advice[key] == choice[key] for key in ("action", "to")), "invalid selected action")
        return Table(tickets, views, query, advice, actor)

    def verify_pending(self, table):
        i = table.actor
        check(self.pair(table.tickets) == self.expected_views(table.views), "pre-apply seat view changed")
        self.api("decisions", table.query, self.sessions[1-i], table.tickets[i], want=401)
        self.seat(table.tickets, 1-i, "decisions", table.query, want=409)
        self.seat(table.tickets, i, "decisions", dict(table.query, max_samples=17), want=409)
        # Full equality includes original version, random seed, time, EV and all
        # candidate actions. A recomputation would not preserve these values.
        check(self.seat(table.tickets, i, "decisions", table.query) == table.advice,
              "advice was recomputed or changed")

    def reject_replay(self, table):
        self.seat(table.tickets, table.actor, "decisions/apply", table.apply, want=409)
        self.seat(table.tickets, table.actor, "decisions", table.query, want=409)
        check(self.pair(table.tickets) == table.views, "replay changed state")

    def apply_once(self, table):
        actor = table.actor
        before = table.views[actor]
        hand = before["hand"]
        move = table.advice["action"]
        player = hand["seats"][actor]
        # Check the actor and exact target in the first new public log entry.
        if move in ("check", "fold"):
            text = move + "s"
        elif move == "call":
            text = f"calls {hand['legal']['call_add']}"
        else:
            check(move in ("all_in", "raise_to"), "unknown action")
            maximum = player["stack"] + player["bet"]
            total = maximum if move == "all_in" else table.advice["to"]
            verb = "raises to" if hand["street"] == "preflop" else "bets"
            text = f"{verb} {total}" + (" (all-in)" if total == maximum else "")
        self.seat(table.tickets, 1-actor, "decisions/apply", table.apply, want=409)
        after = self.seat(table.tickets, actor, "decisions/apply", table.apply)
        check(after["seq"] == before["seq"] + 1, "application did not advance once")
        check(after["hand"]["log"][len(hand["log"])] == f"Seat {actor+1} {text}",
              "applied action differs from cached selection")
        table.views = self.pair(table.tickets)
        check(table.views[actor] == after, "application response inconsistent")
        self.reject_replay(table)

    def waiting(self, added=False):
        state = self.api("state", session=self.sessions[0], seat=self.lobby)
        expected = ["human"] + ["book"] * 7 + (["hybrid"] if added else [])
        check(state["hand"] is None and state["capacity"] == 9
              and [p["kind"] for p in state["players"]] == expected, "waiting roster changed")
        self.api("state", session=self.sessions[1], seat=self.lobby, want=401)
        return state

    def stage(self):
        check(len(list(self.state.glob("*.rr1"))) == 6, "missing saved room")
        check(self.pair(self.finished_tickets) == self.expected_views(self.finished_views),
              "settled hand or replay changed")
        return dict(version=self.version, sha256=hashlib.sha256(self.binary.read_bytes()).hexdigest(),
                    preserved_seat_views=10, identical_cached_decisions=4, waiting_book_bots=7,
                    replay_frames_per_seat=len(self.finished_views[0]["replay"]),
                    frame_rake_metadata=self.frame_rake)

    def verify_logout(self):
        for i in range(2):
            self.api("state", session=self.sessions[i], seat=self.tables[0].tickets[i], want=401)

    def trial(self, programs):
        self.binary = programs[0]
        self.setUp()
        self.sign_in()
        self.tables = [self.open_table(i, *case) for i, case in enumerate(CASES)]
        self.finished_tickets, self.finished_views = self.settled_table()
        self.lobby = self.api("create", dict(security.TABLE, capacity=9, bots=7, bot_kind="book"),
                              self.sessions[0])
        roster = self.waiting()
        for table in self.tables:
            self.verify_pending(table)
        stages = [self.stage()]
        for program in programs[1:]:
            self.stop()
            self.binary = program
            self.start()
            self.verify_logout()
            self.sign_in()
            check(self.waiting() == roster, "waiting room changed")
            for table in self.tables:
                self.verify_pending(table)
            stages.append(dict(self.stage(), invalidated_sessions=2))

        for table in self.tables:
            self.apply_once(table)
        finished = self.pair(self.finished_tickets)
        check(finished == self.expected_views(self.finished_views), "applying advice changed another room")
        joined = self.api("command", dict(seq=roster["seq"], action="add_bot", kind="hybrid"),
                          self.sessions[0], self.lobby)
        check(joined["seq"] == roster["seq"]+1 and self.waiting(added=True) == joined,
              "eighth bot was not added")
        self.stop()
        previous_keys = self.keys.copy()
        for name in USERS:
            self.provision("rotate", name)
        self.start()
        self.verify_logout()
        for name in USERS:
            self.api("auth/session", dict(username=name, key=previous_keys[name]), want=401)
        self.sign_in()
        for table in self.tables:
            self.reject_replay(table)
        check(self.pair(self.finished_tickets) == finished, "settled replay changed after key rotation")
        check(self.waiting(added=True) == joined, "hybrid roster did not persist")
        check(self.version == stages[-1]["version"], "unexpected final restart")
        return dict(passed=True, platform=platform.system(), stages=stages,
                    forced_restarts=len(programs), rooms=6, seat_isolation=True,
                    tables=[dict(street=s, sb=sb, bb=bb, ante=ante, buy_ins=[a, b],
                                 rake_bps=bps, rake_cap=cap)
                            for s, sb, bb, ante, a, b, bps, cap in (*CASES, SETTLED)],
                    settlement=dict(pot=162, rake=9, awarded=153),
                    after_upgrade=dict(applied_once=4, rejected_immediate_replays=4,
                                       waiting_book_bots=7, waiting_hybrid_bots=1),
                    after_rotation=dict(invalidated_sessions=2, rejected_old_login_keys=2,
                                        accepted_new_login_keys=2, rejected_replays=4,
                                        unchanged_seat_views=10, preserved_bot_roster=True))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("output", type=Path)
    parser.add_argument("old", type=Path)
    parser.add_argument("next", metavar="NEXT", nargs="*", type=Path)
    parser.add_argument("current", type=Path)
    args = parser.parse_args()
    programs = [p.resolve(strict=True) for p in (args.old, *args.next, args.current)]
    check(args.output.resolve() not in programs, "report cannot overwrite a binary")
    test = Upgrade()
    try:
        report = test.trial(programs)
    finally:
        check(test.doCleanups(), "failed to clean local processes or temporary state")
    args.output.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
    print("Room upgrade passed", " -> ".join(s["version"] for s in report["stages"]))


if __name__ == "__main__":
    main()
