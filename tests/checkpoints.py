"""Exercise portable checkpoints across fresh local HTTP processes."""
import contextlib
import itertools
import json
import os
from pathlib import Path
import socket
import subprocess
import tempfile
import time
import unittest
import urllib.error
import urllib.parse
import urllib.request
import zlib


class Checkpoints(unittest.TestCase):
    @contextlib.contextmanager
    def server(self, *flags):
        env = os.environ.copy()
        for key in ("POKERLAB_CACHE", "POKERLAB_ACCOUNTS", "POKERLAB_STATE",
                    "POKERLAB_STATE_KEY_FILE"):
            env.pop(key, None)
        binary = env.get("POKERLAB_BIN", "target/release/pokerlab" +
                         (".exe" if os.name == "nt" else ""))
        self.transport = urllib.request.build_opener(urllib.request.ProxyHandler({}))
        with tempfile.TemporaryDirectory() as cwd:
            proc = subprocess.Popen(
                [str(Path(binary).resolve()), "--bind", "127.0.0.1:0", *flags],
                cwd=cwd, env=env, stdout=subprocess.PIPE, text=True,
            )
            try:
                address = proc.stdout.readline().split()[1]
                self.assertTrue(address.startswith("http://127.0.0.1:"))
                self.url = address + "/api/jobs"
                yield
            finally:
                proc.terminate()
                proc.wait(timeout=10)
                proc.stdout.close()

    def api(self, path="", body=None, status=200, method=None):
        raw = isinstance(body, bytes)
        mime = "application/octet-stream" if raw else "application/json"
        if not raw and body is not None:
            body = json.dumps(body).encode()
        base = self.url.removesuffix("/api/jobs") if path.startswith("/api/") else self.url
        message = urllib.request.Request(
            base + path, data=body,
            headers={"Content-Type": mime}, method=method,
        )
        try:
            response = self.transport.open(message, timeout=10)
        except urllib.error.HTTPError as error:
            response = error
        with response:
            data = response.read()
            self.assertIn(response.status, status if isinstance(status, tuple) else (status,), data[:250])
            if response.headers.get_content_type() == "application/octet-stream":
                self.assertIn(".rrcp", response.headers["Content-Disposition"])
                return data
            if response.status == 422 and response.headers.get_content_type() == "text/plain":
                return data.decode()
            return json.loads(data)

    def wait(self, job, paused=False):
        until = time.monotonic() + 30
        while time.monotonic() < until:
            state = self.api("/" + job)
            self.assertNotIn(state["status"], ("cancelled", "error"), state.get("error"))
            if paused:
                if (state["status"] == "paused" and state["checkpoint_ready"]
                        and state["current"] == state["checkpoint_iteration"]):
                    return state
            elif state["status"] == "done":
                return state
            time.sleep(0.015)
        self.fail("Timed out waiting for checkpoint or result")

    def submit(self, cfg):
        return self.api("", cfg, 202)["id"]

    def work_error(self, job):
        deadline = time.monotonic() + 15
        while True:
            state = self.api(f"/{job}?summary=true")
            if state["status"] == "error":
                self.assertIn("Work limit", state["error"])
                self.assertNotIn("result", state)
                self.assertEqual(state["current"], state["resumed_from"])
                return
            self.assertIn(state["status"], ("queued", "running"))
            self.assertLess(time.monotonic(), deadline)
            time.sleep(.015)

    @staticmethod
    def wide_turn():
        board = ["As", "Kd", "2h", "7s"]
        deck = [r+s for r in "23456789TJQKA" for s in "cdhs" if r+s not in board]
        hands = ["".join(c) for c in itertools.combinations(deck, 2)]
        return dict(board=board, oop=hands[:512], ip=hands[-512:], pot=100, stack=200,
                    bets=[50], raises=[], iterations=1, save_checkpoint=True, threads=8,
                    export_runout=[], collect_curve=True, algorithm="dcfr", backend="cpu")

    def test_increment_budget_and_read_only_views(self):
        cfg = self.wide_turn()
        with self.server():
            plan = self.api("/estimate", cfg)
            self.assertTrue(plan["complete"] and plan["fits"])
            cap = plan["max_iterations"]
            self.assertEqual(cap, 500_000_000 // plan["work_per_pass"] - 2)
            self.assertTrue(1 < cap < 9900)
            beyond = dict(cfg, iterations=cap+1)
            self.assertEqual(self.api("/estimate", beyond)["reasons"], ["work"])
            self.work_error(self.submit(beyond))
            self.api("/estimate", dict(beyond, completed=cap), 422)
            job = self.submit(dict(cfg, iterations=cap))
            self.assertEqual(self.wait(job)["current"], cap)
            path = f"/{job}/resume"
            self.api(path, dict(iterations=cap+1, completed=cap), 422)
            self.api(path, dict(iterations=20001), 409)
            self.work_error(self.api(path, dict(iterations=2*cap+1), 202)["id"])
            resumed = self.api(path, dict(iterations=cap+1), 202)
            self.assertEqual(resumed["resumed_from"], cap)
            second = resumed["id"]
            state = self.wait(second)
            self.assertEqual(state["checkpoint_iteration"], cap+1)
            self.api(path, dict(iterations=cap+1, target_gap=0), 409)
            self.assertTrue(state["indexed_view"])
            data = self.api(f"/{second}/checkpoint")
            line = self.api(f"/{second}/view", dict(runout=["Ts"]))
            self.assertEqual(line["result"]["iterations"], cap+1)
        with self.server():
            self.assertEqual(self.api("/checkpoint-info", data)["iterations"], cap+1)
            self.assertEqual(self.api("/checkpoint-view?runout=Ts", data), line)
            opened = self.api("/checkpoint-open?runout=Ts", data, 202)
            self.assertEqual(opened["opened_at"], cap+1)
            self.assertEqual(self.wait(opened["id"])["result"], line["result"])
            self.work_error(self.api(f"/resume?iterations={2*cap+2}", data, 202)["id"])
            third = self.api(f"/resume?iterations={cap+2}", data, 202)
            self.assertEqual(third["resumed_from"], cap+1)
            extended = self.wait(third["id"])["result"]
        # The workstation allowance permits an independent continuous reference.
        with self.server("--workstation"):
            self.work_error(self.submit(beyond))
            direct = self.wait(self.submit(dict(cfg, large_tree=True, iterations=cap+2)))
            self.assertEqual(extended, direct["result"])
        print("CPU turn 512x512,", plan["work_per_pass"], "work/pass, fresh cap", cap,
              "->", cap+1, "->", cap+2, "matches continuous workstation solve")

    def test_large_tree_increment_and_paused_checkpoint(self):
        cfg = dict(self.wide_turn(), bets=[25, 50], large_tree=True, iterations=2)
        with self.server("--workstation"):
            plan = self.api("/estimate", cfg)
            cap = plan["max_iterations"]
            self.assertEqual(cap, 64_000_000_000 // plan["work_per_pass"] - 2)
            self.assertTrue(10 < cap < 19990)
            job = self.submit(cfg)
            self.assertEqual(self.wait(job)["current"], 2)
            path = f"/{job}/resume"
            self.work_error(self.api(path, dict(iterations=cap+3), 202)["id"])
            # Admit exactly the additional work cap. Stop after the first
            # few real updates rather than running a long benchmark.
            extended = self.api(path, dict(iterations=cap+2), 202)["id"]
            deadline = time.monotonic() + 15
            while True:
                state = self.api(f"/{extended}?summary=true")
                self.assertIn(state["status"], ("running", "queued"), state.get("error"))
                if state["current"] > 2:
                    break
                self.assertLess(time.monotonic(), deadline)
                time.sleep(.01)
            self.api("/"+extended, dict(pause=True), method="PATCH")
            paused = self.wait(extended, paused=True)
            n = paused["checkpoint_iteration"]
            self.assertTrue(2 < n < cap)
            data = self.api(f"/{extended}/checkpoint")
            self.api("/"+extended, method="DELETE")
        with self.server("--workstation"):
            info = self.api("/checkpoint-info", data)
            self.assertEqual((info["iterations"], info["request"]["iterations"]), (n, cap+2))
            self.assertEqual(self.api("/estimate", info["request"])["reasons"], ["work"])
            opened = self.api("/checkpoint-open", data, 202)
            self.assertEqual(self.wait(opened["id"])["current"], n)
            # The original target was never completed and confers no credit.
            path = "/" + opened["id"] + "/resume"
            self.work_error(self.api(path, dict(iterations=n+cap+1), 202)["id"])
            job = self.api(path, dict(iterations=n+1), 202)["id"]
            self.assertEqual(self.wait(job)["result"]["iterations"], n+1)
        with self.server():
            self.api("/checkpoint-info", data, 422)
            self.api("/checkpoint-open", data, 422)
            self.api(f"/resume?iterations={n+1}", data, 422)
        print("Workstation cap", cap, "accepted 2 ->", cap+2, "paused at", n,
              "and reused only completed iterations")

    def test_tighten_target_after_convergence(self):
        turn = dict(board=["As", "Kd", "2h", "7s"], oop=["AhAc", "3c4c"],
                    ip=["KsKh", "QdQh"], pot=100, stack=100, bets=[50], raises=[100],
                    max_raises=1, threads=2, iterations=82, target_gap=1000,
                    save_checkpoint=True, export_runout=[])
        for curve in (True, False):
            cfg = dict(turn, collect_curve=curve)
            with self.subTest(collect_curve=curve), self.server():
                job = self.submit(cfg)
                original = self.wait(job)["result"]
                gap = original["gap"]
                self.assertEqual((original["iterations"], original["stop_reason"]), (25, "target"))
                self.assertGreater(gap, 0)
                data = self.api(f"/{job}/checkpoint")
                self.api("/resume?iterations=52&target_gap=0", data, 409)
                self.api("/resume?iterations=52", data, 409)
                opened = self.api("/checkpoint-open", data, 202)
                self.assertEqual(self.wait(opened["id"])["result"]["gap"], gap)
                path = "/" + opened["id"] + "/resume"
                self.api(path, dict(iterations=52), 409)
                self.api(path, dict(iterations=25, target_gap=0), 409)
                for value in (gap, gap+1, 1000, 1001):
                    self.api(path, dict(iterations=52, target_gap=value), 409)
                for value in (None, -1, "0", False, {}, []):
                    self.api(path, dict(iterations=52, target_gap=value), 422)
                duplicate = urllib.request.Request(self.url+path,
                    data=b'{"iterations":52,"target_gap":1,"target_gap":0}',
                    headers={"Content-Type": "application/json"})
                with self.assertRaises(urllib.error.HTTPError) as caught:
                    self.transport.open(duplicate, timeout=5)
                with caught.exception as error:
                    self.assertEqual(error.status, 422)
                args = dict(iterations=52, target_gap=0, backend="cpu")
                request = dict(cfg, **args)
                changed = self.api(path, args, 202)
                self.assertEqual(changed["resumed_from"], 25)
                self.assertEqual(changed["request"], {k: v for k, v in request.items()
                                                      if k != "save_checkpoint"})
                solved = self.wait(changed["id"])["result"]
                self.assertEqual(solved["iterations"], 52)
                self.assertEqual(solved, self.wait(self.submit(request))["result"])
                if curve:
                    self.assertEqual(solved["curve"][0], original["curve"][0])
                saved = self.api("/"+changed["id"]+"/checkpoint")
                info = self.api("/checkpoint-info", saved)
                self.assertEqual(info["request"], changed["request"])
                self.assertFalse(info["goal_met"])
                self.assertEqual(self.api(f"/{job}/checkpoint"), data)
                self.api("/"+changed["id"]+"/resume", dict(iterations=53, target_gap=0), 409)
                later = self.api("/resume?iterations=53", saved, 202)
                self.assertEqual(later["request"]["target_gap"], 0)
                self.assertEqual(self.wait(later["id"])["current"], 53)
                print("Tightened target, curve", curve, "25 -> 52, gap", gap,
                      "->", solved["gap"], "matches continuous solve")

    def test_tightening_without_curve_reserves_one_extra_pass(self):
        cfg = dict(self.wide_turn(), iterations=50, target_gap=1000, collect_curve=False)
        with self.server():
            cap = self.api("/estimate", cfg)["max_iterations"]
            job = self.submit(cfg)
            first = self.wait(job)["result"]
            self.assertEqual((first["stop_reason"], first["iterations"]), ("target", 25))
            self.assertGreater(first["gap"], 0)
            total = first["iterations"] + cap
            path = f"/{job}/resume"
            self.work_error(self.api(path, dict(iterations=total, target_gap=0), 202)["id"])
            resumed = self.api(path, dict(iterations=total-1, target_gap=0), 202)
            self.assertEqual(self.wait(resumed["id"])["current"], total-1)
            print("Reached goal, no curve: allowed", total-1, "and rejected", total)

    def practice_case(self):
        moves = [dict(action="fold") for _ in range(9)]
        moves[4] = dict(action="raise_to", to=5)
        moves[6] = dict(action="raise_to", to=13)
        ranges = self.api("/api/study/book_ranges", dict(players=9, sb=1, bb=2, buy_in=200,
                          ante=0, history=moves + [dict(action="call")], board=["Js", "8h", "4c"]))
        line = "b2-9-4-6-1-2-200-0-5-13-Js8h4c-" + ranges["version"] + "~m13...0.1!4...0.1!5...0.1"
        menus = [dict(street=s, bets=[], raises=[], max_raises=0, allow_all_in=True)
                 for s in ("flop", "turn", "river")]
        config = {k: ranges[k] for k in ("board", "oop", "ip", "stack", "pot", "min_bet")}
        config.update(large_tree=True, save_checkpoint=True, export_runout=[], algorithm="dcfr",
                      iterations=1, backend="cpu", threads=4, collect_curve=True,
                      bets=[50], raises=[], max_raises=0, allow_all_in=False, street_menus=menus)
        return line, config

    def test_practice_resume_provenance_and_stale_updates(self):
        library = "/api/study/practice-library"

        def extend(job, n):
            child = self.api(f"/{job}/resume", dict(iterations=n), 202)
            state = self.wait(child["id"])
            self.assertEqual(state["current"], n)
            return child["id"], state["result"]

        with tempfile.TemporaryDirectory() as directory:
            flags = ("--workstation", "--practice-library", directory)
            with self.server(*flags):
                line, cfg = self.practice_case()
                root = self.submit(cfg)
                self.wait(root)
                first, _ = extend(root, 2)
                second, solved = extend(first, 3)
                body = dict(line=line)
                row = self.api(f"/{second}/practice", body)
                self.assertEqual(row["iterations"], 3)
                entry = row["entry"]
                choice = dict(entry=entry, line=line, runout=[])
                self.assertEqual(self.api(library+"/flop", choice)["result"], solved)
                archive = self.api(f"/{second}/checkpoint")

            with self.server(*flags):
                # Even uploads byte-for-byte identical to the current library
                # file cannot become trusted after opening or local resumes.
                upload = self.api("/resume?iterations=4", archive, 202)["id"]
                self.wait(upload)
                self.api(f"/{upload}/practice", body, 422)
                via_file, _ = extend(upload, 5)
                self.api(f"/{via_file}/practice", body, 422)
                external = self.api("/checkpoint-open", archive, 202)["id"]
                self.wait(external)
                via_file, _ = extend(external, 4)
                self.api(f"/{via_file}/practice", body, 422)
                self.assertEqual(self.api(library)["entries"], [row])

            with self.server(*flags):
                opened = self.api(library+"/open", dict(choice, runout=["2s"]), 202)["id"]
                self.wait(opened)
                self.api(f"/{opened}/practice", body, 422)
                updated, _ = extend(opened, 4)
                sibling, _ = extend(opened, 5)
                updated, solved = extend(updated, 6)
                save = f"/{updated}/practice"
                self.api(save, dict(line=line.split("~")[0]), 409)
                # Same-size edits after open must not be overwritten.
                for suffix in (".rrcp", ".flop", ".seek"):
                    path = Path(directory, entry + suffix)
                    with path.open("r+b") as f:
                        byte = f.read(1)
                        f.seek(0)
                        f.write(bytes([byte[0] ^ 1]))
                    self.api(save, body, 422)
                    self.assertEqual(self.api(library)["entries"], [row])
                    with path.open("r+b") as f:
                        f.write(byte)
                newer = self.api(save, body)
                self.assertNotEqual(newer["entry"], entry)
                self.assertEqual(newer["iterations"], 6)
                self.api(f"/{sibling}/practice", body, 409)
                self.assertEqual(self.api(library)["entries"], [newer])
                self.api(library+"/open", choice, 404)
                choice["entry"] = newer["entry"]
                self.assertEqual(self.api(library+"/flop", choice)["result"], solved)
                cards = ["2s", "3s"]
                indexed = self.api(library+"/view", dict(choice, runout=cards))
                direct = self.api(f"/{updated}/view", dict(runout=cards))
                self.assertEqual(indexed["result"], direct["result"])
                self.assertLess(indexed["io"]["read_bytes"], newer["bytes"])
                # A successful write binds future resumes to the new entry.
                latest, _ = extend(updated, 7)
                current = self.api(f"/{latest}/practice", body)
                self.assertEqual(current["iterations"], 7)
                last, _ = extend(latest, 8)
                self.api(library+"/"+current["entry"], method="DELETE")
                self.api(f"/{last}/practice", body, 409)
                self.assertEqual(self.api(library)["entries"], [])
                print("Practice", row["oop"], "x", row["ip"],
                      "1 -> 2 -> 3, restart -> 4 -> 6 -> 7, indexed view exact;",
                      "rejected uploads, three edited files, stale and deleted entries")

    def test_view_matches_full_policy_and_survives_restart(self):
        # Noncanonical suits, asymmetric weighted range and multiple bet branches.
        cfg = dict(board=["As", "Kh", "3s", "7c"], pot=100, stack=135, bets=[50, 75],
                   oop=["QcQh", {"combo": "5d4d", "weight": 0.5}, "JcTc"], ip=["8d8c", "AhAc"],
                   raises=[], max_raises=0, iterations=45, collect_curve=True, save_checkpoint=True)
        with self.server():
            job = self.submit(cfg)
            full = self.wait(job)["result"]
            data = self.api("/" + job + "/checkpoint")
            view = self.api("/" + job + "/view", {"runout": ["Ts"]})
            line = view["result"]
            for k in ("gap", "oop_ev", "ip_ev", "curve", "node_count", "iterations"):
                self.assertEqual(line[k], full[k])
            self.assertEqual(line["exported_nodes"], len(line["nodes"]))
            self.assertLess(line["exported_nodes"], len(full["nodes"]))
            self.assertEqual([n["source_id"] for n in line["nodes"]],
                             [n["id"] for n in full["nodes"] if n["board"][:4] == cfg["board"]
                              and n["board"][4:] in ([], ["Ts"])])
            for n in line["nodes"]:
                ref = full["nodes"][n["source_id"]]
                for k in ("combos", "board", "actor", "pot"):
                    self.assertEqual(n[k], ref[k])
                for a, b in zip(n["actions"], ref["actions"], strict=True):
                    self.assertEqual((a["label"], a["to"]), (b["label"], b["to"]))
                    if a["child"] is not None:
                        self.assertEqual(line["nodes"][a["child"]]["source_id"], b["child"])
                    for edge in a["runouts"]:
                        self.assertEqual(edge["card"], "Ts")
                        self.assertIn(dict(card="Ts", child=line["nodes"][edge["child"]]["source_id"]),
                                      b["runouts"])
            self.assertEqual(full, self.api("/" + job)["result"])
            self.assertEqual(self.api("/" + job + "/checkpoint"), data)
            for bad in (["As"], ["Ts", "Tc"], ["xx"], ["9♡"], ["2s", "2d", "2h"]):
                self.api("/" + job + "/view", {"runout": bad}, 422)
            other = self.submit(dict(cfg, root_only=True, target_gap=1000))
            self.wait(other)
            early = self.api("/" + other + "/checkpoint")
            self.assertTrue(self.api("/checkpoint-info", early)["goal_met"])
            self.api("/" + other + "/resume", {"iterations": 20000}, 409)
            no_save = self.submit(dict(cfg, save_checkpoint=False, export_runout=[]))
            self.wait(no_save)
            self.api("/" + no_save + "/view", {"runout": []}, 409)
            self.api("/" + no_save + "/resume", {"iterations": 20000}, 409)
        with self.server():
            self.assertEqual(self.api("/checkpoint-view?runout=Ts", data), view)
            another = self.api("/checkpoint-view?runout=9h", data)
            self.assertEqual(another["result"]["nodes"][0]["combos"], line["nodes"][0]["combos"])
            self.assertEqual(another["result"]["export_runout"], ["9h"])
            preview = self.api("/checkpoint-view", early)
            self.assertTrue(all(n["board"] == cfg["board"] for n in preview["result"]["nodes"]))
            self.assertEqual(preview["result"]["stop_reason"], "target")
            self.assertEqual(preview["request"]["iterations"], preview["result"]["iterations"])
            self.api("/checkpoint-view?runout=Kh", data, 422)
            self.api("/checkpoint-view?runout=Ts", data[:-16], 422)
            self.api("/checkpoint-view?iterations=99", data, 409)
            opened = self.api("/checkpoint-open", early, 202)
            self.assertTrue(opened["goal_met"])
            self.assertEqual(self.wait(opened["id"])["result"], preview["result"])
            self.api("/" + opened["id"] + "/resume", {"iterations": 20000}, 409)
            self.api("/checkpoint-open?runout=Ts", data[:-16], 422)
            self.api("/checkpoint-open?iterations=99", data, 409)

    def test_open_once_and_reuse_saved_or_custom_line(self):
        cfg = dict(board=["As", "Kh", "3s", "7c"], pot=100, stack=135, bets=[50, 75],
                   oop=["QcQh", {"combo": "5d4d", "weight": 0.5}, "JcTc"], ip=["8d8c", "AhAc"],
                   raises=[], max_raises=0, iterations=15, collect_curve=True,
                   save_checkpoint=True, export_runout=["Ts"])
        with self.server():
            job = self.submit(cfg)
            initial = self.wait(job)
            data = self.api("/" + job + "/checkpoint")
            views = {card: self.api("/" + job + "/view", {"runout": [card] if card else []})
                     for card in ("Ts", "", "9h")}
        with self.server():
            self.api("/" + job, status=404)
            for suffix, card in (("", "Ts"), ("?runout=", ""), ("?runout=9h", "9h")):
                opened = self.api("/checkpoint-open" + suffix, data, 202)
                self.assertEqual(opened["request"], views[card]["request"])
                self.assertEqual(opened["opened_at"], initial["current"])
                self.assertFalse(opened["goal_met"])
                path = "/" + opened["id"]
                state = self.wait(opened["id"])
                self.assertEqual(state["result"], views[card]["result"])
                self.assertEqual(state["result"]["backend"], "cpu")
                self.assertEqual(state["resumed_from"], 0)
                self.assertTrue(state["indexed_view"] and state["checkpoint_ready"])
                self.assertGreater(state["view_index_bytes"], 0)
                self.assertEqual(state["checkpoint_bytes"], len(data))
                for key in ("opened_at", "current", "total", "checkpoint_iteration"):
                    self.assertEqual(state[key], opened["opened_at"])
                self.assertEqual(self.api(path + "/checkpoint"), data)
                for other, view in views.items():
                    self.assertEqual(self.api(path + "/view", {"runout": [other] if other else []}), view)
                self.assertEqual(self.api(path), state)
            resumed = self.api(path + "/resume", {"iterations": 24}, 202)
            self.assertEqual(resumed["request"]["export_runout"], ["Ts"])
            self.assertEqual(resumed["resumed_from"], initial["current"])
            after = self.wait(resumed["id"])
            self.assertIsNone(after["opened_at"])
            fresh = self.wait(self.submit(dict(cfg, iterations=24)))
            self.assertEqual(after["result"], fresh["result"])
            self.assertEqual(self.api(path + "/checkpoint"), data)

    def test_import_slots_before_body_and_release(self):
        with self.server(), contextlib.ExitStack() as stack:
            origin = urllib.parse.urlsplit(self.url)

            def begin(path, expected, framing="Content-Length: 1"):
                sock = stack.enter_context(socket.create_connection((origin.hostname, origin.port), 4))
                reader = stack.enter_context(sock.makefile("rb"))
                request = (f"POST /api/jobs/{path} HTTP/1.1\r\nHost: {origin.netloc}\r\n"
                           f"Content-Type: application/octet-stream\r\n{framing}\r\n"
                           "Expect: 100-continue\r\nConnection: close\r\n\r\n")
                sock.sendall(request.encode())
                self.assertEqual(int(reader.readline().split()[1]), expected)
                if expected == 100:
                    self.assertEqual(reader.readline(), b"\r\n")
                return sock, reader

            # No body has been sent. Two accepted uploads already hold both
            # slots, including one with no predeclared length.
            a, ar = begin("checkpoint-info", 100)
            b, br = begin("resume?iterations=30", 100, "Transfer-Encoding: chunked")
            begin("checkpoint-info", 429)
            begin("resume?iterations=30", 429)
            begin("checkpoint-info", 413, "Content-Length: 104857601")
            a.sendall(b"x")
            b.sendall(b"1\r\nx\r\n0\r\n\r\n")
            for reader in (ar, br):
                self.assertEqual(int(reader.readline().split()[1]), 422)
            self.api("/checkpoint-info", b"x", 422)

    def test_paused_jobs_bound_residency_without_blocking_resume(self):
        cfg = dict(board=["As", "Kd", "2h"], oop=["AhAc", "3c4c"],
                   ip=["KsKh"], pot=100, stack=50, bets=[50], iterations=600,
                   root_only=True, save_checkpoint=True)
        with self.server():
            jobs = []
            for _ in range(4):
                job = self.submit(cfg)
                jobs.append(job)
                self.api("/" + job, {"pause": True}, method="PATCH")
                self.wait(job, paused=True)
            data = self.api("/" + jobs[0] + "/checkpoint")
            n = self.api("/checkpoint-info", data)["iterations"]
            self.assertIn("4", self.api("", cfg, 429)["error"])
            self.api(f"/resume?iterations={n+2}", data, 429)
            self.api("/" + jobs[0], {"pause": False}, method="PATCH")
            until = time.monotonic() + 5
            while self.api("/" + jobs[0])["current"] <= n:
                self.assertLess(time.monotonic(), until)
                time.sleep(.02)
            self.api("/" + jobs[0], method="DELETE")
            # DELETE acknowledges cancellation before the worker has stopped.
            # The slot must become reusable when that worker releases its tree.
            until = time.monotonic() + 5
            while "id" not in (new := self.api("", dict(cfg, iterations=2), (202, 429))):
                self.assertLess(time.monotonic(), until)
                time.sleep(.025)
            self.assertEqual(self.wait(new["id"])["current"], 2)
            for job in jobs[1:]:
                self.api("/" + job, method="DELETE")

    def test_locked_restart_matches_continuous_training(self):
        turn = dict(board=["As", "Kd", "2h", "7s"], oop=["AhAc", "3c4c"],
                    ip=["KsKh", "QdQh"], pot=100, stack=100, bets=[50],
                    raises=[100], max_raises=1, threads=2, collect_curve=True)
        files = {}
        with self.server():
            initial = self.submit(dict(turn, iterations=1))
            seed = self.wait(initial)
            self.assertFalse(seed["checkpoint_ready"])
            self.api(f"/{initial}/checkpoint", status=409)
            draws = seed["result"]["nodes"][1]["actions"][0]["runouts"]
            child = next(r["child"] for r in draws if r["card"] == "Ah")
            turn["locks"] = [
                dict(node=0, combo="AhAc", strategy=[0.25, 0.75]),
                dict(node=child, combo="3c4c", strategy=[0.6, 0.4]),
            ]
            for alg in ("cfr_plus", "dcfr"):
                cfg = dict(turn, algorithm=alg, iterations=37)
                job = self.submit(dict(cfg, save_checkpoint=True))
                state = self.wait(job)
                self.assertTrue(state["checkpoint_ready"])
                self.assertEqual(state["checkpoint_iteration"], 37)
                data = self.api(f"/{job}/checkpoint")
                self.assertEqual(len(data), state["checkpoint_bytes"])
                self.assertEqual(data[:4], b"RRCP")
                files[alg] = (cfg, data, job)

        with self.server():
            for alg, (cfg, data, previous) in files.items():
                with self.subTest(algorithm=alg):
                    self.api("/" + previous, status=404)
                    info = self.api("/checkpoint-info", data)
                    self.assertEqual(info["iterations"], 37)
                    self.assertEqual(info["request"], cfg)
                    self.api("/resume?iterations=37", data, 409)
                    self.api("/resume?iterations=82&pot=200", data, 409)
                    self.api("/resume?iterations=82", data[:-1], 422)
                    corrupt = bytearray(data)
                    corrupt[len(data)//2] ^= 1
                    self.api("/checkpoint-info", bytes(corrupt), 422)
                    # A mismatched display request must be rejected even if
                    # its file checksum and the original tree are intact.
                    size = int.from_bytes(data[8:12], "little")
                    meta = json.loads(data[12:12+size])
                    meta["request"]["pot"] += 1
                    changed = json.dumps(meta).encode()
                    body = data[:8] + len(changed).to_bytes(4, "little") + changed + data[12+size:-4]
                    self.api("/resume?iterations=82", body + zlib.crc32(body).to_bytes(4, "little"), 422)
                    resumed = self.api("/resume?iterations=82", data, 202)
                    self.assertEqual(resumed["resumed_from"], 37)
                    expected = dict(cfg, iterations=82)
                    self.assertEqual(resumed["request"], expected)
                    state = self.wait(resumed["id"])
                    self.assertEqual(state["resumed_from"], 37)
                    self.assertEqual(state["checkpoint_iteration"], 82)
                    regular = self.wait(self.submit(expected))
                    self.assertEqual(state["result"], regular["result"])
                    self.assertEqual([p["iterations"] for p in state["result"]["curve"]],
                                     [25, 50, 82])
                    again = self.api("/" + resumed["id"] + "/checkpoint")
                    self.assertEqual(self.api("/checkpoint-info", again)["iterations"], 82)
                    print(alg, len(data), "bytes, 37 -> 82, exact match")

    def test_pause_download_cancel_and_restart(self):
        cfg = dict(board=["As", "Kd", "2h"], oop=["AhAc", "3c4c"],
                   ip=["KsKh"], pot=100, stack=50, bets=[50], iterations=600,
                   root_only=True, collect_curve=True)
        with self.server():
            job = self.submit(dict(cfg, save_checkpoint=True))
            self.api("/" + job, {"pause": True}, method="PATCH")
            state = self.wait(job, paused=True)
            n = state["current"]
            self.assertGreater(n, 0)
            self.assertLess(n, cfg["iterations"])
            data = self.api(f"/{job}/checkpoint")
            self.assertEqual(self.api("/" + job, method="DELETE")["status"], "cancelled")
        with self.server():
            next_job = self.api(f"/resume?iterations={n+5}", data, 202)
            state = self.wait(next_job["id"])
            ordinary = self.wait(self.submit(dict(cfg, iterations=n+5)))
            self.assertEqual(state["result"], ordinary["result"])
            print("paused flop", len(data), "bytes, resumed from iteration", n)


if __name__ == "__main__":
    unittest.main()
