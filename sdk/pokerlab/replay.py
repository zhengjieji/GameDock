"""Build an offline review request from a completed PokerLab JSON replay."""

from dataclasses import dataclass
import re


_MAX = 2**53 - 1
_NO_TRAINING_SEED = object()
_STREETS = ("preflop", "flop", "turn", "river")
_CARDS = (0, 3, 4, 5)
_CARD = re.compile(r"[2-9TJQKA][shdc]")


def _require(ok, message="Invalid PokerLab replay prefix"):
    if not ok:
        raise ValueError(message)


def _integer(value, minimum=0, maximum=_MAX):
    # JSON true and false must never pass as seat numbers or amounts.
    return type(value) is int and minimum <= value <= maximum


def _validate_training_seed(value, adaptive):
    # Omission lets the server inherit the effective seed. Explicit null is invalid.
    _require(adaptive is True, "training_seed requires adaptive=True")
    _require(_integer(value), f"training_seed must be an integer in 0..{_MAX}")


def _validate_response_check(request):
    flag = request.get("response_check", False)
    _require(type(flag) is bool, "response_check must be a boolean")
    if not flag:
        return
    board = request.get("board")
    _require(isinstance(board, (list, tuple)) and 3 <= len(board) <= 5
             and all(isinstance(card, str) and _CARD.fullmatch(card) for card in board)
             and len(set(board)) == len(board),
             "response_check requires a postflop board of 3, 4 or 5 distinct cards")
    for key in ("stress", "adaptive", "robust", "branch_check"):
        _require(request.get(key, False) is False, f"Disable {key} when using response_check")
    for key in ("training_seed", "range_samples"):
        _require(key not in request, f"Omit {key} when using response_check")


def _match(record, **fields):
    for key, value in fields.items():
        actual = record[key]
        _require(type(actual) is type(value) and actual == value)


@dataclass
class _Seat:
    stack: int
    paid: int = 0
    bet: int = 0
    folded: bool = False
    acted: bool = False

    @property
    def active(self):
        return not self.folded and self.stack > 0

    def pay(self, event, seat, street, amount, *, dead=False):
        _require(_integer(amount, 0, self.stack))
        self.stack -= amount
        self.paid += amount
        if not dead:
            self.bet += amount
        _match(event, street=street, seat=seat, amount=amount, to=self.bet, all_in=self.stack == 0)


def _posts(events, seats, button, sb, bb, ante):
    _require(isinstance(events, list))
    n = len(seats)
    small = button if n == 2 else (button + 1) % n
    big = (small + 1) % n
    posts = [("ante", i, ante) for i in range(n)]
    posts.extend([("small_blind", small, sb), ("big_blind", big, bb)])
    count = 0
    for kind, i, nominal in posts:
        amount = min(seats[i].stack, nominal)
        if amount:  # An ante can consume the entire stack before a blind.
            event = events[count]
            _match(event, kind=kind)
            seats[i].pay(event, i, "preflop", amount, dead=kind == "ante")
            count += 1
    _require(count == len(events))
    return big


def _reveal(events, seats, street):
    live = sum(s.bet for s in seats)
    _require(street < 3 and sum(s.active for s in seats) >= 2)
    _require(len(events) == (2 if live else 1))
    if live:
        _match(events[0], kind="collect", street=_STREETS[street], seat=None, amount=live, to=0, all_in=False)
    next_street = _STREETS[street + 1]
    _match(events[-1], kind=next_street, street=next_street, seat=None, amount=0, to=0, all_in=False)
    for seat in seats:
        seat.bet = 0
        seat.acted = False


def _board(cards, previous, hole, street):
    _require(isinstance(cards, list) and len(cards) == _CARDS[street])
    _require(cards[:len(previous)] == previous)
    _require(all(type(c) is str and _CARD.fullmatch(c) for c in cards))
    _require(len(set(hole + cards)) == len(cards) + 2)
    return list(cards)


def _raise_allowed(to, seat, legal):
    cap = seat.bet + seat.stack
    if to == cap:
        return legal["all_in"] is True and legal["call_add"] < seat.stack
    return (_integer(legal["min_raise_to"], 1, to)
            and _integer(legal["max_raise_to"], cap, cap) and to < cap)


def _action(event, seat, price, side, legal):
    kind, amount, to = event["kind"], event["amount"], event["to"]
    call = min(price - seat.bet, seat.stack)
    _require(_integer(amount, 0, seat.stack) and _integer(to) and to == seat.bet + amount)
    if legal is not None:
        _match(legal, check=call == 0, call_add=call)
        if amount == seat.stack:
            _require(legal["all_in"] is True)
    if kind == "check":
        _require(call == amount == 0)
    elif kind == "fold":
        _require(call > 0 and amount == 0)
    elif kind == "call":
        _require(call > 0 and amount == call)
    else:
        _require(side and kind == ("raise" if price else "bet") and to > price)
        _require(legal is None or _raise_allowed(to, seat, legal))
        return {"action": "raise_to", "to": to}
    return {"action": kind, "to": 0}


def _extract(document, frame, amounts):
    frames, hero = document["replay"], document["me"]
    _require(isinstance(frames, list) and 2 <= len(frames) <= 1024 and frames[-1]["street"] == "finished",
             "A completed PokerLab replay is required")
    _require(_integer(frame, 1, len(frames) - 1), "Frame must identify a decision, starting at 1")
    first = frames[0]
    initial = first["seats"]
    _require(isinstance(initial, list) and 2 <= len(initial) <= 9)
    n = len(initial)
    roster = [s["roster_index"] for s in initial]
    _require(_integer(hero, 0, 8) and all(_integer(i, 0, 8) for i in roster)
             and len(set(roster)) == n and hero in roster)
    viewer = roster.index(hero)
    hole = initial[viewer]["cards"]
    _require(isinstance(hole, list) and len(hole) == 2 and hole[0] != hole[1]
             and all(type(c) is str and _CARD.fullmatch(c) for c in hole))
    button, sb, bb, ante = (first[k] for k in ("button", "sb", "bb", "ante"))
    _require(_integer(button, 0, n - 1) and _integer(sb, 1, 10**9)
             and _integer(bb, sb, 10**9) and _integer(ante, 0, 10**9))
    assumed = "rake_bps" not in first and "rake_cap" not in first
    rate, cap = (0, 0) if assumed else (first["rake_bps"], first["rake_cap"])
    _require(_integer(rate, 0, 10000) and _integer(cap, int(rate > 0), 10**9))
    _require(all(_integer(s["stack"]) and _integer(s["paid"]) for s in initial))
    stacks = [s["stack"] + s["paid"] for s in initial]
    _require(min(stacks) > 0 and sum(stacks) <= _MAX)
    seats = [_Seat(stack) for stack in stacks]
    after = _posts(first["events"], seats, button, sb, bb, ante)
    street, board, history = 0, [], []

    # Check the public ledger. The engine independently replays the normalized
    # actions to verify full raise rules, including reopening after short jams.
    for j in range(frame):
        f = frames[j]
        _match(f, street=_STREETS[street], button=button, sb=sb, bb=bb, ante=ante,
               pot=sum(s.paid for s in seats))
        if assumed:
            _require("rake_bps" not in f and "rake_cap" not in f)
        else:
            _match(f, rake_bps=rate, rake_cap=cap)
        board = _board(f["board"], board, hole, street)
        _require(isinstance(f["seats"], list) and len(f["seats"]) == n)
        for i, seat in enumerate(seats):
            state = "folded" if seat.folded else "active" if seat.stack else "all_in"
            _match(f["seats"][i], roster_index=roster[i], stack=seat.stack, paid=seat.paid,
                   bet=seat.bet, state=state)
        _require(f["seats"][viewer]["cards"] == hole)
        side = sum(s.active for s in seats) >= 2
        price = max(bb if not street and side else 0, max(s.bet for s in seats))
        order = ((after + d) % n for d in range(1, n + 1))
        actor = next((i for i in order if seats[i].active
                      and (seats[i].bet < price or side and not seats[i].acted)), None)
        _match(f, actor=actor)
        selected = j + 1 == frame
        _require(not selected or actor == viewer, "Select a frame where it is your turn to act")
        # For the chosen frame allow only the next delta's first event.
        # In particular do not inspect showdown cards, refunds or payouts.
        events = frames[j + 1]["events"]
        _require(isinstance(events, list))
        legal = f["legal"]
        _require(isinstance(legal, dict) if actor == viewer else legal is None)
        if actor is None:
            _reveal(events, seats, street)
            street += 1
            after = button
            continue
        _require(selected or len(events) == 1)
        event, seat = events[0], seats[actor]
        move = _action(event, seat, price, side, legal)
        if selected:
            if move["action"] == "raise_to":
                amounts.add(move["to"])
            _require(len(amounts) <= 8, "At most eight distinct totals including the original wager")
            _require(all(_raise_allowed(to, seat, legal) for to in amounts),
                     "Requested amount is not a legal bet or raise at this decision")
        seat.pay(event, actor, _STREETS[street], event["amount"])
        if selected:
            request = dict(stacks=stacks, button=button, sb=sb, bb=bb, ante=ante, rake_bps=rate,
                           rake_cap=cap, viewer=viewer, hole=list(hole), board=board, history=history)
            if amounts:
                request["include_to"] = sorted(amounts)
            return dict(request=request, original=move, assumed_rake=assumed)
        _require(len(history) < 256, "At most 256 earlier player actions are supported")
        history.append(dict(seat=actor, street=_STREETS[street], **move))
        seat.acted = True
        seat.folded = move["action"] == "fold"
        after = actor
    raise ValueError("Missing decision")


def prepare_replay(document, frame, *, include_to=(), seed=None, max_samples=None, budget_ms=None,
                   explain=False, optimize_sizes=False, stress=False, adaptive=False,
                   training_seed=_NO_TRAINING_SEED, response_check=False):
    """Prepare a completed PokerLab replay for Client.review, without network I/O.

    Pass a decoded replay document and the one-based frame shown by the player.
    The returned dict contains request, original and assumed_rake. Only send
    request to Client.review. The original bet or raise is included alongside
    any requested street totals. A short all-in call remains a call. Set
    explain=True to request modelled opponent ranges and simulated responses
    per candidate action when the server has enough paired samples. Use
    optimize_sizes=True to search legal bet or raise totals before evaluating
    them on independent samples. Read sizing.status separately from review_ready.
    For postflop decisions, response_check=True compares three opponent call
    thresholds on paired deals. It can be combined with explain and sizing.
    For preflop decisions, adaptive=True requests training over the final
    action menu and stress=True separately checks an aggressive shove.
    With adaptive=True, training_seed can fix training independently of seed,
    which controls the evaluation deals. Omit training_seed to inherit seed.

    Invalid input, an incomplete hand or another player's turn raises ValueError.
    """
    options = dict(explain=explain, optimize_sizes=optimize_sizes, stress=stress, adaptive=adaptive,
                   response_check=response_check)
    for key, value in options.items():
        _require(isinstance(value, bool), f"{key} must be a boolean")
    if training_seed is not _NO_TRAINING_SEED:
        _validate_training_seed(training_seed, adaptive)
    _require(isinstance(include_to, (list, tuple)) and all(_integer(v, 1) for v in include_to),
             "include_to must be a list or tuple of positive integer street totals")
    try:
        data = _extract(document, frame, set(include_to))
    except (KeyError, IndexError, TypeError) as exc:
        raise ValueError("Malformed PokerLab replay") from exc
    for key, value, lo, hi in (("seed", seed, 0, _MAX), ("max_samples", max_samples, 1, 10000),
                               ("budget_ms", budget_ms, 1, 2000)):
        if value is not None:
            _require(_integer(value, lo, hi), f"{key} must be an integer in {lo}..{hi}")
            data["request"][key] = value
    data["request"].update({key: True for key, enabled in options.items() if enabled})
    if training_seed is not _NO_TRAINING_SEED:
        data["request"]["training_seed"] = training_seed
    _validate_response_check(data["request"])
    return data
