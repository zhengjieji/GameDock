"""Short, black-box decision deadline checks. Only opens its own loopback service.

python tests/decision_deadline.py --binary path/to/pokerlab --report report.json
Append --legacy only for an older build without X-PokerLab-Search.
"""
import argparse
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from dataclasses import dataclass
import hashlib
import http.client
import json
import math
import os
from pathlib import Path
import re
import subprocess
import threading
import time
from urllib.parse import urlsplit


STAGES = ("acquire", "queue", "search", "validate", "commit")
SEARCH = "x-pokerlab-search"
TIMEOUT = "x-pokerlab-timeout-stage"


@contextmanager
def private_server(binary):
    # Never attach to a preview or use operator accounts, caches or persistent state.
    env = {k: v for k, v in os.environ.items() if not k.upper().startswith("POKERLAB_")}
    with subprocess.Popen([str(binary.resolve()), "--bind", "127.0.0.1:0"],
                          env=env, stdout=subprocess.PIPE, text=True) as proc:
        try:
            url = urlsplit(proc.stdout.readline().split()[1])
            assert url.scheme == "http" and url.hostname == "127.0.0.1" and url.port
            yield url.port
        finally:
            proc.kill()
            proc.wait(timeout=5)


def integer(n):
    return type(n) is int and n >= 0


def number(n):
    return type(n) in (float, int) and math.isfinite(n)


def close(x, y, tolerance=1e-7):
    assert number(x) and number(y) and abs(x - y) <= tolerance, (x, y, tolerance)


def timings(raw):
    assert raw, "Missing Server-Timing"
    parsed = {}
    for part in raw.split(","):
        match = re.fullmatch(r"([a-z]+);dur=(\d+(?:\.\d+)?)", part.strip())
        assert match and match[1] not in parsed, raw
        parsed[match[1]] = float(match[2])
    assert list(parsed)[-1] == "total" and list(parsed)[:-1] == list(STAGES[:len(parsed)-1]), raw
    close(sum(parsed.values()) - parsed["total"], parsed["total"], .004)
    return parsed


def search_header(raw, q, stages):
    fields = {}
    for part in raw.split(";"):
        k, sep, v = part.strip().partition("=")
        assert sep and k not in fields and v, raw
        if k != "outcome":
            assert re.fullmatch("[0-9]+", v), raw
            v = int(v)
        fields[k] = v
    required = {"outcome", "active", "allowance_us"}
    assert required <= fields.keys() <= required | {"elapsed_us", "samples"}, fields
    assert fields["outcome"] in ("complete", "deadline", "prefix", "timeout")
    assert 1 <= fields["active"] <= 16 and fields["allowance_us"] >= 1000
    # Header durations are rounded to a microsecond. Both earlier stages
    # consume the caller's budget before the search window opens.
    used = (stages["acquire"] + stages["queue"]) * 1000
    budget = q["budget_ms"]
    reserve = min(18, budget // 12) if fields["active"] > 1 else min(5, budget // 20)
    maximum = max(1000, (budget - max(1, reserve)) * 1000 - used)
    assert fields["allowance_us"] <= maximum + 2, (fields, stages)
    assert used + fields["allowance_us"] <= budget * 1000 + 2, (fields, stages)
    if "samples" in fields:
        assert fields["samples"] <= q["max_samples"]
    return fields


def check_moves(reply, state, included=None):
    """Validate the *entire* menu against the independently fetched actor view."""
    h = state["hand"]
    legal = h["legal"]
    me = h["seats"][h["actor"]]
    assert me["roster_index"] == state["me"] and legal
    rows = reply["actions"]
    seen = set()
    for row in rows:
        a, to = row["action"], row["to"]
        assert integer(to) and (a, to) not in seen
        seen.add((a, to))
        if a == "raise_to":
            assert legal["min_raise_to"] and legal["min_raise_to"] <= to <= legal["max_raise_to"]
        else:
            assert to == 0 and a in ("fold", "check", "call", "all_in")
            if a == "check":
                assert legal["check"]
            elif a == "all_in":
                assert legal["all_in"]
            else:
                assert not legal["check"] and legal["call_add"] > 0
        assert number(row["frequency"]) and 0 <= row["frequency"] <= 1
    close(sum(row["frequency"] for row in rows), 1)
    if included is not None:
        if included == me["stack"] + me["bet"]:
            assert ("all_in", 0) in seen and ("raise_to", included) not in seen
        else:
            assert ("raise_to", included) in seen
    assert integer(reply["selected"]) and reply["selected"] < len(rows)
    selected = rows[reply["selected"]]
    assert (reply["action"], reply["to"]) == (selected["action"], selected["to"])
    assert selected["frequency"] > 0
    if reply["source"] == "study":
        return
    required = {("check", 0)} if legal["check"] else {("fold", 0), ("call", 0)}
    assert required <= seen
    n, baseline = reply["samples"], reply["baseline"]
    assert integer(baseline) and baseline < len(rows)
    assert reply["fallback"] is (n < 8)
    assert reply["source"] == ("baseline" if n < 8 else "rollout")
    if n < 8:
        assert reply["selected"] == baseline and selected["frequency"] == 1
    assert reply["ev"] == selected["ev"]
    for i, row in enumerate(rows):
        assert integer(row["visits"]) and row["visits"] == n
        if n:
            assert number(row["ev"]) and row["ev"] >= -me["stack"] - 1e-7
            if row["action"] == "fold":
                close(row["ev"], 0)
        else:
            assert row["ev"] is None
        if n < 2:
            assert row["se"] is None and row["paired_se"] is None and "difference_se" not in row
            continue
        assert number(row["se"]) and row["se"] >= 0
        diff = row["difference_se"]
        assert len(diff) == len(rows) and diff[i] == 0
        close(row["paired_se"], diff[baseline])
        for j, b in enumerate(rows):
            assert number(diff[j]) and diff[j] >= 0
            close(diff[j], b["difference_se"][i])
            assert abs(row["se"] - b["se"]) - 1e-7 <= diff[j] <= row["se"] + b["se"] + 1e-7
    if n >= 8:
        # A partially published batch must use one consistent set of
        # moments for the EVs, paired errors, sample count and policy.
        # These fixtures reach the tested nodes with all seats still in play.
        risk = [dict(all_in=me["stack"], raise_to=row["to"] - me["bet"],
                     call=legal["call_add"]).get(row["action"], 0) for row in rows]
        decay = min(1.0, math.sqrt(32 / n))
        penalty = .8 if len(h["seats"]) == 2 else 1.64
        temperature = (.12 * state["bb"] + .005 * h["pot"]) * decay
        prior = reply.get("book_action")
        scores = [a["ev"] - penalty * a["paired_se"] - max(0, risk[i] - risk[baseline]) / n
                  + (.15 * state["bb"] * decay if i == prior else 0.)
                  for i, a in enumerate(rows)]
        top = max(scores)
        mass = [math.exp((s - top) / temperature) for s in scores]
        for action, weight in zip(rows, mass):
            close(action["frequency"], weight / sum(mass), 1e-9)


@dataclass
class Response:
    status: int
    headers: dict
    raw: bytes
    body: dict
    client_ms: float


class Audit:
    def __init__(self, port, legacy):
        self.port, self.legacy = port, legacy
        self.events, self.rejected = [], Counter()
        self.applies = 0
        self.version = self.http("health").body["version"]

    def http(self, path, data=None, who=None, expected=(200,), *, sent=None):
        headers = {"Content-Type": "application/json"}
        if who:
            headers.update({"X-Room": who["room"], "X-Token": who["token"]})
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=6)
        payload = json.dumps(data).encode() if data is not None else None
        start = time.perf_counter_ns()
        try:
            conn.request("POST" if payload else "GET", "/api/" + path, payload, headers)
            if sent is not None:
                sent.set()
            r = conn.getresponse()
            raw = r.read()
            elapsed = (time.perf_counter_ns() - start) / 1e6
            h = {k.lower(): v for k, v in r.getheaders()}
            assert r.status in expected, (path, r.status, expected)
            if path != "decisions" or r.status not in (200, 408) or self.legacy:
                assert SEARCH not in h, (path, r.status)
            if r.status != 408:
                assert TIMEOUT not in h
            if r.status not in (200, 408):
                assert "server-timing" not in h
            return Response(r.status, h, raw, json.loads(raw) if r.status < 300 else {}, elapsed)
        finally:
            conn.close()

    def reject(self, q, who, code, path="decisions"):
        self.http(path, q, who, (code,))
        self.rejected[str(code)] += 1

    def state(self, who):
        return self.http("state", who=who).body

    def table(self, size, *, river=False):
        create = dict(name="P0", capacity=size, bots=0, sb=2, bb=5,
                      min_buy_in=20, max_buy_in=800, buy_in=500)
        host = self.http("create", create).body
        seats = [host] + [self.http("join", dict(room=host["room"], name=f"P{i}",
                                                  buy_in=500-i*10)).body for i in range(1, size)]
        s = self.http("command", dict(seq=self.state(host)["seq"], action="start"), host).body
        while True:
            h = s["hand"]
            who = seats[h["seats"][h["actor"]]["roster_index"]]
            s = self.state(who)
            if not river or h["street"] == "river":
                return who, s, seats
            action = "check" if s["hand"]["legal"]["check"] else "call"
            s = self.http("command", dict(seq=s["seq"], action=action), who).body

    def request(self, q, who):
        return self.http("decisions", q, who, (200, 408))

    def check(self, response, q, state, *, cached=None):
        h, b = response.headers, response.body
        stages = timings(h.get("server-timing"))
        report = search_header(h[SEARCH], q, stages) if SEARCH in h else None
        event = dict(id=q["decision_id"], players=len(state["hand"]["seats"]),
                     street=state["hand"]["street"], budget_ms=q["budget_ms"],
                     status=response.status, client_ms=round(response.client_ms, 3), stages_ms=stages)
        self.events.append(event)
        if report:
            event["search"] = report
        if response.status == 408:
            assert cached is None and h.get(TIMEOUT) in STAGES, h
            stage = event["timeout_stage"] = h[TIMEOUT]
            assert list(stages)[-2] == stage
            if stage in ("acquire", "queue"):
                assert report is None
            if stage == "validate" and not self.legacy:
                assert report is not None
            if report:
                assert report["outcome"] == "timeout"
            event["kind"] = "timeout"
            return
        assert b["seq"] == q["seq"] and b["decision_id"] == q["decision_id"]
        assert b["version"] == self.version
        if cached is not None:
            assert response.raw == cached.raw and b == cached.body, "cached response changed"
            assert report is None and list(stages) == ["acquire", "total"]
            event["kind"] = "hit"
            return
        assert list(stages) == [*STAGES, "total"]
        assert number(b["server_ms"]) and 0 <= b["server_ms"] < q["budget_ms"]
        assert b["server_ms"] <= stages["total"] + .004
        event["server_ms"] = b["server_ms"]
        check_moves(b, state, q.get("include_to"))
        if "job" in q:
            assert report is None and b["source"] == "study" and b["study"]["job"] == q["job"]
            event["kind"] = "study"
            return
        assert not {"cards", "seats", "token", "hole"}.intersection(b)
        assert integer(b["seed"]) and b["seed"] < 2**53
        if q.get("use_book"):
            assert integer(b["book_action"]) and b["book_action"] < len(b["actions"])
        else:
            assert "book_action" not in b
        n, cap = b["samples"], q["max_samples"]
        assert integer(n) and n <= cap
        assert b["stop_reason"] == ("samples" if n == cap else "deadline")
        assert b["range_model"] == q.get("range_model", "conditioned_v1" if q.get("conditioned") else "legacy_v1")
        assert number(b["elapsed_ms"]) and 0 <= b["elapsed_ms"] <= b["server_ms"] + .002
        if not self.legacy:
            assert report, "Fresh search did not return X-PokerLab-Search"
            assert report["samples"] == n
            close(report["elapsed_us"], b["elapsed_ms"] * 1000, .501)
            if report["outcome"] == "prefix":
                assert n >= 8
                assert report["elapsed_us"] <= report["allowance_us"] + 1
            else:
                assert report["outcome"] == ("complete" if n == cap else "deadline")
        event.update(kind="new", model=b["range_model"], samples=n, max_samples=cap,
                     elapsed_ms=b["elapsed_ms"], fallback=b["fallback"], rows=len(b["actions"]),
                     stop_reason=b["stop_reason"], seed=b["seed"])

    def query(self, q, who, state, *, require_complete=True):
        reply = self.request(q, who)
        self.check(reply, q, state)
        if reply.status == 408:
            assert not require_complete, q["decision_id"]
            self.reject(key(q), who, 409, "decisions/apply")
            return None
        if require_complete and "job" not in q:
            assert reply.body["samples"] == q["max_samples"]
        self.check(self.request(q, who), q, state, cached=reply)
        return reply

    def apply_once(self, q, who, before, reply):
        results = simultaneous([lambda: self.http("decisions/apply", key(q), who, (200, 409))] * 4)
        assert sorted(r.status for r in results) == [200, 409, 409, 409]
        committed, = (r.body for r in results if r.status == 200)
        assert committed["seq"] == before["seq"] + 1 == self.state(who)["seq"]
        old = before["hand"]["events"]
        new = committed["hand"]["events"]
        assert new[:len(old)] == old
        first = new[len(old)]
        assert first["seat"] == before["hand"]["actor"]
        chosen = reply.body["action"]
        if chosen == "raise_to":
            assert first["kind"] in ("bet", "raise") and first["to"] == reply.body["to"]
        elif chosen == "all_in":
            assert first["all_in"]
        else:
            assert first["kind"] == chosen, (first["kind"], chosen)
        self.reject(key(q), who, 409, "decisions/apply")
        self.reject(q, who, 409)
        self.applies += 1

    def ownership_and_race(self):
        who, state, seats = self.table(2)
        other = next(s for s in seats if s != who)
        q = dict(seq=state["seq"], decision_id="race", budget_ms=1000, max_samples=128, include_to=73)
        wrong = dict(who, token="invalid")
        for edits, code in [({"seed": 42}, 422), ({"budget_ms": 1}, 422), ({"max_samples": 10001}, 422),
                            ({"include_to": 6}, 409), ({"seq": state["seq"] - 1}, 409),
                            ({"conditioned": True, "range_model": "conditioned_v2"}, 409)]:
            self.reject(dict(q, **edits), who, code)
        self.reject(q, other, 409)
        self.reject(q, wrong, 401)
        burst = simultaneous([lambda: self.request(q, who)] * 6)
        # Count actual work from request-local timings, not a repeated body.
        fresh, = [r for r in burst if "search" in timings(r.headers["server-timing"])]
        assert fresh.status == 200 and fresh.body["samples"] == q["max_samples"]
        for r in burst:
            self.check(r, q, state, cached=None if r is fresh else fresh)
        self.reject(q, wrong, 401)
        self.reject(q, other, 409)
        self.reject(key(q), wrong, 401, "decisions/apply")
        self.reject(key(q), other, 409, "decisions/apply")
        for edit in (dict(include_to=74), dict(range_model="conditioned_v2"), dict(budget_ms=999)):
            self.reject(dict(q, **edit), who, 409)
        # A six-request race consumes one of eight entries. Fill exactly seven
        # more, including both sample thresholds and an all-in total.
        variants = [dict(max_samples=1), dict(max_samples=7), dict(max_samples=8),
                    dict(conditioned=True), dict(range_model="conditioned_v1"),
                    dict(range_model="conditioned_v2", include_to=500),
                    dict(range_model="conditioned_v3", use_book=True)]
        for i, opts in enumerate(variants):
            self.query({**q, "decision_id": f"v{i}", "max_samples": 32, **opts}, who, state)
        self.reject(dict(q, decision_id="ninth"), who, 429)
        self.check(self.request(q, who), q, state, cached=fresh)
        assert self.state(who)["hand"] == state["hand"]
        self.apply_once(q, who, state, fresh)

    def manual_move(self):
        # Race the actual command endpoint against a pending estimate. A
        # computation that loses the race cannot be replayed at the new seq.
        who, state, _ = self.table(3)
        q = dict(seq=state["seq"], decision_id="manual", budget_ms=180, max_samples=10000,
                 range_model="conditioned_v2", include_to=73)
        sent = threading.Event()
        with ThreadPoolExecutor(max_workers=1) as pool:
            pending = pool.submit(self.http, "decisions", q, who, (200, 408, 409), sent=sent)
            assert sent.wait(3)
            time.sleep(.01)
            result = self.http("command", dict(seq=q["seq"], action="raise_to", to=73), who).body
            estimate = pending.result()
        assert result["seq"] == q["seq"] + 1 == self.state(who)["seq"]
        assert result["hand"]["events"][-1]["to"] == 73
        if estimate.status == 409:
            self.rejected["409"] += 1
        else:
            self.check(estimate, q, state)
        self.manual_status = estimate.status
        self.reject(q, who, 409)
        self.reject(key(q), who, 409, "decisions/apply")

    def deadlines(self):
        # Exercise overlap across distinct tables. A prefix is a permitted
        # scheduler outcome, not something a short black-box run can force.
        scenarios = []
        for size, budget in ((2, 40), (3, 50), (6, 70), (9, 90)):
            who, state, _ = self.table(size)
            q = dict(seq=state["seq"], decision_id=f"parallel_{size}", budget_ms=budget,
                     max_samples=10000, include_to=73, range_model="conditioned_v2")
            scenarios.append((q, who, state))
        answers = simultaneous([lambda q=q, who=who: self.request(q, who) for q, who, _ in scenarios])
        delivered = 0
        for (q, who, state), reply in zip(scenarios, answers):
            self.check(reply, q, state)
            assert self.state(who)["hand"] == state["hand"]
            if reply.status == 408:
                self.reject(key(q), who, 409, "decisions/apply")
                continue
            self.check(self.request(q, who), q, state, cached=reply)
            if reply.body["samples"] < q["max_samples"]:
                delivered += int(reply.body["samples"] >= 8)
                self.apply_once(q, who, state, reply)

        # A competing short request may expire before admission. A timeout
        # must not leave an applicable move or an immutable cached result.
        who, state, _ = self.table(9)
        q = dict(seq=state["seq"], decision_id="long", budget_ms=150, max_samples=10000,
                 range_model="conditioned_v2", include_to=73)
        short = dict(q, decision_id="short", budget_ms=2)
        with ThreadPoolExecutor(max_workers=1) as pool:
            future = pool.submit(self.request, q, who)
            time.sleep(.012)
            quick = self.request(short, who)
            long = future.result()
        self.check(long, q, state)
        self.check(quick, short, state)
        if quick.status == 408:
            self.reject(key(short), who, 409, "decisions/apply")
            self.query(short, who, state, require_complete=False)
        else:
            self.check(self.request(short, who), short, state, cached=quick)
        if long.status == 408:
            self.reject(key(q), who, 409, "decisions/apply")
        else:
            self.check(self.request(q, who), q, state, cached=long)
            delivered += int(8 <= long.body["samples"] < q["max_samples"])
            self.apply_once(q, who, state, long)
        assert delivered, "No usable early-stop sample observed. Inspect load and rerun."

    def matched_study(self):
        who, state, _ = self.table(2, river=True)
        q = dict(seq=state["seq"], decision_id="river", budget_ms=1000, max_samples=32,
                 include_to=37, range_model="conditioned_v2")
        self.reject(dict(q, range_model="conditioned_v3"), who, 409)
        self.query(q, who, state)
        hand = state["hand"]
        cards = hand["seats"][hand["actor"]]["cards"]
        free = [r+s for r in "23456789TJQKA" for s in "cdhs" if r+s not in cards + hand["board"]]
        combo = "".join(reversed(cards))
        config = dict(board=hand["board"], oop=[combo], ip=["".join(free[:2])], pot=hand["pot"],
                      stack=min(s["stack"] for s in hand["seats"]), min_bet=state["bb"], bets=[100],
                      iterations=50, algorithm="dcfr", locks=[dict(node=0, combo=combo, strategy=[0, 1])])
        job = self.http("jobs", config, expected=(202,)).body["id"]
        end = time.monotonic() + 6
        while time.monotonic() < end:
            status = self.http("jobs/" + job).body["status"]
            if status == "done":
                break
            assert status != "error"
            time.sleep(.02)
        else:
            raise AssertionError("Small matched river solve did not finish")
        study = dict(seq=state["seq"], decision_id="study", budget_ms=1000, job=job)
        self.reject(dict(study, include_to=10), who, 409)
        r = self.query(study, who, state)
        assert (r.body["action"], r.body["to"]) == ("raise_to", hand["pot"])
        self.apply_once(study, who, state, r)


def key(q):
    return {"seq": q["seq"], "decision_id": q["decision_id"]}


def simultaneous(tasks):
    gate = threading.Barrier(len(tasks), timeout=5)

    def call(task):
        gate.wait()
        return task()

    with ThreadPoolExecutor(max_workers=len(tasks)) as pool:
        return list(pool.map(call, tasks))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    default = os.environ.get("POKERLAB_BIN")
    parser.add_argument("--binary", type=Path, default=default, required=not default)
    parser.add_argument("--report", type=Path)
    parser.add_argument("--legacy", action="store_true", help="Expect the pre-0.46 response without search headers")
    args = parser.parse_args()
    if not __debug__:
        parser.error("Run without python -O to keep assertions enabled")
    started = time.monotonic()
    with private_server(args.binary) as port:
        audit = Audit(port, args.legacy)
        audit.ownership_and_race()
        audit.manual_move()
        audit.deadlines()
        audit.matched_study()
    counts = Counter(row["kind"] for row in audit.events)
    outcomes = Counter(row["search"]["outcome"] for row in audit.events if "search" in row)
    new = [row for row in audit.events if row["kind"] == "new"]
    summary = dict(version=audit.version, legacy=args.legacy, kinds=dict(counts), outcomes=dict(outcomes),
                   fallback=sum(row["fallback"] for row in new),
                   early_stops=sum(row["samples"] < row["max_samples"] for row in new),
                   verified_rows=sum(row["rows"] for row in new), applied_once=audit.applies,
                   manual_race_status=audit.manual_status, rejected=dict(audit.rejected),
                   duration_s=round(time.monotonic() - started, 3))
    if args.report:
        with args.binary.open("rb") as binary:
            digest = hashlib.sha256()
            for chunk in iter(lambda: binary.read(1024*1024), b""):
                digest.update(chunk)
        args.report.parent.mkdir(parents=True, exist_ok=True)
        args.report.write_text(json.dumps(dict(summary=summary, sha256=digest.hexdigest(), requests=audit.events),
                                          indent=2, allow_nan=False) + "\n", encoding="utf-8")
    print(json.dumps(summary, sort_keys=True))


if __name__ == "__main__":
    main()
