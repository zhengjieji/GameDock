"""Small opt-in, resource isolation, checkpoint and SDK tests for all platforms."""
import io
import os
import socket
import subprocess
import time
import unittest
from workstation import BINARY, Client, config, run_server, wait
from pokerlab import ApiError


class Workstation(unittest.TestCase):
    def rejected(self, code, fn, *args):
        with self.assertRaises(ApiError) as error:
            fn(*args)
        self.assertEqual(error.exception.status, code)

    def test_loopback_only(self):
        # CLI validation precedes bind. An unroutable documentation address
        # prevents creating an external server even on a regressed build.
        for flags in (["--workstation"], ["--high-memory"], ["--high-memory", "--workstation"]):
            stopped = subprocess.run([str(BINARY), *flags, "--bind", "192.0.2.17:0"],
                                     capture_output=True, timeout=5, check=False)
            self.assertNotEqual(stopped.returncode, 0)
            self.assertIn(b"loopback", stopped.stderr)

    def test_large_length_gate_without_allocating_large_archives(self):
        # A positive 100 Continue confirms that a >4 GiB header is accepted.
        # We disconnect before sending any body so it cannot allocate the file.
        for high, size, expected in ((False, 5 << 30, 413), (True, (10 << 30) + 1, 413),
                                     (True, 10 << 30, 100)):
            c = run_server(self, high=high)
            host = c._origin
            with socket.create_connection((host.hostname, host.port), 5) as s:
                s.sendall((f"POST /api/jobs/checkpoint-info HTTP/1.1\r\nHost: {host.netloc}\r\n"
                           f"Content-Length: {size}\r\nExpect: 100-continue\r\nConnection: close\r\n\r\n").encode())
                with s.makefile("rb") as reply:
                    self.assertEqual(int(reply.readline().split()[1]), expected)
                if expected == 100:
                    # An in-progress big upload owns the same slot as a solve.
                    self.rejected(429, c.submit, config(c, 9, "cpu", 1))

    def test_high_memory_streaming_and_retained_job(self):
        c = run_server(self, high=True)
        self.assertEqual(c.checkpoint_limit, 10 << 30)
        q = config(c, 9, "cpu", 3)
        q.update(oop=q["oop"][:7], ip=q["ip"][-8:], save_checkpoint=True)
        # An uploaded JSON configuration cannot change the resource profile.
        self.rejected(422, c.estimate, dict(q, high_memory=True))
        first = c.submit(q)
        report = wait(self, c, first)
        n = report["checkpoint_bytes"]
        self.assertGreater(n, 1 << 20)
        data = io.BytesIO()
        self.assertEqual(c.checkpoint_to(first, data), n)
        self.assertEqual(data.getvalue(), c.checkpoint(first))
        data.seek(0)
        self.assertEqual(c.checkpoint_info(data)["iterations"], 3)
        self.rejected(409, c.resume_job, first, 3)
        self.rejected(422, c._request, "POST", f"jobs/{first}/resume", dict(iterations=4, bets=[]))
        new = c.resume_job(first, 5)
        self.assertEqual(new["resumed_from"], 3)
        self.assertNotEqual(new["id"], first)
        extended = wait(self, c, new["id"])["result"]
        direct = wait(self, c, c.submit(dict(q, iterations=5, save_checkpoint=False)))["result"]
        self.assertEqual(extended, direct)
        data.seek(0)
        imported = c.resume_checkpoint(data, 5)
        self.assertEqual(wait(self, c, imported["id"])["result"], direct)

    def test_requires_host_opt_in_even_when_file_is_small(self):
        plain = run_server(self, False)
        local = run_server(self)
        small = config(local, 9, "cpu", 3)
        small.update(oop=small["oop"][:4], ip=small["ip"][-5:], save_checkpoint=True)
        self.rejected(409, plain.submit, small)
        self.assertEqual(plain.checkpoint_limit, 100 << 20)
        self.assertEqual(local.checkpoint_limit, 3456 << 20)
        job = local.submit(small)
        actual = wait(self, local, job)["result"]
        data = local.checkpoint(job)
        self.assertLess(len(data), 100 << 20)
        self.assertEqual(local.checkpoint_info(data)["request"]["large_tree"], True)
        self.rejected(422, plain.checkpoint_info, data)
        self.rejected(422, plain.view_checkpoint, data)
        self.rejected(422, plain.resume_checkpoint, data, 5)
        regular = plain.submit(dict(small, large_tree=False))
        expected = wait(self, plain, regular)["result"]
        self.assertEqual(actual, expected)
        self.assertEqual(local.checkpoint_info(plain.checkpoint(regular))["iterations"], 3)
        with self.assertRaises(ValueError):
            Client(workstation="true")

    def test_exclusive_large_slot_and_normal_capacity(self):
        c = run_server(self)
        q = config(c, 9, "cpu", 1500)
        q.update(oop=q["oop"][:15], ip=q["ip"][-15:])
        first = c.submit(q)
        c.pause(first)
        self.rejected(429, c.submit, q)
        small = dict(q, large_tree=False, iterations=1, bets=[])
        self.assertEqual(wait(self, c, c.submit(small))["status"], "done")
        c.cancel(first)
        until = time.monotonic()+5
        while True:
            try:
                replacement = c.submit(dict(small, large_tree=True))
                break
            except ApiError as exc:
                if exc.status != 429 or time.monotonic() > until:
                    raise
                time.sleep(.05)
        self.assertEqual(wait(self, c, replacement)["status"], "done")

    @unittest.skipUnless(os.environ.get("RR_LARGE_CHECKPOINT"), "several hundred MiB, opt in")
    def test_cross_process_archive(self):
        c = run_server(self)
        backend = os.environ["RR_LARGE_CHECKPOINT"]
        q = config(c, 9, backend, 4)
        job = c.submit(dict(q, save_checkpoint=True))
        result = wait(self, c, job)
        data = c.checkpoint(job)
        self.assertEqual(len(data), result["checkpoint_bytes"])
        self.assertGreater(len(data), 100 << 20)
        print("Saved", len(data), "bytes", flush=True)
        other = run_server(self)
        self.assertEqual(other.checkpoint_info(data)["iterations"], 4)
        view = other.view_checkpoint(data, ["5c", "Jd"])["result"]
        self.assertEqual(view["oop_ev"], result["result"]["oop_ev"])
        self.assertEqual(len(view["nodes"]), 52)
        resumed = other.resume_checkpoint(data, 6)
        self.assertEqual(resumed["resumed_from"], 4)
        actual = wait(self, other, resumed["id"])["result"]
        expected = wait(self, c, c.submit(dict(q, iterations=6)))["result"]
        for r in (actual, expected):
            r.pop("gpu", None)
        self.assertEqual(actual, expected)


if __name__ == "__main__":
    unittest.main(verbosity=2)
