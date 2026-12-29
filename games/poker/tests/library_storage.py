"""Exercise the real offline library CLI in isolated temporary directories.

    python -B tests/library_storage.py --binary ./pokerlab

POKERLAB_BIN also selects an executable. No server or installed library needed.
"""
import argparse
import contextlib
import copy
import hashlib
import json
import os
from pathlib import Path
import shutil
import stat
import struct
import subprocess
import tempfile
import unittest


def position(label, **changes):
    request = dict(players=2, sb=1, bb=2, buy_in=20, history=[])
    request.update(changes)
    return dict(id=label, name=f"单挑 {label}", request=request)


OPEN = position("open")
CUSTOM = position("custom", include_to=17)
FACING = position("facing", history=[dict(action="all_in")])
ALL = [OPEN, CUSTOM, FACING]
INDEX = "library.json"


def save(path, obj):
    path.write_text(json.dumps(obj, ensure_ascii=False), encoding="utf-8")


def digest(raw):
    return hashlib.sha256(raw).hexdigest()


def contents(directory):
    return {f.name: (f.stat().st_mtime_ns, f.read_bytes())
            for f in directory.iterdir() if f.is_file()}


@contextlib.contextmanager
def writer_lock(directory):
    # Use the native interprocess lock that fs2 uses. A second builder
    # must fail immediately even if there is no training left to do.
    with (directory / ".build.lock").open("a+b") as lock:
        lock.seek(0)
        if os.name == "nt":
            import msvcrt
            msvcrt.locking(lock.fileno(), msvcrt.LK_NBLCK, 1)
        else:
            import fcntl
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        # Closing the descriptor releases the lock even on an exception.
        yield


class LibraryStorage(unittest.TestCase):
    binary = os.getenv("POKERLAB_BIN")

    @classmethod
    def cli(cls, *args, fail=False):
        run = subprocess.run([cls.binary, *args], cwd=cls.base, capture_output=True,
                             timeout=10 if fail else 60)
        message = run.stderr.decode("utf-8", "replace").strip()
        if fail:
            if run.returncode != 1 or not message or b"panicked" in run.stderr or run.stdout:
                raise AssertionError(f"expected clean rejection: {args}, {run.returncode}, {message}")
            return message
        if run.returncode:
            raise AssertionError(f"CLI {args} failed with {run.returncode}: {message}")
        return json.loads(run.stdout)

    @classmethod
    def build(cls, directory, rows, fail=False):
        manifest = cls.base / "public positions.json"
        save(manifest, rows)
        return cls.cli("--build-preflop-library", manifest, "--preflop-library", directory,
                       fail=fail)

    @classmethod
    def verify(cls, directory, fail=False):
        return cls.cli("--verify-preflop-library", directory, fail=fail)

    @classmethod
    def setUpClass(cls):
        if not cls.binary:
            raise RuntimeError("Set POKERLAB_BIN or specify --binary")
        cls.binary = Path(cls.binary).resolve(strict=True)
        temp = tempfile.TemporaryDirectory(prefix="pokerlab-library-")
        cls.addClassCleanup(temp.cleanup)
        cls.base = Path(temp.name)
        cls.source = cls.base / "trained"
        cls.initial = cls.build(cls.source, ALL)
        cls.index = json.loads((cls.source / INDEX).read_bytes())
        cls.entries = cls.index["entries"]
        cls.files = [r["key"] + ".rrpf" for r in cls.entries]

    def setUp(self):
        self.dir = self.base / self._testMethodName
        self.dir.mkdir()
        # Only published files travel with the library, not the writer lock.
        for name in [INDEX, *self.files]:
            shutil.copyfile(self.source / name, self.dir / name)

    def report(self, info, rows, reused):
        self.assertEqual(info["version"], 1)
        self.assertEqual((info["training_seed"], info["train_samples"]), (42, 65536))
        self.assertEqual((info["count"], info["classes"], info["reused"]),
                         (len(rows), 169 * len(rows), reused))
        self.assertEqual(info["by_players_2_to_9"], [len(rows)] + [0] * 7)
        entries = [r for r in self.entries if r["spot"] in rows]
        self.assertEqual(info["response_cells"], sum(r["cells"] for r in entries))
        self.assertEqual(info["bytes"], sum(r["bytes"] for r in entries))

    def test_real_records_and_read_only_verification(self):
        self.report(self.initial, ALL, 0)
        self.assertEqual([r["spot"] for r in self.entries], ALL)
        self.assertEqual(len(set(self.files)), len(ALL))
        for entry, name in zip(self.entries, self.files):
            raw = (self.dir / name).read_bytes()
            self.assertEqual(len(raw), entry["bytes"])
            self.assertEqual(raw[:8], b"RRPF\0\0\0\1")
            self.assertEqual(raw[8:40].hex(), entry["key"])
            self.assertEqual(raw[40:72].hex(), digest(raw[72:]))
            self.assertEqual(digest(raw), entry["sha256"])
        # Stray output from a stopped extension must not enter the catalogue.
        (self.dir / ("0" * 64 + ".rrpf")).write_bytes(b"unpublished")
        (self.dir / "library.incomplete.tmp").write_bytes(b"unfinished index")
        before = contents(self.dir)
        try:
            for name in before:
                (self.dir / name).chmod(stat.S_IREAD)
            self.dir.chmod(stat.S_IREAD | stat.S_IEXEC)
            self.report(self.verify(self.dir), ALL, len(ALL))
            self.assertEqual(contents(self.dir), before)
        finally:
            self.dir.chmod(0o700)
            for name in before:
                (self.dir / name).chmod(0o600)

    def test_truncation_corruption_key_and_swapped_file(self):
        first = self.dir / self.files[0]
        raw = first.read_bytes()
        other = (self.dir / self.files[1]).read_bytes()
        changed = raw[:-1] + bytes([raw[-1] ^ 1])
        wrong_key = raw[:8] + other[8:40] + raw[40:]
        for label, data in [("cut", raw[:-1]), ("checksum", changed),
                            ("foreign key", wrong_key), ("wrong menu file", other),
                            ("extra byte", raw + b"x"), ("wrong magic", b"X" + raw[1:])]:
            with self.subTest(label=label):
                # Align the external metadata so the record's own identity,
                # framing or payload validation must catch the problem.
                bad = copy.deepcopy(self.index)
                bad["entries"][0].update(bytes=len(data), sha256=digest(data))
                save(self.dir / INDEX, bad)
                first.write_bytes(data)
                self.verify(self.dir, fail=True)
                published = (self.dir / INDEX).read_bytes()
                self.build(self.dir, ALL, fail=True)
                self.assertEqual((self.dir / INDEX).read_bytes(), published)
                self.assertEqual(first.read_bytes(), data)

    def test_invalid_index_and_changed_public_inputs(self):
        for field, value in [
            ("version", 99), ("model", "old-model"), ("training_seed", 43),
            ("train_samples", 65535), ("key", "0" * 64), ("sha256", "0" * 64),
            ("cells", self.entries[0]["cells"] + 1), ("bytes", 1),
            ("include_to", 13), ("buy_in", 23), ("hero", "AsKh"),
            ("history", [dict(action="call", cards="AsKh")]),
        ]:
            with self.subTest(field=field):
                bad = copy.deepcopy(self.index)
                e = bad["entries"][0]
                target = bad if field in bad else e if field in e else e["spot"]["request"]
                target[field] = value
                save(self.dir / INDEX, bad)
                self.verify(self.dir, fail=True)

    def test_matching_checksums_do_not_bypass_payload_validation(self):
        member = self.dir / self.files[0]
        original = member.read_bytes()
        # RRPF v1 starts with menu width, adjustment count and cell count.
        # Each root begins with visits, variation, regrets, then frequencies.
        body = original[72:]
        width = body[0]
        for label, offset, data in [
            ("cell count", 3, struct.pack("<I", 0xffffffff)),
            ("wrong training budget", 7, struct.pack("<I", 65537)),
            ("non-finite variation", 11, struct.pack("<d", float("nan"))),
            ("non-finite regret", 19, struct.pack("<d", float("inf"))),
            ("invalid frequency", 19 + 8 * width, struct.pack("<d", -0.25)),
            ("trailing bytes", len(body), b"extra"),
            ("incomplete final response", len(body) - 1, b""),
        ]:
            with self.subTest(label=label):
                payload = body[:offset] + data + body[offset + max(1, len(data)):]
                raw = original[:40] + hashlib.sha256(payload).digest() + payload
                bad = copy.deepcopy(self.index)
                bad["entries"][0].update(bytes=len(raw), sha256=digest(raw))
                save(self.dir / INDEX, bad)
                member.write_bytes(raw)
                self.verify(self.dir, fail=True)

    def test_reject_non_regular_record_paths(self):
        member = self.dir / self.files[0]
        moved = self.base / "other-copy.rrpf"
        member.rename(moved)
        self.verify(self.dir, fail=True)
        member.mkdir()
        self.verify(self.dir, fail=True)

    def test_reject_symlink_even_to_a_valid_record(self):
        member = self.dir / self.files[0]
        real = self.base / "valid-outside.rrpf"
        member.rename(real)
        try:
            member.symlink_to(real)
        except OSError as exc:
            if os.name == "nt" and exc.winerror == 1314:
                self.skipTest("Windows account cannot create symbolic links")
            raise
        self.verify(self.dir, fail=True)

    def test_declined_edits_keep_the_published_index(self):
        published = contents(self.dir)
        for label, rows in [
            ("shrink", ALL[:-1]),
            ("replace", [*ALL[:-1], position("facing", buy_in=27)]),
            ("duplicate key", [*ALL, position("copy")]),
            ("duplicate id", [*ALL, position("open", buy_in=27)]),
            ("private", [*ALL, position("private", hero="AsKh")]),
            ("illegal", [*ALL, position("bad", include_to=3)]),
        ]:
            with self.subTest(label=label):
                self.build(self.dir, rows, fail=True)
                after = contents(self.dir)
                after.pop(".build.lock", None)
                self.assertEqual(after, published)
        self.report(self.verify(self.dir), ALL, len(ALL))

    def test_interrupted_extension_and_resume(self):
        # Start with a single published entry and a previously completed
        # record. The next record is incomplete, so publication must fail.
        dst = self.base / "incremental"
        dst.mkdir()
        a, b, c = self.files
        shutil.copyfile(self.dir / a, dst / a)
        self.report(self.build(dst, [OPEN]), [OPEN], 1)
        original = (dst / INDEX).read_bytes()
        shutil.copyfile(self.dir / b, dst / b)
        (dst / c).write_bytes(b"partial")
        self.build(dst, ALL, fail=True)
        self.assertEqual((dst / INDEX).read_bytes(), original)
        self.report(self.verify(dst), [OPEN], 1)
        (dst / c).unlink()
        reused = contents(dst)
        self.report(self.build(dst, ALL), ALL, 2)
        self.report(self.verify(dst), ALL, 3)
        self.assertEqual((dst / INDEX).read_bytes(), (self.source / INDEX).read_bytes())
        for key in (a, b):
            self.assertEqual(contents(dst)[key], reused[key])
        self.report(self.build(dst, ALL), ALL, 3)

    def test_concurrent_writer_exclusion_and_readers(self):
        before = (self.dir / INDEX).read_bytes()
        with writer_lock(self.dir):
            reason = self.build(self.dir, ALL, fail=True)
            self.assertRegex(reason.lower(), "lock|锁")
            self.assertEqual((self.dir / INDEX).read_bytes(), before)
            self.report(self.verify(self.dir), ALL, 3)
        self.report(self.build(self.dir, ALL), ALL, 3)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--binary", default=LibraryStorage.binary)
    args, rest = parser.parse_known_args()
    if not args.binary:
        parser.error("set POKERLAB_BIN or provide --binary")
    LibraryStorage.binary = args.binary
    unittest.main(argv=[__file__, *rest])
