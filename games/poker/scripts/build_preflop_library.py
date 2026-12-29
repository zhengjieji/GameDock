"""Generate deterministic public positions, never policies or private cards.

    python -B scripts/build_preflop_library.py --tier small --output small.json
    python -B scripts/build_preflop_library.py --tier full --verify --binary ./pokerlab --output full.json
    python -B scripts/build_preflop_library.py --tier full --check-manifest full.json

The manifest is an array in increasing tiers. Diagnostics go to stderr.
Verification starts a local server and submits unanswered questions only.
"""
import argparse
import hashlib
import http.client
import json
import os
import re
import subprocess
import sys
import tempfile
import threading
from collections import Counter
from contextlib import contextmanager
from itertools import zip_longest
from math import gcd
from pathlib import Path
from urllib.parse import urlsplit


SEATS = ("UTG", "UTG+1", "MP", "LJ", "HJ", "CO", "BTN", "SB", "BB")
TIERS = {"small": 4, "standard": 32, "full": 320}  # positions per table size
PUBLIC_DIGEST = {
    "small": "b74ee9b74334ce7fd4d0db86f5e806b185e9cf9c03d84aca9367e20605d86ce8",
    "standard": "56eb4b7fd68a45c70d5476ac7c43e3ec1085ba71042c81faa4b3c0313efb69f3",
    "full": "2ba0d31d0df7c827005641db6aa6dcf0348ee587169f0932561923c850ee68ee",
}
F, C, A = "fold", "call", "all_in"


def require(condition, message):
    if not condition:
        raise ValueError(message)


def move(action):
    if type(action) is int:
        return {"action": "raise_to", "to": action}
    require(action in (F, C, A), "unknown preflop action")
    return {"action": action, "to": 0}


def question(n, blinds, chips, line=(), extra=None):
    sb, bb, ante = blinds
    q = dict(players=n, sb=sb, bb=bb, ante=ante, history=list(map(move, line)))
    if type(chips) is int:
        q["buy_in"] = chips
    else:
        q["stacks"] = list(chips)
    if extra is not None:
        q["include_to"] = extra
    return q


def sample_panel():
    # The first entries match the practice presets, documented unequal-stack
    # examples and common deep-stack diagnostics. Amounts are street totals.
    cash = (1, 2, 0)
    rows = [
        ("cash-6-btn-hj-100", "6人 BTN 对 HJ 开到 5", question(6, cash, 200, [F, 5, F])),
        ("hu-10-first", "单挑 10BB 小盲先行动", question(2, cash, 20)),
        ("hu-10-defend", "单挑 10BB 大盲面对全压", question(2, cash, 20, [A])),
        ("three-sb-vs-btn-85", "3人深筹 小盲对按钮开到 24",
         question(3, (5, 10, 1), [2491, 2377, 2237], [24], 85)),
        ("deep-9-first-26", "9人 225BB 枪口位先行动", question(9, (5, 10, 1), 2250, [], 26)),
        ("sdk-4-sb-19", "4人异码 小盲对 CO 开到 6",
         question(4, (1, 2, 1), [100, 80, 50, 150], [6, F], 19)),
        ("cash-7-co-first", "7人 100BB CO 首入", question(7, cash, 200, [F]*3)),
        ("cash-8-bb-flat", "8人 大盲面对按钮加注和小盲跟注",
         question(8, cash, 200, [F]*5 + [5, C])),
        ("hu-100-limp", "单挑 100BB 小盲补齐", question(2, cash, 200, [C])),
        ("cash-3-btn-three", "3人 按钮开到 5 后遭大盲再加注",
         question(3, cash, 200, [5, F, 18])),
        ("cash-4-bb-limp", "4人 大盲面对三家平跟", question(4, cash, 100, [C, C, C])),
        ("cash-5-btn-first", "5人 100BB 按钮首入", question(5, cash, 200, [F, F])),
        ("cash-6-lj-first", "6人 100BB LJ 先行动", question(6, cash, 200)),
        ("ante-7-bb-shove", "7人 15BB 大盲面对按钮全压",
         question(7, (5, 10, 1), 150, [F]*4 + [A, F])),
        ("ante-8-hj-face", "8人 HJ 面对 MP 开到 22",
         question(8, (5, 10, 1), 400, [F, 22, F], 71)),
        ("cash-9-sb-btn", "9人 小盲对按钮开到 5", question(9, cash, 200, [F]*6 + [5])),
        ("hu-100-three", "单挑 小盲开到 5 后遭再加注", question(2, cash, 200, [5, 18])),
        ("short-3-overcall", "3人 大盲面对短码全压和跟注",
         question(3, (5, 10, 1), [92, 504, 327], [A, C])),
        ("cash-4-btn-three", "4人 按钮再加注后面对四注",
         question(4, cash, 300, [5, 16, F, F, 40])),
        ("ante-5-sb-jam", "5人 小盲面对短码全压", question(5, (5, 10, 1), [510, 489, 114, 602, 328],
                                                       [F, F, A])),
        ("cash-6-squeeze", "6人 HJ 开池被跟后遭小盲挤压",
         question(6, cash, 200, [F, 5, C, F, 22, F])),
        ("uneven-7-bb-face", "7人异码 大盲对 CO 开到 12",
         question(7, (2, 5, 0), [240, 388, 610, 520, 830, 146, 510], [F]*3 + [12, F, F], 49)),
        ("ante-8-utg-first", "8人 25BB 首位先行动", question(8, (5, 10, 1), 250)),
        ("cash-9-btn-flat", "9人 按钮面对加注和两家跟注",
         question(9, cash, 300, [F, 5, F, C, F, C], 24)),
        ("cash-3-bb-limp", "3人 按钮平跟后小盲弃牌", question(3, cash, 200, [C, F])),
        ("ante-4-co-first", "4人 20BB CO 首入", question(4, (5, 10, 1), 200)),
        ("cash-5-hj-three", "5人 HJ 面对按钮再加注", question(5, cash, 200, [5, F, 16, F, F])),
        ("cash-5-bb-limp", "5人 大盲面对小盲补齐", question(5, cash, 200, [F]*3 + [C])),
        ("cash-6-bb-btn", "6人 大盲对按钮开到 5", question(6, cash, 200, [F]*3 + [5, F])),
        ("cash-7-btn-cold", "7人 按钮面对开池和再加注",
         question(7, (2, 5, 0), 500, [F, 12, F, 39])),
        ("uneven-8-sb-flat", "8人异码 小盲面对开池和跟注",
         question(8, (5, 10, 1), [285, 411, 904, 380, 701, 442, 489, 678],
                  [F, F, 22, F, F, C])),
        ("ante-9-bb-three", "9人 大盲面对按钮开池和小盲再加注",
         question(9, (5, 10, 1), 650, [F]*6 + [22, 76])),
    ]
    return [dict(id=tag, name=name, request=q) for tag, name, q in rows]


def replay(q):
    """Independently account for the preflop prefixes used by this generator."""
    n, sb, bb, ante = (q[k] for k in ("players", "sb", "bb", "ante"))
    chips = q.get("stacks") or [q["buy_in"]] * n
    require(2 <= n <= 9 and 0 < sb <= bb and ante >= 0, "invalid table")
    require(len(chips) == n and all(bb + ante < x <= 10**9 for x in chips), "invalid stacks")
    caps = [x - ante for x in chips]
    bets = [0]*(n-2) + [sb, bb]
    folded, acted = set(), {}
    price = increment = bb
    actor, actors = 0, []
    for m in q["history"]:
        require(m == move(m["to"] if m["action"] == "raise_to" else m["action"]), "bad move")
        actors.append(actor)
        if m["action"] in (F, C):
            require(bets[actor] < price, "no call to face")
            if m["action"] == F:
                folded.add(actor)
            else:
                bets[actor] = min(caps[actor], price)
        else:
            target = caps[actor] if m["action"] == A else m["to"]
            require(actor not in acted or price - acted[actor] >= increment, "raising not reopened")
            require(price < target <= caps[actor], "over stack or no increase")
            if m["action"] != A:
                require(price + increment <= target < caps[actor], "not a full ordinary raise")
            increment = max(increment, target - price)
            price = bets[actor] = target
        acted[actor] = price
        require(n - len(folded) > 1, "hand over")
        for step in range(1, n+1):
            seat = (actor + step) % n
            if seat not in folded and bets[seat] < caps[seat] and (seat not in acted or bets[seat] < price):
                actor = seat
                break
        else:
            raise ValueError("prefix already closed")
    active = [i for i in range(n) if i not in folded and caps[i] > bets[i]]
    call = min(caps[actor], price) - bets[actor]
    can_raise = len(active) > 1 and (actor not in acted or price - acted[actor] >= increment)
    full = can_raise and price + increment <= caps[actor]
    legal = dict(check=call == 0, call_add=call,
                 min_raise_to=price + increment if full else None,
                 max_raise_to=caps[actor] if full else None,
                 all_in=can_raise or caps[actor] == bets[actor] + call)
    seats = [dict(bet=bet, paid=bet+ante, stack=caps[i]-bet,
                  state="folded" if i in folded else "active" if i in active else "all_in")
             for i, bet in enumerate(bets)]
    return actors, dict(actor=actor, board=[], street="preflop", pot=sum(bets)+n*ante,
                        seats=seats, legal=legal)


def prices(q, pos):
    """Check custom prices against the two public book sizes and effective cover."""
    actor, legal, seats = pos["actor"], pos["legal"], pos["seats"]
    low, high = legal["min_raise_to"], legal["max_raise_to"]
    if low is None:
        return [], 0
    cover = max(s["bet"] + s["stack"] for i, s in enumerate(seats)
                if i != actor and s["state"] == "active")
    bb = q["bb"]
    price = seats[actor]["bet"] + legal["call_add"]
    if price == bb:
        limps = sum(m["action"] == C for m in q["history"])
        targets = [(bb*(9+3*limps)+2)//4, (bb*(13+5*limps)+2)//4]
    else:
        pot = pos["pot"] + legal["call_add"]
        targets = [price + (pot*pct+50)//100 for pct in (65, 110)]
    return sorted({max(low, t) for t in targets if max(low, t) < high}), min(cover, high)


def public_key(q):
    # Do not fill the corpus with rescaled copies, alternate menus on one
    # prefix, or equivalent equal-stack representations.
    chips = tuple(q.get("stacks") or [q["buy_in"]] * q["players"])
    values = (q["sb"], q["bb"], q["ante"], *chips, *(m["to"] for m in q["history"]))
    divisor = gcd(*values)
    return q["players"], tuple(m["action"] for m in q["history"]), tuple(v//divisor for v in values)


def structures():
    # Equal chips on familiar cash and tournament tables, and asymmetric
    # buy-ins. These are designed fixtures, not empirical traffic weights.
    yield (1, 2, 0), 100, False
    yield (5, 10, 1), 15, False
    yield (2, 5, 0), 100, True
    yield (1, 2, 0), 50, False
    yield (5, 10, 1), 25, True
    yield (5, 10, 0), 200, False
    yield (3, 6, 1), 40, True
    yield (1, 2, 0), 20, False
    yield (10, 20, 2), 60, False
    yield (1, 3, 0), 150, True
    yield (5, 10, 1), 10, False
    yield (2, 5, 0), 75, False
    for depth in (8, 12, 18, 25, 30, 40, 60, 75, 80, 100, 120, 150, 200, 250, 300):
        yield (1, 2, 0), depth, False
        yield (2, 5, 0), depth, True
        yield (5, 10, 1), depth, False
        yield (10, 25, 3), depth, True


def routes(n, index, depth, bb):
    """Rotate real opening, defending and re-entry positions across structures."""
    opener = index % (n-1)
    later = opener + 1 + index % (n-opener-1)
    prefix = [F]*opener
    gap = [F]*(later-opener-1)
    tail = [F]*(n-later-1)
    sizes = sorted({2*bb, (11*bb+2)//5, (5*bb+1)//2, 3*bb})
    opening = sizes[index % len(sizes)]
    # Short stacks use smaller opens and a jam for the re-raise.
    if depth <= 20:
        opening = 2*bb
    raised = opening*3 + (bb if later >= n-2 else 0)
    yield "open", prefix
    if depth <= 25:
        yield "shove", prefix + [A] + gap
    yield "face", prefix + [opening] + gap
    yield "limp", prefix + [C] + gap
    if depth >= 30:
        yield "three", prefix + [opening] + gap + [raised] + tail
    else:
        yield "rejam", prefix + [opening] + gap + [A] + tail
    if n >= 3:
        start = index % (n-2)
        first = [F]*start
        middle = [F]*(n-start-3)
        yield "flat", first + [opening] + middle + [C]
        yield "limps", first + [C] + middle + [C]
        if depth >= 30:
            yield "squeeze", first + [opening, C] + middle + [4*opening + bb]
            yield "cold", first + [opening, 3*opening] + middle
        if depth <= 25:
            yield "overcall", first + [A] + middle + [C]
        if n >= 4:
            yield "multi", [F]*(n-4) + [opening, C, C]
    if depth >= 60:
        yield "four", prefix + [opening] + gap + [raised] + tail + [raised*2 + bb]
    if depth <= 40:
        yield "limpjam", prefix + [C] + gap + [A] + tail
    yield "isolate", prefix + [C] + gap + [4*bb] + tail
    for size in sizes:
        if size != opening:
            yield f"face{size}", prefix + [size] + gap
    if depth >= 40:
        yield "wide", prefix + [opening] + gap + [5*opening] + tail
        yield "limp3", prefix + [C] + gap + [4*bb] + tail + [12*bb]
    # Small blind versus big blind is also useful on larger tables.
    yield "blinds", [F]*(n-2) + [C]


def situations(n, i, structure):
    blinds, depth, uneven = structure
    _, bb, _ = blinds
    chips = depth * bb
    if uneven:
        profile = [100, 76, 132, 89, 155, 64, 116, 96, 81]
        chips = [chips*profile[(i+s) % len(profile)]//100 for s in range(n)]
    lines = list(routes(n, i, depth, bb))
    # Start with different routes even when the caller only needs a short tier.
    offset = i % len(lines)
    for j, (kind, line) in enumerate(lines[offset:] + lines[:offset]):
        q = question(n, blinds, chips, line)
        actors, p = replay(q)
        defaults, cap = prices(q, p)
        if cap and (i+j) % 3 == 1:
            legal, seat = p["legal"], p["seats"][p["actor"]]
            paid = seat["bet"] + legal["call_add"]
            pot = p["pot"] + legal["call_add"]
            # Try whole-pot fractions within the callable integer interval.
            for pct in (80, 100, 50):
                to = max(legal["min_raise_to"], paid + (pct*pot+50)//100)
                if to < cap and to not in defaults:
                    q["include_to"] = to
                    break
        yield entry(f"p{n}-{kind}-s{i}", q, actors, p)


def entry(tag, q, actors, p):
    n = q["players"]
    labels = SEATS[-n:]
    hero = labels[p["actor"]]
    chips = p["seats"][p["actor"]]
    depth = (chips["stack"] + chips["paid"])/q["bb"]
    detail = []
    for a, m in zip(actors, q["history"]):
        k = m["action"]
        if k != F:
            desc = {C: "跟", A: "全压"}.get(k, "到" + str(m["to"]))
            detail.append(labels[a] + desc)
    line = "、".join(detail) if detail else "首入"
    title = f"{n}人 {hero} · {line} · {depth:.1f}BB".replace(".0BB", "BB")
    if "stacks" in q:
        title += " 异码"
    title += f" · {q['sb']}/{q['bb']}"
    if q["ante"]:
        title += f" 前注{q['ante']}"
    return dict(id=tag, name=title, request=q)


def generate(tier):
    rows = sample_panel()
    seen = {public_key(row["request"]) for row in rows}
    levels = list(structures())
    for size, profiles in ((32, levels[:12]), (320, levels)):
        if TIERS[tier] < size:
            break
        for n in range(2, 10):
            count = sum(r["request"]["players"] == n for r in rows)

            def add(row):
                nonlocal count
                key = public_key(row["request"])
                if key not in seen and count < size:
                    seen.add(key)
                    rows.append(row)
                    count += 1

            # The 100 BB practice table gets every possible first-in seat
            # plus the big blind facing the button's standard 2.5 BB open.
            for seat in range(n):
                line = [F]*seat
                if seat == n-1:
                    line[max(0, n-3)] = 5
                q = question(n, (1, 2, 0), 200, line)
                add(entry(f"p{n}-cash-seat{seat}", q, *replay(q)))
            groups = [situations(n, i, s) for i, s in enumerate(profiles)]
            for batch in zip_longest(*groups):
                for row in batch:
                    if row:
                        add(row)
                if count == size:
                    break
            require(count == size, f"not enough distinct positions for {n} seats")
    return rows


def expected_menu(q, pos):
    legal, seat = pos["legal"], pos["seats"][pos["actor"]]
    options = [move(F), move(C)] if legal["call_add"] else [dict(action="check", to=0)]
    defaults, cap = prices(q, pos)
    options.extend(map(move, defaults))
    if legal["all_in"] and seat["stack"] > legal["call_add"]:
        options.append(move(A))
    if "include_to" in q:
        to = q["include_to"]
        require(type(to) is int and cap and legal["min_raise_to"] <= to < cap and to not in defaults,
                f"duplicate, invalid or uncallable custom raise {to}")
        options.append(move(to))
    require(len(options) >= 2, "no strategic choice")
    return options


def public_digest(rows):
    """Keep the ordered public index stable even when titles are translated."""
    entries = [dict(id=r["id"], request=r["request"]) for r in rows]
    raw = json.dumps(entries, sort_keys=True, separators=(",", ":"), allow_nan=False)
    return hashlib.sha256(raw.encode("ascii")).hexdigest()


def check(rows, tier):
    ids, seen, totals = set(), set(), Counter()
    for row in rows:
        tag, name, q = row["id"], row["name"], row["request"]
        require(set(row) == {"id", "name", "request"}, "unexpected row fields")
        require(re.fullmatch(r"[a-zA-Z0-9_-]{1,64}", tag) and tag not in ids, f"duplicate or bad id {tag}")
        require(0 < len(name) <= 80 and name == name.strip(), f"{tag}: invalid title")
        ids.add(tag)
        mandatory = {"players", "sb", "bb", "ante", "history"}
        require(set(q) - {"include_to"} in (mandatory | {"buy_in"}, mandatory | {"stacks"}),
                f"{tag}: invalid or nonpublic field")
        require(all(type(q[k]) is int for k in mandatory - {"history"}), f"{tag}: bad amount")
        chips = q["stacks"] if "stacks" in q else [q["buy_in"]]
        require(all(type(x) is int for x in chips) and len(q["history"]) <= 128, f"{tag}: bad input")
        key = public_key(q)
        require(key not in seen, f"{tag}: duplicate public line")
        seen.add(key)
        totals[q["players"]] += 1
        _, pos = replay(q)
        expected_menu(q, pos)
    require(totals == {n: TIERS[tier] for n in range(2, 10)}, "incomplete tier")
    require(public_digest(rows) == PUBLIC_DIGEST[tier], "public ids, order or requests changed")


@contextmanager
def local_server(binary, *flags, timeout=20):
    # Bind only to loopback, in a clean directory with no inherited accounts,
    # persistent store or strategy library. Send one question at a time.
    path = binary.resolve(strict=True)
    with tempfile.TemporaryDirectory() as home, subprocess.Popen(
            [str(path), "--bind", "127.0.0.1:0", *flags], cwd=home, stdout=subprocess.PIPE,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
            env={k: v for k, v in os.environ.items() if not k.startswith("POKERLAB_")}) as server:
        timer = threading.Timer(30, server.kill)
        timer.daemon = True
        timer.start()
        try:
            parts = server.stdout.readline().decode("utf-8").split()
            timer.cancel()
            require(len(parts) >= 2, "server did not report its address")
            address = urlsplit(parts[1])
            require(address.hostname == "127.0.0.1" and address.port, "expected loopback")
            conn = http.client.HTTPConnection("127.0.0.1", address.port, timeout=timeout)
            try:
                yield conn
            finally:
                conn.close()
        finally:
            timer.cancel()
            server.terminate()


def verify(rows, binary):
    with local_server(binary) as conn:
        for i, row in enumerate(rows):
            q, tag = row["request"], row["id"]
            # The transient deal seed only asks for a new question. No
            # answer, inspection or training request is ever sent.
            body = json.dumps(dict(q, deal_seed=45_901_213 + i)).encode("ascii")
            conn.request("POST", "/api/study/preflop_drill", body, {"Content-Type": "application/json"})
            response = conn.getresponse()
            data = response.read()
            require(response.status == 200, f"{tag}: HTTP {response.status} {data[:200]!r}")
            result = json.loads(data)
            require(set(result) == {"position", "actors", "hero", "choices"},
                    f"{tag}: unexpected question response")
            cards = result["hero"]
            require(re.fullmatch(r"([2-9TJQKA][cdhs]){2}", cards) and cards[:2] != cards[2:],
                    f"{tag}: no valid dealt hand")
            actors, pos = replay(q)
            require(actors == result["actors"] and pos == result["position"],
                    f"{tag}: public history, legal actions or chips differ")
            require(result["choices"] == expected_menu(q, pos), f"{tag}: menu differs")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--tier", choices=TIERS, default="small")
    parser.add_argument("--output", type=Path, help="default is UTF-8 JSON on stdout")
    parser.add_argument("--check-manifest", type=Path,
                        help="read-only check of a generated array or built library.json, ignoring titles")
    parser.add_argument("--verify", action="store_true", help="validate all positions with the local server")
    parser.add_argument("--binary", type=Path, default=os.environ.get("POKERLAB_BIN"),
                        help="server executable for --verify (or POKERLAB_BIN)")
    args = parser.parse_args()
    if args.check_manifest:
        if args.output:
            parser.error("--check-manifest is read-only")
        data = args.check_manifest.read_bytes()
        rows = json.loads(data)
        if isinstance(rows, dict):
            rows = [r["spot"] for r in rows["entries"]]
    else:
        rows = generate(args.tier)
        data = (json.dumps(rows, ensure_ascii=False, indent=2) + "\n").encode("utf-8")
    check(rows, args.tier)
    if args.verify:
        if not args.binary:
            parser.error("--verify requires --binary or POKERLAB_BIN")
        verify(rows, args.binary)
    count = sum("include_to" in row["request"] for row in rows)
    print(f"{args.tier}: {len(rows)} positions, {count} custom prices, "
          f"{'server verified' if args.verify else 'offline checked'}, "
          f"public_sha256={public_digest(rows)}, manifest_sha256={hashlib.sha256(data).hexdigest()}",
          file=sys.stderr)
    if args.check_manifest:
        return
    if args.output:
        args.output.write_bytes(data)
    else:
        sys.stdout.buffer.write(data)


if __name__ == "__main__":
    main()
