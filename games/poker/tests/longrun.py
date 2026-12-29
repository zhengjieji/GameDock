"""Real, continuous private play and auth expiry with the released binary.

POKERLAB_BIN=/absolute/path/pokerlab python tests/longrun.py report.json
Use --seconds 15 --interval .15 for a quick health check.
The network is loopback only. No persistent user credentials are read or saved.
"""
import argparse
import datetime
import hashlib
import json
import math
import os
from pathlib import Path
import sys
import time
from security import Security, TABLE, BIN, connect, ConnectionClosed

SESSION_S = 12 * 3600
ROOM_S = 3 * 3600
SWEEP_S = 60
MAX_TICK_S = 55


def utc():
    return datetime.datetime.now(datetime.timezone.utc).isoformat(timespec="seconds")


def resources(proc):
    if sys.platform.startswith("linux"):
        info = Path(f"/proc/{proc.pid}/status").read_text().splitlines()
        return {"rss": int(next(x for x in info if x.startswith("VmRSS:")).split()[1]) * 1024,
                "handles": len(list(Path(f"/proc/{proc.pid}/fd").iterdir()))}
    if sys.platform == "win32":
        import ctypes as c
        class Counters(c.Structure):
            _fields_ = [("cb", c.c_uint32), ("faults", c.c_uint32)] + [
                (k, c.c_size_t) for k in ("peak", "rss", "pp", "p", "pnp", "np",
                                           "commit", "peak_commit", "private")]
        values = Counters()
        values.cb = c.sizeof(values)
        handle = c.c_void_p(int(proc._handle))
        handles = c.c_uint32()
        if not c.windll.psapi.GetProcessMemoryInfo(handle, c.byref(values), values.cb):
            raise c.WinError()
        if not c.windll.kernel32.GetProcessHandleCount(handle, c.byref(handles)):
            raise c.WinError()
        return {"rss": values.rss, "private": values.private, "handles": handles.value}
    return {}


def record(path, meta, start, times, status):
    samples = sorted(times)
    meta.update(status=status, elapsed_s=round(time.monotonic()-start, 2), updated=utc())
    if samples:
        meta["decision_ms"] = {f"p{p}": round(samples[math.ceil(p*len(samples)/100)-1], 3)
                               for p in (50, 95, 99, 100)}
    tmp = path.with_name(f".{path.name}.{os.getpid()}.partial")
    tmp.write_text(json.dumps(meta, indent=2)+"\n", encoding="utf-8")
    tmp.replace(path)


def run(c, args):
    binary_hash = hashlib.sha256(BIN.read_bytes()).hexdigest()
    c.setUp()
    start = time.monotonic()
    end = start + args.seconds
    required_expiries = args.seconds // SESSION_S
    pid = c.proc.pid
    t = []
    meta = dict(start=utc(), seconds=args.seconds, interval=args.interval,
                sha256=binary_hash,
                server_pid=pid, harness_pid=os.getpid(), hands=0, moves=0,
                frames=0, fallbacks=0, auth_expiries=0, auth_events=[],
                required_expiries=required_expiries, idle_expired=False, idle_file_removed=False,
                max_tick_s=0, samples=[])
    def sample():
        size = 0
        for path in c.state.glob("*.rr1"):
            try:
                size += path.stat().st_size
            except FileNotFoundError:
                # A background sweep can unlink a stale room during enumeration.
                continue
        item = dict(t=round(time.monotonic()-start, 2), moves=meta["moves"],
                    bytes=size,
                    **resources(c.proc))
        meta["samples"].append(item)
        record(args.path, meta, start, t, "running")
        print(utc(), item, flush=True)

    def check(update):
        c.assertEqual(update["me"], 0)
        if update.get("hand"):
            h = update["hand"]
            shown = h["street"] == "finished" and all(p["state"]!="folded" for p in h["seats"])
            for p in h["seats"]:
                if p["roster_index"] != 0:
                    c.assertEqual(len(p["cards"]), 2 if shown else 0)
        meta["frames"] += 1

    last = start
    def tick():
        nonlocal last
        now = time.monotonic()
        c.assertIsNone(c.proc.poll())
        c.assertEqual(c.proc.pid, pid)
        meta["max_tick_s"] = max(round(now-last, 3), meta["max_tick_s"])
        c.assertLess(now-last, MAX_TICK_S, "possible host suspension or stalled event loop")
        last = now
        return now

    ws = None
    try:
        names = ["alice", "bob"]
        def login():
            sessions, sent, received = [], [], []
            for name in names:
                sent.append(time.monotonic())
                sessions.append(c.login(name))
                received.append(time.monotonic())
            expires = [c.api("auth/session", session=s)["expires_at"] for s in sessions]
            c.assertGreater(min(expires)-time.time(), SESSION_S-20)
            c.assertLessEqual(max(expires)-time.time(), SESSION_S)
            return sessions, expires, sent, received
        sessions, expires, sent, received = login()
        host = c.api("create", dict(TABLE, capacity=2), sessions[0])
        guest = c.api("join", dict(room=host["room"], name="Guest", buy_in=200), sessions[1])
        seats = [host, guest]
        idle = c.api("create", TABLE, sessions[0])
        idle_start = time.monotonic()
        live = c.api("create", TABLE, sessions[0])
        idle_file = c.state / (idle["room"] + ".rr1")
        live_file = c.state / (live["room"] + ".rr1")
        c.assertTrue(idle_file.is_file() and live_file.is_file())
        v = c.api("state", session=sessions[0], seat=host)
        due = 0
        before_idle = False
        sweep_due = None
        while True:
            # Include the final sleep in stall detection, even when it crosses
            # the requested duration. A 24h run must observe two real expiries.
            now = tick()
            if now >= end and meta["auth_expiries"] >= required_expiries:
                break
            c.assertLess(now, end + MAX_TICK_S + required_expiries * 10,
                         "did not observe the required session expiries on time")
            wall = time.time()
            remaining = [min(exp-wall, recv+SESSION_S-now)
                         for exp, recv in zip(expires, received)]
            if min(remaining) <= 12:
                # The two logins can straddle an epoch second. Wait until
                # both have expired before checking the two independent seats.
                time.sleep(max(0, max(remaining)+2))
                rejected = []
                for i in range(2):
                    c.api("state", session=sessions[i], seat=seats[i], want=401)
                    rejected.append(time.monotonic())
                with c.assertRaises(ConnectionClosed):
                    ws.recv(timeout=5)
                event = dict(issued_after_s=[round(x-start, 3) for x in sent],
                             issued_before_s=[round(x-start, 3) for x in received],
                             expires_unix_s=expires,
                             http_401_s=[round(x-start, 3) for x in rejected],
                             lifetime_s=[round(r-s, 3) for r, s in zip(rejected, sent)],
                             ws_closed_s=round(time.monotonic()-start, 3))
                meta["auth_events"].append(event)
                # Integer UTC deadlines can fall up to one second before the
                # monotonic TTL. A large UTC step alone does not prove a 12h run.
                for age in event["lifetime_s"]:
                    c.assertGreaterEqual(age, SESSION_S-1)
                    c.assertLess(age, SESSION_S+MAX_TICK_S)
                ws.close()
                ws = None
                sessions, expires, sent, received = login()
                meta["auth_expiries"] += 1
            if ws is None:
                ws = connect(c.url.replace("http:", "ws:")+"/api/ws", proxy=None)
                ws.send(json.dumps(dict(host, session=sessions[0])))
                update = json.loads(ws.recv(timeout=6))
                check(update)
                c.assertEqual(v["seq"], update["seq"])
                v = update
            if now-idle_start >= ROOM_S-90 and not before_idle:
                c.api("state", session=sessions[0], seat=live)
                before_idle = True
            if now-idle_start >= ROOM_S+10 and not meta["idle_expired"]:
                c.assertTrue(before_idle)
                status = c.api("state", session=sessions[0], seat=idle, want=None)
                c.assertIn(status, (404, 410))
                c.api("state", session=sessions[0], seat=live)
                meta["idle_expired"] = True
                meta["idle_rejected_s"] = round(time.monotonic()-idle_start, 3)
                meta["idle_http_status"] = status
                sweep_due = time.monotonic() + 2 * SWEEP_S
            if sweep_due is not None and now >= sweep_due:
                # A 410 alone proves only that requests are blocked. Check
                # cleanup before restarting, since restore also prunes files.
                # The refreshed control room can itself expire later. Check
                # it only here, never relative to the total 24-hour runtime.
                c.assertFalse(idle_file.exists(), "idle room file survived two sweeps")
                c.assertTrue(live_file.is_file(), "refreshed control room file removed")
                c.api("state", session=sessions[0], seat=live)
                meta["idle_file_removed"] = True
                meta["idle_file_checked_s"] = round(time.monotonic()-idle_start, 3)
                sweep_due = None
            if now >= due:
                sample()
                due = now + min(300, max(5, args.seconds/12))
            if not v.get("hand") or v["hand"]["street"] == "finished":
                for i, p in enumerate(v["players"]):
                    if p["stack"] < 40:
                        v = c.api("command", dict(action="rebuy", buy_in=200, seq=v["seq"]),
                                  sessions[i], seats[i])
                v = c.api("command", dict(action="start", seq=v["seq"]), sessions[0], host)
                meta["hands"] += 1
            h = v["hand"]
            i = h["seats"][h["actor"]]["roster_index"]
            key = dict(seq=v["seq"], decision_id=f"long_{v['seq']}")
            req = dict(key, use_book=True, budget_ms=250, max_samples=96)
            began = time.monotonic()
            r = c.api("decisions", req, sessions[i], seats[i])
            t.append((time.monotonic()-began)*1000)
            c.assertEqual(r, c.api("decisions", req, sessions[i], seats[i]))
            meta["fallbacks"] += int(r["fallback"])
            v = c.api("decisions/apply", key, sessions[i], seats[i])
            c.assertEqual(v["seq"], key["seq"]+1)
            while True:
                update = json.loads(ws.recv(timeout=6))
                check(update)
                if update["seq"] >= v["seq"]:
                    break
            c.assertEqual(update["seq"], v["seq"])
            meta["moves"] += 1
            next_tick = min(now+args.interval, end) if now < end else now+args.interval
            delay = next_tick - time.monotonic()
            if delay > 0:
                time.sleep(delay)
        if args.seconds >= ROOM_S+30:
            c.assertTrue(meta["idle_expired"])
        if args.seconds >= ROOM_S+2*SWEEP_S+30:
            c.assertTrue(meta["idle_file_removed"])
        c.assertGreaterEqual(meta["auth_expiries"], required_expiries)
        c.assertEqual(len(meta["auth_events"]), meta["auth_expiries"])
        sample()
        ws.close()
        before = c.api("state", session=sessions[0], seat=host)
        meta["continuous_s"] = round(tick()-start, 3)
        c.stop()
        c.assertEqual(hashlib.sha256(BIN.read_bytes()).hexdigest(), binary_hash)
        c.start()
        c.assertEqual(hashlib.sha256(BIN.read_bytes()).hexdigest(), binary_hash)
        c.api("state", session=sessions[0], seat=host, want=401)
        after = c.api("state", session=c.login(names[0]), seat=host)
        for key in ("players", "seq", "hand", "room", "me"):
            c.assertEqual(before[key], after[key])
        meta["final_restart_verified"] = True
        record(args.path, meta, start, t, "passed")
    except BaseException as exc:
        meta["exception"] = type(exc).__name__
        record(args.path, meta, start, t, "failed")
        raise
    finally:
        if ws:
            ws.close()


if __name__ == "__main__":
    p = argparse.ArgumentParser(__doc__)
    p.add_argument("path", type=Path)
    p.add_argument("--seconds", type=int, default=86460)
    p.add_argument("--interval", type=float, default=5)
    args = p.parse_args()
    if args.path.exists() or not 0.15 <= args.interval <= 10 or args.seconds < 5:
        p.error("Choose a new report path, >= 5 seconds, and a 0.15 to 10 second interval")
    worker = Security()
    try:
        run(worker, args)
    finally:
        worker.doCleanups()
