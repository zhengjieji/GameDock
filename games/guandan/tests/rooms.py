"""Exercise platform authentication, ownership, recovery and room boundaries."""

from concurrent.futures import ThreadPoolExecutor
from http.client import HTTPConnection
from pathlib import Path
from tempfile import TemporaryDirectory
from urllib.parse import quote, urlsplit
import json
import os
import secrets
import subprocess
import sys


def exercise(url, key, previous):
    def call(user, command, *, scope="", status=200, trusted=True, **fields):
        headers = {"Content-Type": "application/json", "X-Platform-User": user,
                   "X-Platform-Name": quote("昵称" if user == "owner" else user)}
        if trusted:
            headers["X-Platform-Key"] = key
        if scope:
            headers["X-Platform-Room"] = scope
        http = HTTPConnection(url.hostname, url.port, timeout=10)
        try:
            if command == "resume":
                http.request("GET", "/api/platform/resume", headers=headers)
            elif command in ("platform/rooms", "platform/results"):
                http.request("GET", "/api/" + command, headers=headers)
            else:
                http.request("POST", "/api/" + command, json.dumps(fields).encode(), headers)
            response = http.getresponse()
            payload = json.load(response)
            assert response.status in (status if isinstance(status, tuple) else (status,)), (
                command, user, response.status, status, payload.get("error"))
            assert response.getheader("Cache-Control") == "no-store"
            assert ("removed_user" in payload) == (command == "kick" and response.status == 200)
            return payload
        finally:
            http.close()

    def dock(command, **kwargs):
        return call("dock_service", "platform/" + command, **kwargs)

    if previous:
        data = dock("results")
        assert data["pending"] == 1 and data["results"][0]["id"] == previous
        assert dock("rooms") == {"rooms": []}
        assert dock("ack", ids=[previous]) == {"acked": 1}
        assert dock("ack", ids=[previous]) == {"acked": 0}
        assert dock("results") == {"results": [], "more": False, "pending": 0}
        print("PASS restart preserves unacknowledged replays and acknowledgement is idempotent")
        return None

    for op, fields in (("rooms", {}), ("results", {}), ("close", dict(code="AAAAAA", id="x")), ("ack", dict(ids=[]))):
        call("owner", "platform/" + op, status=403, **fields)
        call("g123", "platform/" + op, scope="AAAAAA", status=403, **fields)
        dock(op, status=403, trusted=False, **fields)
        dock(op, status=403, scope="AAAAAA", **fields)
    call("dock_service", "create", status=401, level=2)
    call("owner", "create", trusted=False, status=401, level=2)
    for name in ("Bot 1", "b O t 2", "ＢＯＴ３", "Bot-4", "Bo\u200bt 1"):
        call("owner", "create", status=400, level=2, name=name)
    call("owner", "resume", trusted=False, status=401)
    call("g123", "resume", status=401)
    assert not call("owner", "resume")["active"]
    # A new device recovers the existing solo room rather than allocating a
    # second table. Only the original identity can resume the private hand.
    single = call("owner", "create", level=2, solo=True)
    saved = dict(token=single["token"], code=single["state"]["code"])
    assert call("owner", "resume") == {**saved, "active": True, "solo": True, "host": True, "can_join": False}
    call("owner", "create", level=2, solo=True, status=400)
    call("owner", "create", level=2, status=400)
    call("player1", "join", code=saved["code"], status=400)
    call("player1", "state", **saved, status=400)
    pending = call("player1", "create", level=2)
    call("owner", "join", code=pending["state"]["code"], status=400)
    call("player1", "leave", code=pending["state"]["code"], token=pending["token"])
    returned = call("owner", "join", code=saved["code"])
    assert returned["token"] == saved["token"] and returned["state"]["hand"] == single["state"]["hand"]
    call("owner", "leave", **saved)
    assert not call("owner", "resume")["active"]
    host = call("owner", "create", level=2, seconds=0)
    call("owner", "create", level=2, solo=True, status=400)
    code = host["state"]["code"]
    auth = dict(code=code, token=host["token"])
    lobby, = dock("rooms")["rooms"]
    assert lobby["phase"] == "waiting" and lobby["capacity"] == 4 and lobby["can_join"]
    assert lobby["players"][0]["uid"] == "owner" and lobby["players"][0]["host"]
    assert len(lobby["players"]) == 1 and host["token"] not in json.dumps(lobby)
    dock("close", code=code, id="stale", status=409)
    call("owner", "extend", status=400, seq=host["state"]["seq"], **auth)
    call("player1", "join", code=code, name="昵 称", status=400)
    assert host["state"]["names"][0] == "昵称"
    assert call("owner", "resume") == {**auth, "active": True, "host": True, "can_join": True, "solo": False}
    call("owner", "create", level=2, status=400)
    call("player1", "state", **auth, status=400)
    call("player1", "leave", **auth, status=400)
    call("g123", "join", code=code, scope="AAAA01", status=400)
    call("g123", "create", solo=True, level=2, scope=code, status=400)
    call("g123", "create", level=2, scope=code, status=400)
    second = call("player1", "create", level=2)
    other = second["state"]["code"]
    call("player1", "join", code=code, status=400)

    # Two tabs joining different rooms must settle on exactly one seat.
    with ThreadPoolExecutor(max_workers=2) as pool:
        joins = list(pool.map(
            lambda c: call("u12", "join", code=c, status=(200, 400)), (code, other)))
    assert sum("token" in j for j in joins) == 1
    seat = next(j for j in joins if "token" in j)
    active = call("u12", "resume")
    assert call("u12", "join", code=active["code"])["token"] == seat["token"] == active["token"]
    call("u12", "leave", code=active["code"], token=active["token"])
    assert not call("u12", "resume")["active"]
    call("player1", "leave", code=other, token=second["token"])
    call("owner", "join", code=other, status=400)

    guest = call("g123", "join", scope=code, code=code, seat=3, name="Guest 1")
    guest_auth = dict(code=code, token=guest["token"], scope=code)
    call("u12", "join", code=code, name="guest１", status=400)
    assert not call("g123", "resume", scope=code)["host"]
    assert call("g123", "join", code=code, scope=code)["token"] == guest["token"]
    seq = guest["state"]["seq"]
    call("g123", "kick", seat=0, seq=seq, **guest_auth, status=400)
    call("g123", "transfer", seat=0, seq=seq, **guest_auth, status=400)
    call("owner", "kick", seat=0, seq=seq, **auth, status=400)
    call("owner", "kick", seat=3, seq=seq - 1, **auth, status=409)
    change = call("owner", "transfer", seat=3, seq=seq, **auth)
    assert change["owner"] == 3
    assert call("g123", "resume", scope=code)["host"]
    back = call("g123", "transfer", seat=0, seq=change["seq"], **guest_auth)
    after = call("owner", "kick", seat=3, seq=back["seq"], **auth)
    assert after["removed_user"] == "g123" and not after["humans"][3]
    assert not call("g123", "resume", scope=code)["active"]
    call("g123", "state", **guest_auth, status=400)
    call("g123", "join", code=code, scope=code, name="new", status=400)
    call("owner", "state", **auth)
    for user, i in zip(("u1", "u2", "u3"), (1, 2, 3)):
        seated = call(user, "join", code=code, seat=i)
    assert not call("owner", "resume")["can_join"]
    game = call("owner", "start", seq=seated["state"]["seq"], **auth)
    assert not call("owner", "resume")["can_join"]
    call("owner", "kick", seat=2, seq=game["seq"], status=400, **auth)
    assert call("owner", "join", code=code)["token"] == host["token"]
    call("owner", "leave", **auth)
    assert call("u1", "resume")["host"]
    assert not call("owner", "resume")["active"]
    current, = dock("rooms")["rooms"]
    assert current["id"] == lobby["id"] and current["phase"] == "playing" and not current["can_join"]
    assert current["players"][0]["uid"] == "" and current["players"][0]["bot"]
    assert current["players"][1]["host"] and not current["players"][1]["bot"]
    assert dock("close", code=code, id=current["id"])["closed"]
    assert not call("u1", "resume")["active"] and not dock("rooms")["rooms"]
    assert not dock("results")["results"]
    print("PASS platform scope, private seats, atomic joins, recovery, moderation and room closure")

    # Run two real deals with all four private seat tokens. The leaders play one
    # card each time, forcing a double win, then tribute or resistance.
    users = ["owner", "u1", "u2", "u3"]
    seats = []
    for i, user in enumerate(users):
        entry = call(user, "join", code=code, seat=i) if i else call(user, "create", level=2, seconds=0)
        state = entry["state"]
        code = state["code"]
        seats.append(dict(code=code, token=entry["token"]))
    state = call(users[0], "start", seq=state["seq"], **seats[0])
    for sequence in (1, 2):
        for _ in range(240):
            i = state["turn"]
            current = call(users[i], "state", **seats[i])
            if current["phase"] in ("tribute", "return"):
                action = dict(action=current["phase"], cards=current["options"][:1])
            elif current["top"] is not None:
                action = dict(action="pass")
            else:
                action = dict(action="play", cards=current["hand"][:1])
            state = call(users[i], "act", **action, seq=current["seq"], **seats[i])
            if state["phase"] == "round_end":
                break
        assert state["phase"] == "round_end"
        between, = dock("rooms")["rooms"]
        assert between["phase"] == "between"
        data = dock("results")
        assert data["pending"] == sequence and not data["more"]
        result = data["results"][-1]
        assert result["room"] == code and result["room_id"] == between["id"]
        assert result["round"] == sequence and result["ended"] > 0
        assert all(p["uid"] == users[p["seat"]] and not p["bot"] for p in result["players"])
        assert all(p["win"] == (p["team"] == state["winner"]) for p in result["players"])
        assert sorted(p["delta"] for p in result["players"]) == [0, 0, 3, 3]
        assert sorted(p["rank"] for p in result["players"]) == [1, 2, 4, 4]
        assert all(s["token"] not in json.dumps(result) for s in seats)
        replay = result["replay"]
        assert replay["events"] == state["events"] and replay["end_hands"] == state["end_hands"]
        for i, user in enumerate(users):
            final = call(user, "state", **seats[i])
            assert replay["views"][i] == {k: final[k] for k in ("review", "advice")}
        if sequence == 1:
            for i, user in enumerate(users):
                state = call(user, "next", round=1, seq=state["seq"], **seats[i])
    for i, user in enumerate(users):
        call(user, "leave", **seats[i])
    assert not dock("rooms")["rooms"] and data == dock("results")
    first, second = [r["id"] for r in data["results"]]
    assert first != second
    call("owner", "platform/ack", ids=[first], status=403)
    dock("ack", ids=["../invalid"], status=400)
    assert dock("ack", ids=[first, first]) == {"acked": 1}
    assert dock("results")["pending"] == 1
    print("PASS private service, stable room IDs, two settled deals, four views, retained results")
    return second


def main(binary):
    with TemporaryDirectory(dir=".") as scratch:
        file = Path(scratch, "platform-key")
        key = secrets.token_hex(32)
        file.write_text(key + "\n", encoding="ascii")
        pending = Path(scratch, "pending")
        previous = None
        for _ in range(2):
            with subprocess.Popen(
                [str(Path(binary).resolve()), "--bind", "127.0.0.1:0"],
                env={**os.environ, "GUANDANLAB_PLATFORM_KEY_FILE": str(file.resolve()),
                     "GUANDANLAB_RESULTS_DIR": str(pending.resolve())},
                stdout=subprocess.PIPE, encoding="utf-8",
            ) as server:
                try:
                    previous = exercise(urlsplit(server.stdout.readline().split()[1]), key, previous)
                finally:
                    server.terminate()
        assert not list(pending.iterdir())


if __name__ == "__main__":
    main(sys.argv[1])
