"""Continuous authenticated loopback play, stream consistency and crash recovery.
python tests/endurance.py SECONDS OUTPUT.json
"""
from security import Security, TABLE, BIN, connect
import hashlib
import json
from math import ceil
from pathlib import Path
import sys
import time


def run(case, duration, output):
    case.setUp()
    seats, sessions = [], []
    for name in ["alice", "bob"]:
        sessions.append(case.login(name))
        if not seats:
            seats.append(case.api("create", dict(TABLE, capacity=2), sessions[0]))
        else:
            seats.append(case.api("join", dict(room=seats[0]["room"], name=name, buy_in=200), sessions[1]))
    start = time.monotonic()
    meta = {"sha256": hashlib.sha256(BIN.read_bytes()).hexdigest(), "requested_s": duration,
            "hands": 0, "moves": 0, "restarts": 0, "ticks": 0, "ws_frames": 0,
            "fallbacks": 0, "complete": False, "samples": []}
    timings = []
    v = case.api("state", session=sessions[0], seat=seats[0])
    while time.monotonic() - start < duration:
        begin = time.monotonic()
        with connect(case.url.replace("http:", "ws:") + "/api/ws", proxy=None) as ws:
            ws.send(json.dumps(dict(seats[0], session=sessions[0])))
            while time.monotonic()-start < duration and time.monotonic()-begin < 120:
                if not v.get("hand") or v["hand"]["street"] == "finished":
                    for i, p in enumerate(v["players"]):
                        if p["stack"] < 40:
                            v = case.api("command", dict(action="rebuy", buy_in=200, seq=v["seq"]),
                                         sessions[i], seats[i])
                    v = case.api("command", dict(action="start", seq=v["seq"]), sessions[0], seats[0])
                    meta["hands"] += 1
                h = v["hand"]
                i = h["seats"][h["actor"]]["roster_index"]
                key = dict(seq=v["seq"], decision_id=f"s{v['seq']}")
                query = dict(key, use_book=True, budget_ms=250, max_samples=96)
                t = time.monotonic()
                r = case.api("decisions", query, sessions[i], seats[i])
                timings.append((time.monotonic()-t)*1000)
                case.assertEqual(r, case.api("decisions", query, sessions[i], seats[i]))
                meta["fallbacks"] += int(r["fallback"])
                v = case.api("decisions/apply", key, sessions[i], seats[i])
                case.assertEqual(v["seq"], key["seq"]+1)
                meta["moves"] += 1
                while True:
                    update = json.loads(ws.recv(timeout=6))
                    meta["ws_frames"] += 1
                    case.assertEqual(update["me"], 0)
                    if update.get("hand"):
                        for p in update["hand"]["seats"]:
                            if p["roster_index"] != 0:
                                shown = (update["hand"]["street"] == "finished" and
                                         all(x["state"] != "folded" for x in update["hand"]["seats"]))
                                case.assertEqual(len(p["cards"]), 2 if shown else 0)
                    if update["seq"] >= v["seq"]:
                        break
                case.assertEqual(update["seq"], v["seq"])
                meta["ticks"] += 1
                time.sleep(.07)
        seq = v["seq"]
        before = case.api("state", session=sessions[0], seat=seats[0])
        case.stop()
        case.start()
        sessions = [case.login(n) for n in ("alice", "bob")]
        v = case.api("state", session=sessions[0], seat=seats[0])
        case.assertEqual(v["seq"], seq)
        for k in ("players", "hand", "room", "me"):
            case.assertEqual(v[k], before[k])
        meta["restarts"] += 1
        meta["elapsed_s"] = round(time.monotonic()-start, 3)
        ordered = sorted(timings)
        meta["decision_ms"] = {f"p{p}": round(ordered[ceil(len(ordered)*p/100)-1], 3)
                               for p in (50, 95, 99, 100)}
        meta["samples"].append([meta["elapsed_s"],meta["moves"],
                                sum(p.stat().st_size for p in case.state.glob("*.rr1"))])
        meta["complete"] = meta["elapsed_s"] >= duration
        output.write_text(json.dumps(meta, indent=2)+"\n")
        print(meta["samples"][-1], flush=True)


if __name__ == "__main__":
    worker = Security()
    try:
        run(worker, int(sys.argv[1]), Path(sys.argv[2]))
    finally:
        worker.doCleanups()
