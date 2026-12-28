"""Local, short deployment rehearsal using disposable accounts and state only.

Run with POKERLAB_BIN set. --isolated uses Linux user, mount and network
namespaces plus a static server binary. --compose only renders configuration.
"""
import argparse
import ctypes
import hashlib
import json
import os
from pathlib import Path
import shutil
import socket
import subprocess
import sys
import tempfile

from security import BIN, ROOT, TABLE, Security


def check_compose():
    # No up, build, pull or other daemon operations.
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp).resolve()
        env = dict(os.environ, ROOM_PRIVATE_DIR=root.as_posix(), ROOM_USER="test",
                   ROOM_PASSWORD_HASH="placeholder", ROOM_BIND="127.0.0.1",
                   POKERLAB_HOST="127.0.0.1", POKERLAB_PORT="18787",
                   ROOM_HTTP_PORT="18080", ROOM_HTTPS_PORT="18443", ROOM_DOMAIN="localhost",
                   ROOM_UID="1000", ROOM_GID="1000")
        base = ["docker", "compose", "--env-file", os.devnull, "-p", "rr-check"]
        private = ["-f", str(ROOT / "deploy/compose.yaml"), "-f", str(ROOT / "deploy/secured.yaml")]

        def config(options):
            return json.loads(subprocess.check_output(
                base + options + ["config", "--format", "json"], env=env))

        local = config(["-f", str(ROOT / "compose.yaml")])["services"]["pokerlab"]
        assert local["ports"][0]["host_ip"] == "127.0.0.1"
        result = config(private)
        backend, gateway = (result["services"][s] for s in ("pokerlab", "caddy"))
        assert not backend.get("ports") and result["networks"]["table"]["internal"]
        assert set(backend["networks"]) == {"table"}
        assert set(gateway["networks"]) == {"table", "edge"}
        assert {p["host_ip"] for p in gateway["ports"]} == {"127.0.0.1"}
        assert {str(p["published"]) for p in gateway["ports"]} == {"18080", "18443"}
        assert backend["user"] == "1000:1000" and backend["read_only"]
        assert backend["cap_drop"] == ["ALL"] and "no-new-privileges:true" in backend["security_opt"]
        mounts = {v["target"]: v for v in backend["volumes"]}
        assert set(mounts) == {"/state", "/run/pokerlab"}
        assert mounts["/run/pokerlab"]["read_only"] and not mounts["/state"].get("read_only")
        for target, folder in [("/run/pokerlab", "server"), ("/state", "state")]:
            assert Path(mounts[target]["source"]) == root / folder
            assert not mounts[target].get("bind", {}).get("create_host_path")
        assert all(root.name not in v["source"] for v in gateway["volumes"])
        assert backend["environment"] == {
            "POKERLAB_ACCOUNTS": "/run/pokerlab/accounts.json",
            "POKERLAB_STATE_KEY_FILE": "/run/pokerlab/state.key",
            "POKERLAB_STATE": "/state"}
        print("PASS Compose rendered offline, loopback ports, internal backend, scoped mounts")


def enter_root(root, server, state):
    # Runs only in the child of an unprivileged user namespace. A private
    # mount namespace vanishes with this process, even on forced termination.
    libc = ctypes.CDLL(None, use_errno=True)

    def checked(result):
        if result:
            raise OSError(ctypes.get_errno(), "Linux isolation setup failed")

    checked(libc.unshare(0x20000))  # CLONE_NEWNS
    checked(libc.mount(None, b"/", None, 0x4000 | 0x40000, None))  # REC | PRIVATE
    for src, dst, readonly in [(root, root, True), (server, root / "run/pokerlab", True),
                               (state, root / "state", False)]:
        checked(libc.mount(os.fsencode(src), os.fsencode(dst), None, 4096, None))  # BIND
        if readonly:
            checked(libc.mount(None, os.fsencode(dst), None, 4096 | 32 | 1, None))
    os.chroot(root)
    os.chdir("/")
    checked(libc.prctl(38, 1, 0, 0, 0))  # NO_NEW_PRIVS
    checked(libc.prctl(47, 4, 0, 0, 0))  # CAP_AMBIENT_CLEAR_ALL on exec


class Recovery(Security):
    isolated = False

    def start(self):
        if not self.isolated:
            return super().start()
        root = self.work / "root"
        if not root.exists():
            (root / "run/pokerlab").mkdir(parents=True)
            (root / "state").mkdir()
            shutil.copyfile(BIN, root / "pokerlab")
            (root / "pokerlab").chmod(0o755)
        server = Path(self.env["POKERLAB_ACCOUNTS"]).parent
        state = Path(self.env["POKERLAB_STATE"])
        env = dict(POKERLAB_ACCOUNTS="/run/pokerlab/accounts.json",
                   POKERLAB_STATE_KEY_FILE="/run/pokerlab/state.key", POKERLAB_STATE="/state")
        self.proc = subprocess.Popen(["/pokerlab", "--bind", "127.0.0.1:0"], env=env,
                                     stdout=subprocess.PIPE, text=True,
                                     preexec_fn=lambda: enter_root(root, server, state))
        line = self.proc.stdout.readline()
        self.assertTrue(line.startswith("PokerLab"), line)
        self.url = line.split()[1]
        proc = Path("/proc") / str(self.proc.pid)
        status = dict(row.split(":", 1) for row in (proc / "status").read_text().splitlines())
        self.assertEqual(int(status["CapEff"], 16), 0)
        self.assertEqual(int(status["NoNewPrivs"]), 1)
        self.assertEqual(int(status["Uid"].split()[1]), os.getuid())
        mounts = {row.split()[4]: row.split()[5].split(",")[0]
                  for row in (proc / "mountinfo").read_text().splitlines()}
        self.assertEqual(mounts, {"/": "ro", "/run/pokerlab": "ro", "/state": "rw"})

    def backup(self, action, root, succeed=True):
        result = subprocess.run([sys.executable, "-B", str(ROOT / "deploy/backup.py"),
                                 "--dir", str(root), action, str(self.archive)],
                                capture_output=True, text=True, timeout=10)
        self.assertEqual(result.returncode, 0 if succeed else 2, result.stderr)
        return result.stderr

    def trial(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.work = Path(temp.name)
        self.archive = self.work / "cold"
        self.setUp()
        version = self.api("health")["version"]
        alice, bob, a, b, original = self.game()
        other = self.api("create", TABLE, alice)
        other_view = self.api("state", session=alice, seat=other)
        cmd = dict(seq=original["seq"], action="raise_to", to=20)
        raised = self.api("command", cmd, alice, a)
        guest = self.api("state", session=bob, seat=b)
        self.assertIn("in use", self.backup("create", self.base, False))
        self.assertFalse(self.archive.exists())
        self.stop()
        # Real encrypted bytes at the post-commit, pre-rename boundary.
        saved = self.state / (a["room"] + ".rr1")
        saved.rename(saved.with_suffix(".rr1.pending"))
        self.backup("create", self.base)
        self.backup("create", self.base, False)
        self.backup("verify", self.base)
        self.assertEqual({p.name for p in self.archive.iterdir()},
                         {"manifest.json"} | {p.name for p in self.state.glob("*.rr1*")})
        old = self.keys["alice"]
        self.provision("rotate", "alice")
        new = self.work / "new-private"
        new.mkdir(mode=0o700)
        shutil.copytree(self.base / "server", new / "server")
        key = new / "server/state.key"
        key.write_text("1" * 64)
        self.backup("restore", new, False)
        self.assertFalse((new / "state").exists())
        key.write_bytes(self.keyfile.read_bytes())
        for path in (self.archive / "manifest.json", *self.archive.glob("*.rr1*")):
            data = path.read_bytes()
            path.write_bytes(data[:-1] + bytes([data[-1] ^ 1]))
            self.backup("restore", new, False)
            self.assertFalse((new / "state").exists())
            path.write_bytes(data)
        removed = next(self.archive.glob("*.head"))
        removed.rename(self.work / "missing")
        self.backup("verify", new, False)
        (self.work / "missing").rename(removed)
        damaged = self.work / "missing-key"
        damaged.mkdir(mode=0o700)
        (damaged / "state").mkdir(mode=0o700)
        shutil.copy2(removed, damaged / "state" / removed.name)
        provision = subprocess.run([sys.executable, "-B", str(ROOT / "deploy/accounts.py"),
                                    "--dir", str(damaged), "add", "test"],
                                   capture_output=True, text=True, timeout=10)
        self.assertEqual(provision.returncode, 2)
        self.assertIn("Missing state.key", provision.stderr)
        self.assertFalse((damaged / "server/state.key").exists())
        self.backup("restore", new)
        self.backup("restore", new, False)
        self.assertFalse((new / "admin").exists())
        self.env.update(POKERLAB_ACCOUNTS=str(new / "server/accounts.json"),
                        POKERLAB_STATE_KEY_FILE=str(key), POKERLAB_STATE=str(new / "state"))
        self.start()
        self.api("state", session=alice, seat=a, want=401)
        self.api("auth/session", dict(username="alice", key=old), want=401)
        alice, bob = self.login("alice"), self.login("bob")
        self.assertEqual(self.api("state", session=alice, seat=a), raised)
        self.assertEqual(self.api("state", session=alice, seat=other), other_view)
        self.assertEqual(self.api("state", session=bob, seat=b), guest)
        self.api("state", session=bob, seat=a, want=401)
        self.api("command", cmd, alice, a, want=409)
        flop = self.api("command", dict(seq=raised["seq"], action="call"), bob, b)
        self.assertEqual(flop["hand"]["pot"], 40)
        self.assertEqual(flop["hand"]["street"], "flop")
        self.stop()
        self.start()
        self.assertEqual(self.api("state", session=self.login("bob"), seat=b), flop)
        self.backup("verify", new)
        print(json.dumps(dict(version=version, binary=hashlib.sha256(BIN.read_bytes()).hexdigest(),
                              isolated=self.isolated, rooms=2, account_rotated=True,
                              old_session=401, old_key=401, replay=409, restored_pot=22,
                              continued_pot=40, second_restart=True)))


def main():
    if not __debug__:
        raise RuntimeError("Run without Python optimization")
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--compose", action="store_true")
    mode.add_argument("--isolated", action="store_true")
    mode.add_argument("--inside", action="store_true", help=argparse.SUPPRESS)
    args = parser.parse_args()
    if args.compose:
        return check_compose()
    if args.isolated:
        if sys.platform != "linux" or not os.getuid():
            raise RuntimeError("Use a non-root user on Linux")
        subprocess.run(["unshare", "--user", "--map-current-user", "--keep-caps",
                        "--net", "--mount", "--fork", "--", "sh", "-ec",
                        'ip link set lo up; exec "$@"', "rr-isolated", sys.executable,
                        "-B", str(Path(__file__).resolve()), "--inside"], check=True)
        return
    if args.inside:
        assert os.getuid() and Path("/proc/self/uid_map").read_text().split() == [
            str(os.getuid()), str(os.getuid()), "1"]
        # sysfs can still belong to the host mount. Ask the network namespace.
        assert {name for _, name in socket.if_nameindex()} == {"lo"}
    test = Recovery()
    test.isolated = args.inside
    try:
        test.trial()
    finally:
        test.doCleanups()


if __name__ == "__main__":
    main()
