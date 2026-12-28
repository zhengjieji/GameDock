"""80 simultaneous seat streams against one fresh loopback-only PokerLab server.

Set POKERLAB_BIN and install the SDK dependencies. Run with
python -B tests/connected_tables.py --output report.json
"""
import argparse
import asyncio
from collections import Counter
from hashlib import sha256
from http.client import HTTPConnection
from itertools import combinations
import json
import os
from pathlib import Path
import platform
import re
import subprocess
import tempfile
from time import perf_counter
from urllib.parse import urlsplit

import websockets
from websockets.asyncio.client import connect
from websockets.protocol import State

from acceptance import rank5


SIZES = (2, 3, 6, 9)
STAKES = ((1, 2, 0), (2, 5, 1), (5, 10, 0), (7, 13, 2))
CARD = re.compile("[2-9TJQKA][cdhs]")


def check(ok, what):
    if not ok:
        raise AssertionError(what)


def request(port, route, body=None, seat=None, status=200):
    headers = {"Content-Type": "application/json"}
    if seat:
        headers.update({"X-Room": seat["room"], "X-Token": seat["token"]})
    conn = HTTPConnection("127.0.0.1", port, timeout=8)
    try:
        data = None if body is None else json.dumps(body).encode()
        conn.request("POST" if data else "GET", "/api/" + route, data, headers)
        res = conn.getresponse()
        check(res.status == status, f"{route} returned {res.status}, expected {status}")
        return json.loads(res.read())
    finally:
        conn.close()


def payout(hand, holes, survivors):
    """Independent showdown comparison, including ties. No side pots in these deals."""
    pot, board = hand["pot"], hand["board"]
    seats = hand["seats"]
    contenders = [i for i, s in enumerate(seats) if s["state"] != "folded"]
    check(len(contenders) == survivors, "wrong number of surviving players")
    check(len(board) == (0 if survivors == 1 else 5), "wrong number of board cards")
    check(len({seats[i]["paid"] for i in contenders}) == 1, "expected a single pot")
    if survivors > 1:
        scores = {i: max(map(rank5, combinations(holes[i] + board, 5))) for i in contenders}
        contenders = [i for i in contenders if scores[i] == max(scores.values())]
    contenders.sort(key=lambda i: (i - hand["button"] - 1) % len(seats))
    share, odd = divmod(pot, len(contenders))
    result = [0] * len(seats)
    for offset, i in enumerate(contenders):
        result[i] = share + (offset < odd)
    check(hand["rake"] == 0 and hand["payouts"] == result, "incorrect settlement")


class Table:
    def __init__(self, port, n, stakes):
        self.port, self.n, self.stakes = port, n, stakes
        self.buy_ins = [(80 + 3*i) * stakes[1] for i in range(n)]
        self.tickets, self.sockets, self.views = [], [], []
        self.frames = self.replay_frames = 0
        self.actions = Counter()
        self.seq = n  # one successful join per seat, including host

    async def seat_players(self):
        sb, bb, ante = self.stakes
        config = dict(capacity=self.n, bots=0, sb=sb, bb=bb, ante=ante,
                      min_buy_in=10*bb, max_buy_in=200*bb)
        for i, chips in enumerate(self.buy_ins):
            details = config if i == 0 else {"room": self.tickets[0]["room"]}
            ticket = await asyncio.to_thread(request, self.port, "join" if i else "create",
                                             dict(details, name=f"Seat{i}", buy_in=chips))
            self.tickets.append(ticket)
        check(len({t["token"] for t in self.tickets}) == self.n, "duplicate seat ticket")

    async def open_streams(self):
        async def subscribe(ticket):
            ws = await connect(f"ws://127.0.0.1:{self.port}/api/ws", proxy=None,
                               open_timeout=8, close_timeout=2, max_size=2**22)
            await ws.send(json.dumps(ticket))
            return ws

        self.sockets = await asyncio.gather(*(subscribe(t) for t in self.tickets))
        previous = self.views
        await self.read_all()
        if previous:
            check(previous == self.views, "reconnected seat did not recover the private view")

    async def close_streams(self):
        await asyncio.gather(*(ws.close() for ws in self.sockets))
        check(all(ws.state == State.CLOSED for ws in self.sockets), "stream not closed")
        self.sockets = []

    def validate_projection(self, h, viewer):
        check(len(h["seats"]) == self.n, "wrong dealt seat count")
        check((h["actor"] == viewer) == (h["legal"] is not None), "wrong action authority")
        done = h["street"] == "finished"
        showdown = done and sum(s["state"] != "folded" for s in h["seats"]) > 1
        public = []
        for i, seat in enumerate(h["seats"]):
            check(seat["roster_index"] == i, "seat order changed")
            visible = viewer == i or (showdown and seat["state"] != "folded")
            check(seat["cards"] == (self.holes[i] if visible else []), "wrong hole visibility")
            public.append(dict(seat, cards=[]))
        check(h["pot"] == sum(s["paid"] for s in public), "pot total changed")
        for i, seat in enumerate(public):
            check(seat["stack"] + seat["paid"] == self.opening[i] + h["payouts"][i],
                  "individual chip balance changed")
        return dict(h, seats=public, legal=None)

    async def read_all(self):
        raw = await asyncio.gather(*(ws.recv() for ws in self.sockets))
        self.views = [json.loads(msg) for msg in raw]
        self.frames += len(raw)
        first = self.views[0]
        if first["hand"]:
            owned = [v["hand"]["seats"][i]["cards"] for i, v in enumerate(self.views)]
            if self.holes is None:
                self.holes = owned
            cards = [c for pair in owned for c in pair] + first["hand"]["board"]
            check(all(len(pair) == 2 for pair in owned) and len(set(cards)) == len(cards)
                  and all(CARD.fullmatch(c) for c in cards), "invalid deal")
        reference = None
        for i, v in enumerate(self.views):
            check(v["me"] == i and v["host"] == (i == 0), "misdirected seat snapshot")
            check(v["room"] == self.tickets[i]["room"] and v["seq"] == self.seq,
                  "skipped, repeated, or cross-room frame")
            check(all(t["token"] not in raw[i] for t in self.tickets), "seat credential leaked")
            public = dict(v, host=False, me=None)
            if v["hand"]:
                h = v["hand"]
                public["hand"] = self.validate_projection(h, i)
                # Include logs and other fields in the visibility check. Match
                # card strings at word boundaries to avoid e.g. "Ad" in "Add".
                visible = set(h["board"]).union(*(s["cards"] for s in h["seats"]))
                check(set(re.findall(r"\b[2-9TJQKA][cdhs]\b", raw[i])) == visible,
                      "unexpected card outside the allowed view")
                public["replay"] = [self.validate_projection(r, i) for r in v["replay"]]
                self.replay_frames += len(v["replay"])
                check(bool(v["replay"]) == (h["street"] == "finished"), "wrong replay timing")
                check([s["stack"] for s in h["seats"]] == [p["stack"] for p in v["players"]],
                      "hand and roster stacks disagree")
            else:
                check([p["stack"] for p in v["players"]] == self.buy_ins, "wrong buy-in")
            if reference is not None:
                check(public == reference, "public snapshots disagree")
            reference = public

    async def command(self, who, action, **extras):
        expected = await asyncio.to_thread(request, self.port, "command",
                                           dict(seq=self.seq, action=action, **extras),
                                           self.tickets[who])
        self.seq += 1
        await self.read_all()
        check(self.views[who] == expected, "HTTP and seat stream disagree")
        self.actions[action] += 1

    async def start(self):
        self.opening = [p["stack"] for p in self.views[0]["players"]]
        self.holes = None
        await self.command(0, "start")
        sb, bb, ante = self.stakes
        check(self.views[0]["hand"]["pot"] == sb + bb + ante*self.n, "wrong forced bets")

    async def raise_once(self):
        who = self.views[0]["hand"]["actor"]
        legal = self.views[who]["hand"]["legal"]
        amount = 2 * self.stakes[1]
        check(legal["min_raise_to"] == amount <= legal["max_raise_to"], "wrong minimum raise")
        cmd = dict(action="raise_to", to=amount, seq=self.seq)
        await asyncio.to_thread(request, self.port, "command", cmd, self.tickets[(who+1)%self.n], 409)
        await self.command(who, "raise_to", to=amount)
        await asyncio.to_thread(request, self.port, "command", cmd, self.tickets[who], 409)

    async def finish(self, survivors):
        for _ in range(5*self.n):
            h = self.views[0]["hand"]
            if h["street"] == "finished":
                payout(h, self.holes, survivors)
                check(sum(p["stack"] for p in self.views[0]["players"]) == sum(self.buy_ins),
                      "table chip balance changed")
                return
            who = h["actor"]
            legal = self.views[who]["hand"]["legal"]
            call = max(s["bet"] for s in h["seats"]) - h["seats"][who]["bet"]
            check(legal["call_add"] == call and legal["check"] == (call == 0), "wrong call price")
            fold = sum(s["state"] != "folded" for s in h["seats"]) > survivors
            check(not fold or call > 0, "cannot fold when checking is free")
            await self.command(who, "fold" if fold else "call" if call else "check")
        raise AssertionError("hand did not settle")


async def exercise(port):
    tables = [Table(port, n, stakes) for stakes in STAKES for n in SIZES]
    measured = []

    async def checkpoint():
        sockets = [ws for t in tables for ws in t.sockets]
        # Distinct active TCP endpoints. Require a matching pong from each peer.
        replies = await asyncio.gather(*(ws.ping() for ws in sockets))
        await asyncio.wait_for(asyncio.gather(*replies), 8)
        count = len({ws.local_address for ws in sockets if ws.state == State.OPEN})
        check(count == 80, "fewer than 80 simultaneous sockets")
        measured.append(count)

    await asyncio.gather(*(t.seat_players() for t in tables))
    check(len({t.tickets[0]["room"] for t in tables}) == len(tables), "duplicate table")
    try:
        await asyncio.gather(*(t.open_streams() for t in tables))
        await checkpoint()
        await asyncio.gather(*(t.start() for t in tables))
        await asyncio.gather(*(t.raise_once() for t in tables))
        await checkpoint()
        await asyncio.gather(*(t.close_streams() for t in tables))
        await asyncio.gather(*(t.open_streams() for t in tables))
        await checkpoint()
        await asyncio.gather(*(t.finish(t.n) for t in tables))
        for survivors in (1, 2):
            await asyncio.gather(*(t.start() for t in tables))
            await asyncio.gather(*(t.finish(survivors) for t in tables))
        await checkpoint()
    finally:
        await asyncio.gather(*(t.close_streams() for t in tables))
    return dict(tables=len(tables), sizes=SIZES, stakes=STAKES, mode="anonymous_loopback",
                buy_in_bb=[80 + 3*i for i in range(max(SIZES))],
                peak_connections=max(measured), simultaneous_pong_counts=measured,
                mid_hand_reconnects=sum(t.n for t in tables), settled_hands=3*len(tables),
                actions=sum((t.actions for t in tables), Counter()),
                wrong_turn_rejections=len(tables), stale_seq_rejections=len(tables),
                ws_snapshots=sum(t.frames for t in tables),
                replay_snapshots=sum(t.replay_frames for t in tables))


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--output", type=Path)
    args = p.parse_args()
    default = "target/release/pokerlab" + (".exe" if os.name == "nt" else "")
    binary = Path(os.environ.get("POKERLAB_BIN", default)).resolve(strict=True)
    env = {k: v for k, v in os.environ.items() if not k.startswith("POKERLAB_")}
    digest = sha256(binary.read_bytes()).hexdigest()
    with tempfile.TemporaryDirectory() as work:
        with subprocess.Popen([binary, "--bind", "127.0.0.1:0"], stdout=subprocess.PIPE,
                              cwd=work, env=env, text=True) as proc:
            try:
                addr = urlsplit(proc.stdout.readline().split()[1])
                check(addr.hostname == "127.0.0.1" and addr.port, "expected loopback")
                health = request(addr.port, "health")
                start = perf_counter()
                summary = asyncio.run(asyncio.wait_for(exercise(addr.port), 90))
                summary.update(elapsed_s=round(perf_counter()-start, 4),
                               platform=platform.system(), websockets=websockets.__version__,
                               version=health["version"], sha256=digest)
                check(request(addr.port, "health") == health, "server stopped responding")
            finally:
                proc.kill()
                proc.wait(timeout=10)
    check(sha256(binary.read_bytes()).hexdigest() == digest, "binary changed")
    result = json.dumps(dict(summary, passed=True), indent=2)
    if args.output:
        with args.output.open("x", encoding="utf-8") as out:
            out.write(result + "\n")
    print(result)


if __name__ == "__main__":
    main()
