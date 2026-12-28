"""Offline import of one completed NLHE hand. No solver, network or identity database."""
from copy import deepcopy
from decimal import Decimal
import re
import tomllib


def require(condition, message="Unsupported or inconsistent hand history"):
    if not condition:
        raise ValueError(message)


def chips(value, scale):
    n = Decimal(str(value).lstrip("$€£")) * scale
    require(n.is_finite() and n == int(n) and 0 <= n < 2**53, "Use an exact integer chip scale")
    return int(n)


def cards(text):
    raw = text.replace(" ", "")
    require(re.fullmatch(r"(?:[2-9TJQKA][cdhs])+", raw))
    return [raw[i:i+2] for i in range(0, len(raw), 2)]


class Replay:
    def __init__(self, stacks, button, sb, bb, ante=0):
        require(2 <= len(stacks) <= 9 and all(stacks) and 0 < sb <= bb)
        self.button, self.sb, self.bb, self.ante = button, sb, bb, ante
        self.frames, self.board, self.log = [], [], []
        self.shown = {}
        self.hero = None
        self.seats = [
            dict(name=f"Seat {i+1}", kind="human", roster_index=i, stack=stack,
                 state="active", paid=0, bet=0, cards=[])
            for i, stack in enumerate(stacks)
        ]

    def pay(self, i, value, dead=False):
        seat = self.seats[i]
        require(seat["state"] == "active" and 0 <= value <= seat["stack"])
        seat["stack"] -= value
        seat["paid"] += value
        if not dead:
            seat["bet"] += value
        if not seat["stack"]:
            seat["state"] = "all_in"

    def frame(self, line, payouts=None, rake=0):
        self.log.append(line)
        done = payouts is not None
        street = {0: "preflop", 3: "flop", 4: "turn", 5: "river"}[len(self.board)]
        self.frames.append(dict(
            seats=deepcopy(self.seats), button=self.button, actor=None, board=self.board.copy(),
            street="finished" if done else street, pot=sum(s["paid"] for s in self.seats),
            sb=self.sb, bb=self.bb, ante=self.ante, legal=None, log=[line],
            payouts=payouts if done else [0] * len(self.seats), rake=rake,
        ))

    def start(self):
        small = self.button if len(self.seats) == 2 else (self.button + 1) % len(self.seats)
        for i, seat in enumerate(self.seats):
            if self.ante:
                self.pay(i, min(self.ante, seat["stack"]), dead=True)
        for i, blind in ((small, self.sb), ((small + 1) % len(self.seats), self.bb)):
            value = min(self.seats[i]["stack"], blind)
            if value:
                self.pay(i, value)
        self.frame("Forced bets")

    def refund(self, expected=None):
        order = sorted(range(len(self.seats)), key=lambda i: self.seats[i]["paid"])
        i = order[-1]
        seat = self.seats[i]
        value = seat["paid"] - self.seats[order[-2]]["paid"]
        require(expected is None or expected == (i, value), "Incorrect uncalled return")
        if value:
            seat["stack"] += value
            seat["paid"] -= value
            seat["bet"] = max(0, seat["bet"] - value)
            seat["state"] = "active"
            self.frame(f"Seat {i+1} gets {value} uncalled chips back")

    def close_round(self):
        live = [s for s in self.seats if s["state"] != "folded"]
        require(live and len({s["bet"] for s in live if s["state"] == "active"}) <= 1,
                "Unfinished betting round")
        self.refund()

    def deal(self, dealt):
        self.close_round()
        require(len(dealt) == (1 if self.board else 3) and len(self.board) < 5)
        self.board.extend(dealt)
        for seat in self.seats:
            seat["bet"] = 0
        self.frame("Board " + " ".join(dealt))

    def act(self, i, move, amount=None):
        seat = self.seats[i]
        require(seat["state"] == "active")
        self.frames[-1]["actor"] = i
        high = max(s["bet"] for s in self.seats)
        if move == "folds":
            seat["state"] = "folded"
        elif move == "checks":
            require(seat["bet"] == high)
        elif move == "calls":
            require(amount == min(high - seat["bet"], seat["stack"]) and amount > 0)
            self.pay(i, amount)
        elif move == "raises to":
            require(amount > high)
            self.pay(i, amount - seat["bet"])
        else:
            raise ValueError("Unsupported betting action")
        self.frame(f"Seat {i+1} {move}" + (f" {amount}" if amount is not None else ""))

    def finish(self, payouts=None, rake=None, final=None):
        self.close_round()
        live = [i for i, s in enumerate(self.seats) if s["state"] != "folded"]
        require(len(live) == 1 or len(self.board) == 5, "Expected a completed hand")
        pot = sum(s["paid"] for s in self.seats)
        if final is not None:
            require(len(final) == len(self.seats))
            payouts = [n - s["stack"] for n, s in zip(final, self.seats)]
            rake = pot - sum(payouts)
        elif payouts is None:
            require(len(live) == 1, "PHH showdown requires finishing_stacks")
            payouts = [pot if i in live else 0 for i in range(len(self.seats))]
            rake = 0
        require(rake >= 0 and sum(payouts) + rake == pot and sum(payouts) > 0, "Unbalanced payouts")
        for i, (seat, award) in enumerate(zip(self.seats, payouts)):
            require(award >= 0 and (not award or i in live))
            seat["stack"] += award
            seat["bet"] = 0
            if seat["stack"] and i in live:
                seat["state"] = "active"
            if i in live and len(live) > 1 and i in self.shown:
                require(not seat["cards"] or set(seat["cards"]) == set(self.shown[i]))
                seat["cards"] = self.shown[i]
        known = self.board.copy()
        for seat in self.seats:
            require(len(seat["cards"]) in (0, 2))
            known.extend(seat["cards"])
        require(len(set(known)) == len(known), "Duplicate card")
        self.frame("Settlement", payouts, rake)
        hand = dict(self.frames[-1], log=self.log.copy(), timeout_ready=False)
        return dict(hand_no=1, me=self.hero, sb=self.sb, bb=self.bb, ante=self.ante,
                    hand=hand, replay=self.frames)


def from_phh(text, *, hero=None, scale=1):
    """NT subset. hero is a zero-based player index, otherwise spectator mode."""
    data = tomllib.loads(text, parse_float=Decimal)
    require(data["variant"] == "NT", "Expected PHH NT")
    def values(field):
        return [chips(x, scale) for x in data[field]]
    stacks = values("starting_stacks")
    n = len(stacks)
    antes, blinds = values("antes"), values("blinds_or_straddles")
    require(len(antes) == len(blinds) == n and len(set(antes)) == 1 and not any(blinds[2:]))
    require(hero is None or 0 <= hero < n)
    # PHH places the button last. Heads-up blind posting order is reversed.
    r = Replay(stacks, n - 1, blinds[0], blinds[1], antes[0])
    r.hero = hero
    holes = {}
    def player(token):
        require(re.fullmatch(r"p[1-9]", token) and int(token[1:]) <= n)
        return int(token[1:]) - 1
    for raw in data["actions"]:
        items = raw.partition("#")[0].split()
        if not items:
            continue
        if items[:2] == ["d", "dh"]:
            require(len(items) == 4 and not r.frames)
            i = player(items[2])
            if items[3] != "????":
                holes[i] = cards(items[3])
                require(len(holes[i]) == 2)
                if i == hero:
                    r.seats[i]["cards"] = holes[i]
            continue
        if not r.frames:
            r.start()
        match items:
            case ["d", "db", board]:
                r.deal(cards(board))
            case [p, "f"]:
                r.act(player(p), "folds")
            case [p, "cc"]:
                i = player(p)
                seat = r.seats[i]
                cost = min(max(s["bet"] for s in r.seats) - seat["bet"], seat["stack"])
                r.act(i, "calls" if cost else "checks", cost or None)
            case [p, "cbr", amount]:
                r.act(player(p), "raises to", chips(amount, scale))
            case [p, "sm"]:
                pass  # muck
            case [p, "sm", pair]:
                i = player(p)
                if pair != "????":
                    r.shown[i] = cards(pair)
                    require(i not in holes or set(holes[i]) == set(r.shown[i]))
            case _:
                raise ValueError("Unsupported PHH action")
    require(r.frames)
    return r.finish(final=values("finishing_stacks") if "finishing_stacks" in data else None)


def from_stars(text, *, scale=100):
    """Single English PokerStars no-limit Hold'em cash history with a summary."""
    require(text.count("PokerStars Hand #") == 1 and "Hold'em No Limit" in text)
    main, marker, summary = text.partition("*** SUMMARY ***")
    require(marker and "*** HOLE CARDS ***" in main and "Tournament #" not in main)
    header, body = main.split("*** HOLE CARDS ***")
    pat = r"[$€£]?\d+(?:\.\d+)?"
    def number(raw):
        return chips(raw, scale)
    def find(pattern, block):
        match = re.search(pattern, block, flags=re.M)
        require(match, "Missing required PokerStars field")
        return match.group(1)
    rows = re.findall(rf"^Seat (\d+): (.+?) \(({pat}) in chips\)\s*$", header, flags=re.M)
    rows.sort(key=lambda row: int(row[0]))
    names = [row[1] for row in rows]
    require(len(set(names)) == len(rows))
    button = [row[0] for row in rows].index(find(r"Seat #(\d+) is the button", header))
    require(header.count("posts ") == 2, "Expected exactly two posted blinds")
    blinds = [number(find(rf"posts {kind} blind ({pat})", header)) for kind in ("small", "big")]
    r = Replay([number(row[2]) for row in rows], button, *blinds)
    small = button if len(rows) == 2 else (button + 1) % len(rows)
    for offset, kind in enumerate(("small", "big")):
        require(find(rf"^(.+?): posts {kind} blind ", header) == names[(small + offset) % len(rows)])
    awards = [0] * len(rows)
    for line in body.splitlines():
        line = line.strip().removesuffix(" and is all-in")
        if not line:
            continue
        if m := re.fullmatch(r"Dealt to (.+?) \[(.+?)\]", line):
            require(not r.frames and r.hero is None)
            r.hero = names.index(m[1])
            r.seats[r.hero]["cards"] = cards(m[2])
            continue
        if not r.frames:
            r.start()
        if line.startswith(("*** FLOP ***", "*** TURN ***", "*** RIVER ***")):
            blocks = re.findall(r"\[(.+?)\]", line)
            require(blocks and (not r.board or (len(blocks) == 2 and cards(blocks[0]) == r.board)))
            r.deal(cards(blocks[-1]))
        elif line == "*** SHOW DOWN ***":
            continue
        elif m := re.fullmatch(rf"Uncalled bet \(({pat})\) returned to (.+)", line):
            r.refund((names.index(m[2]), number(m[1])))
        elif m := re.fullmatch(rf"(.+?) collected ({pat}) from (?:main |side )?pot(?:-\d+)?", line):
            awards[names.index(m[1])] += number(m[2])
        elif ": " in line:
            name, action = line.split(": ", 1)
            i = names.index(name)
            if action in ("folds", "checks"):
                r.act(i, action)
            elif m := re.fullmatch(rf"(calls|bets|raises {pat} to) ({pat})", action):
                r.act(i, "calls" if m[1] == "calls" else "raises to", number(m[2]))
            elif m := re.fullmatch(r"shows \[(.+?)\].*", action):
                r.shown[i] = cards(m[1])
            elif action not in ("mucks hand", "doesn't show hand"):
                raise ValueError("Unsupported PokerStars action")
        else:
            raise ValueError("Unsupported PokerStars event")
    rake = number(find(rf"\bRake ({pat})", summary))
    total = number(find(rf"Total pot ({pat})", summary))
    require(total == sum(awards) + rake)
    return r.finish(awards, rake)
