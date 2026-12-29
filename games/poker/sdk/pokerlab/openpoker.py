"""Opt-in Open Poker public league V2 adapter. No account or profile API."""
import json
import http.client
import os
import re
import time
import uuid
from datetime import datetime

from websockets.exceptions import ConnectionClosed
from websockets.sync.client import connect

from .client import ApiError, Client, cautious


def equity_policy(*, port=8787, samples=4000):
    """Monte Carlo heuristic against uniform random hands, with a loopback-only estimator."""
    if type(port) is not int or not 1 <= port <= 65535:
        raise ValueError("Expected a local port")
    if type(samples) is not int or not 2 <= samples <= 150_000:
        raise ValueError("Expected 2–150000 samples")
    local = Client(f"http://127.0.0.1:{port}", timeout=1)

    def choose(view):
        seats, legal = view["seats"], view["legal"]
        hole = seats[view["actor"]]["cards"]
        board = view["board"]
        players = sum(s["state"] in ("active", "all_in") for s in seats)
        known = hole + board
        if (len(hole) != 2 or len(board) not in (0, 3, 4, 5) or not 2 <= players <= 9
                or not all(isinstance(c, str) and re.fullmatch("[2-9TJQKA][cdhs]", c) for c in known)
                or len(set(known)) != len(known)):
            return cautious(view)
        # No tokens, table identifiers, player metadata, or opponent cards.
        try:
            estimate = local.study("equity", dict(hero="".join(hole), board=board,
                                                  players=players, samples=samples, seed=42))
            equity, error = estimate["equity"], estimate["se"]
            if not (0 <= equity <= 1 and 0 <= error <= 1):
                return cautious(view)
        except (ApiError, OSError, http.client.HTTPException, KeyError, ValueError, TypeError):
            return cautious(view)
        conservative = equity - 2 * error
        low, high = legal["min_raise_to"], legal["max_raise_to"]
        if (conservative >= 0.70 and type(low) is int and type(high) is int
                and 0 < low <= high):
            return {"action": "raise_to", "to": low}
        if legal["check"]:
            return {"action": "check"}
        call, pot = legal["call_add"], view["pot"]
        if type(call) is int and call > 0 and type(pot) is int and pot >= 0:
            if conservative >= call / (pot + call):
                return {"action": "call"}
        return {"action": "fold"}

    return choose


def _allowed(action, amount, choices):
    if action not in ("check", "fold", "call", "raise", "all_in") or action not in choices:
        return False
    if action != "raise":
        return amount is None
    lo, hi = choices[action].get("min"), choices[action].get("max")
    return all(type(n) is int for n in (lo, amount, hi)) and 0 < lo <= amount <= hi


class Bridge:
    """One connection and table at a time. Only live turn authority can produce an action."""
    def __init__(self, policy=cautious, buy_in=2000, *, clock=time.time, monotonic=time.monotonic):
        if type(buy_in) is not int or not 1000 <= buy_in <= 5000:
            raise ValueError("Expected 1000–5000 virtual chips")
        self.policy, self.buy_in, self.clock = policy, buy_in, clock
        self.monotonic = monotonic
        self.table = self.seat = None
        self.seq = -1
        self.syncing = self.stopped = False
        self._new_hand(None)

    def _new_hand(self, hand):
        self.hand = hand
        self.holes = []
        self.dealer = None
        self.sb, self.bb = 10, 20
        self.acted = {}
        self.expiries = {}
        self.monotonic_expiries = {}
        self.expired = set()
        self.folded = set()
        self.excluded = set()
        self.acknowledged = set()
        self.rejected = set()
        self.pending = None

    def _sync(self):
        if self.table is None:
            raise ValueError("Cannot resync before table assignment")
        self.syncing = True
        req = {"type": "resync_request", "table_id": self.table}
        if self.seq >= 0:
            req["last_table_seq"] = self.seq
        return req

    def _state(self, event):
        hero = event.get("hero") or {}
        if hero.get("seat") is not None:
            self.seat = hero["seat"]
        if hero.get("hole_cards"):
            self.holes = hero["hole_cards"]
        self.dealer = event.get("dealer_seat", self.dealer)
        self.sb = event.get("small_blind", self.sb)
        self.bb = event.get("big_blind", self.bb)
        for p in event.get("seats", []):
            if p.get("in_hand") is False:
                self.excluded.add(p["seat"])
            elif p.get("in_hand"):
                self.excluded.discard(p["seat"])
            if p.get("folded"):
                self.folded.add(p["seat"])
            elif p.get("folded") is False:
                self.folded.discard(p["seat"])

    def _receipt(self, event, *, replay=False):
        # A receipt can arrive before resync, after newer game state, or in
        # the replay. Only correlate it with an action sent on this hand.
        if (event.get("table_id") not in (None, self.table)
                or event.get("hand_id") not in (None, self.hand)):
            return False
        rejected = event["type"] == "action_rejected"
        action_id = event.get("client_action_id")
        if rejected and not replay and not action_id:
            action_id = self.pending
        if not action_id or not any(
                sent["client_action_id"] == action_id
                and event.get("turn_token") in (None, token)
                for token, sent in self.acted.items()):
            return False
        (self.rejected if rejected else self.acknowledged).add(action_id)
        if self.pending == action_id:
            self.pending = None
        return True

    def _note_deadline(self, token, timestamp):
        # Budget 44 seconds from the earliest known turn start. Preserve the
        # elapsed-time bound even if UTC moves backwards during a reconnect.
        if not token or token in self.expired:
            return
        now, tick = self.clock(), self.monotonic()
        if token not in self.expiries:
            self.expiries[token] = now + 44
            self.monotonic_expiries[token] = tick + 44
        if timestamp:
            deadline = datetime.fromisoformat(timestamp).timestamp() + 44
            self.expiries[token] = min(self.expiries[token], deadline)
        self.monotonic_expiries[token] = min(
            self.monotonic_expiries[token], tick + (self.expiries[token] - now))
        if now >= self.expiries[token] or tick >= self.monotonic_expiries[token]:
            self.expired.add(token)

    def _act(self, msg, hero, resync):
        token = hero.get("turn_token")
        choices = {x["action"]: x for x in hero.get("valid_actions") or []}
        if not token or not choices or not self.hand:
            return None if resync else self._sync()
        # Live turn timestamps were recorded before sequence filtering.
        self._note_deadline(token, msg.get("ts") if resync else None)
        if token in self.expired:
            return None
        if token in self.acted:
            old = self.acted[token]
            if (resync and old["client_action_id"] not in self.acknowledged | self.rejected
                    and _allowed(old["action"], old.get("amount"), choices)):
                self.pending = old["client_action_id"]
                return old.copy()  # same turn, exact idempotent retry
            return None
        rows = msg.get("seats") if resync else msg.get("players")
        rows = [p for p in (rows or []) if p.get("status") != "empty"]
        ids = [p["seat"] for p in rows]
        if self.seat not in ids or len(self.holes) != 2:
            return None if resync else self._sync()
        board = msg.get("board" if resync else "community_cards") or []
        raise_info = choices.get("raise", {})
        low, high = raise_info.get("min"), raise_info.get("max")
        legal = {"check": "check" in choices, "call_add": choices.get("call", {}).get("amount") or 0,
                 "min_raise_to": low, "max_raise_to": high, "all_in": "all_in" in choices,
                 "fold": "fold" in choices}
        seats = []
        for p in rows:
            folded = (p["seat"] in self.folded or p["seat"] in self.excluded
                      or p.get("in_hand") is False or p.get("folded") is True)
            seats.append({"stack": p["stack"], "bet": p.get("bet"), "paid": None,
                          "state": "folded" if folded else "active" if p["stack"] else "all_in",
                          "cards": list(self.holes) if p["seat"] == self.seat else []})
        view = {"actor": ids.index(self.seat), "pot": msg["pot"], "board": list(board),
                "button": ids.index(self.dealer) if self.dealer in ids else None,
                "street": {0: "preflop", 3: "flop", 4: "turn", 5: "river"}[len(board)],
                "sb": self.sb, "bb": self.bb, "ante": 0, "seats": seats, "legal": legal}
        choice = self.policy(view)
        self._note_deadline(token, None)
        if token in self.expired:
            return None
        action = choice["action"]
        if action == "raise_to":
            action = "raise"
        amount = choice.get("to") if action == "raise" else None
        if not _allowed(action, amount, choices):
            raise ValueError("Policy selected an unavailable action")
        reply = {"type": "action", "action": action, "hand_id": self.hand,
                 "client_action_id": uuid.uuid4().hex, "turn_token": token}
        if action == "raise":
            reply["amount"] = amount
        self.pending = reply["client_action_id"]
        self.acted[token] = reply.copy()
        return reply

    def receive(self, event):
        """Feed one decoded message. Returns the next outbound object or None."""
        kind = event["type"]
        if self.stopped:
            return None
        if kind == "connected":
            return self._sync() if self.table else {"type": "join_lobby", "buy_in": self.buy_in}
        if kind == "table_joined":
            if event["table_id"] != self.table:
                self._new_hand(None)
                self.seq = -1
            self.table, self.seat = event["table_id"], event["seat"]
        if event.get("table_id") not in (None, self.table):
            return None
        if kind in ("season_ended", "busted", "table_closed", "auto_rebuy_scheduled"):
            self.stopped = True
            self._new_hand(None)
            return None
        if kind == "error":
            raise RuntimeError("Public league rejected the connection or request")
        if kind == "action_ack":
            self._receipt(event)
            return None
        if kind == "action_rejected":
            if event.get("hand_id") not in (None, self.hand):
                return None
            if not self._receipt(event) and event.get("client_action_id"):
                return None
            if event["code"] in ("stale_hand_action", "stale_turn_token", "not_your_turn"):
                return self._sync() if not self.syncing else None
            raise RuntimeError("Public league rejected the action")
        recovery = kind == "resync_response"
        if kind == "your_turn" and self.hand and event.get("hand_id") == self.hand:
            self._note_deadline(event.get("turn_token"), event.get("ts"))
        if recovery:
            # Never dispatch historical turns. A replay may suppress a retry
            # even when the snapshot itself is a duplicate.
            for item in event.get("replayed_events", []):
                if item.get("type") in ("action_ack", "action_rejected"):
                    self._receipt(item, replay=True)
                elif (item.get("type") == "your_turn" and self.hand
                      and item.get("table_id") in (None, self.table)
                      and item.get("hand_id") == self.hand and item.get("ts")):
                    self._note_deadline(item.get("turn_token"), item["ts"])
        if self.syncing and not recovery:
            return None
        seq = event.get("to_table_seq" if recovery else "table_seq")
        if seq is not None:
            if seq < self.seq or (seq == self.seq and not (recovery and self.syncing)):
                return None
            self.seq = seq
        if recovery:
            self.syncing = False
            if event.get("role") == "spectator":
                self.stopped = True
                return None
            snap = event["snapshot"]
            hand = snap.get("hand_id") or event.get("hand_id")
            if not hand or snap.get("street") == "idle":
                self._new_hand(None)
                return None
            new_hand = hand != self.hand
            if new_hand:
                self._new_hand(hand)
            # Historical events never grant action authority.
            for item in event.get("replayed_events", []):
                if item.get("table_id") not in (None, self.table) or item.get("hand_id") != hand:
                    continue
                if new_hand and item.get("type") == "your_turn" and item.get("ts"):
                    self._note_deadline(item.get("turn_token"), item["ts"])
                if item.get("type") == "player_action" and item.get("action") == "fold":
                    self.folded.add(item["seat"])
            self._state(snap)
            hero = snap.get("hero") or {}
            if hero.get("seat") is not None and snap.get("actor_seat") == hero["seat"]:
                return self._act(snap, hero, True)
            return None
        if kind == "hand_start":
            if event["hand_id"] != self.hand:
                self._new_hand(event["hand_id"])
            self.seat = event.get("seat", self.seat)
            self.dealer = event.get("dealer_seat")
            self._state(event.get("blinds") or {})
        elif kind == "table_state":
            if event.get("hand_id") and self.hand != event["hand_id"]:
                self._new_hand(event["hand_id"])
            self._state(event)
        elif event.get("hand_id") not in (None, self.hand):
            return self._sync() if kind == "your_turn" else None
        elif kind == "hole_cards":
            self.holes = event["cards"]
        elif kind == "player_action" and event["action"] == "fold":
            self.folded.add(event["seat"])
        elif kind == "your_turn":
            return self._act(event, event, False) if event.get("hand_id") else self._sync()
        elif kind == "hand_result":
            self._new_hand(None)
        return None


def public_league(*, opt_in=False, policy=cautious, buy_in=2000):
    """Explicit opt-in only. Connect to the fixed official public virtual-chip endpoint."""
    if opt_in is not True:
        raise ValueError("Public league requires explicit opt-in")
    key = os.environ.get("OPENPOKER_API_KEY")
    if not key or not key.isascii() or not key.isprintable():
        raise ValueError("Set OPENPOKER_API_KEY first")
    bridge = Bridge(policy, buy_in)
    def open_socket():
        return connect("wss://openpoker.ai/ws", proxy=None, open_timeout=8,
                       additional_headers={"Authorization": "Bearer " + key})
    _transport(bridge, open_socket)


def _transport(bridge, open_socket, retry_delay=7):
    """Shared message loop. Offline fixtures provide a local socket without authentication."""
    disconnected = None
    while not bridge.stopped:
        try:
            with open_socket() as ws:
                while not bridge.stopped:
                    event = json.loads(ws.recv())
                    reply = bridge.receive(event)
                    if event["type"] == "resync_response":
                        disconnected = None
                    if reply:
                        ws.send(json.dumps(reply))
        except (OSError, ConnectionClosed) as exc:
            if isinstance(exc, ConnectionClosed) and exc.rcvd and exc.rcvd.code in (1000, 4001):
                raise
            if not bridge.table:
                raise
            disconnected = disconnected or time.monotonic()
            if time.monotonic() - disconnected > 104:
                raise TimeoutError("Reconnect window exhausted") from exc
            time.sleep(retry_delay)
