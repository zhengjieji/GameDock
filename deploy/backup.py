"""Offline create, verify and restore of a PokerLab encrypted state directory.

Stop the server first. Keep the state key and current account registry separate.
Never extract a backup over an existing state directory.
"""
import argparse
from contextlib import contextmanager
import hashlib
import hmac
import json
import os
from pathlib import Path
import re
import stat
import tempfile


FILE = re.compile(r"[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{6}\.rr1(?:\.pending|\.head(?:\.pending)?|\.retiring)?")
MAX_FILE = 32 * 1024 * 1024
MANIFEST = "manifest.json"
FORMAT = "riverroom-room-backup-v1"


def require(ok, reason):
    if not ok:
        raise ValueError(reason)


def private(path, directory=False):
    info = path.lstat()
    require(not getattr(info, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT,
            "Links and reparse points are not supported")
    require((stat.S_ISDIR if directory else stat.S_ISREG)(info.st_mode),
            "Expected a regular file or directory")
    if os.name == "posix":
        require(info.st_uid == os.getuid() and not info.st_mode & 0o077,
                "Require owner-only access to state and backup files")
    return info.st_size


def sync_dir(path):
    if os.name == "posix":
        fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY)
        try:
            os.fsync(fd)
        finally:
            os.close(fd)


@contextmanager
def stopped(state):
    # Same advisory lock as the Rust service. Cross-VM file locking may
    # differ, so a stopped server is still required for all deployment types.
    path = state / ".riverroom.lock"
    private(path)
    with path.open("r+b") as lock:
        try:
            if os.name == "nt":
                import msvcrt
                msvcrt.locking(lock.fileno(), msvcrt.LK_NBLCK, 1)
            else:
                import fcntl
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError as exc:
            raise ValueError("State is in use or cannot be locked. Stop PokerLab first") from exc
        yield


def signature(key, entries):
    body = json.dumps(entries, sort_keys=True, separators=(",", ":")).encode("ascii")
    subkey = hmac.digest(key, FORMAT.encode("ascii"), "sha256")
    return hmac.digest(subkey, body, "sha256").hex()


def write(path, data):
    with path.open("xb") as out:
        if os.name == "posix":
            os.fchmod(out.fileno(), 0o600)
        out.write(data)
        out.flush()
        os.fsync(out.fileno())


def files(source, destination=None, *, creating=False):
    entries = {}
    for item in sorted(source.iterdir()):
        if item.name == (".riverroom.lock" if creating else MANIFEST):
            continue
        require(FILE.fullmatch(item.name), "Unrecognized file in state or backup")
        limit = MAX_FILE if item.name.endswith((".rr1", ".rr1.pending")) else 24
        require(private(item) <= limit, "Oversized state file")
        with item.open("rb") as f:
            data = f.read(limit + 1)
        require(len(data) <= limit, "State file changed during read")
        entries[item.name] = hashlib.sha256(data).hexdigest()
        if destination:
            write(destination / item.name, data)
    return entries


def verify(source, key, destination=None):
    private(source, True)
    manifest = source / MANIFEST
    require(private(manifest) <= 1024 * 1024, "Manifest too large")
    doc = json.loads(manifest.read_bytes())
    require(isinstance(doc, dict) and set(doc) == {"format", "files", "mac"} and
            doc["format"] == FORMAT and isinstance(doc["files"], dict) and
            isinstance(doc["mac"], str) and re.fullmatch("[0-9a-f]{64}", doc["mac"]),
            "Unsupported backup format")
    expected = doc["files"]
    require(hmac.compare_digest(doc["mac"], signature(key, expected)),
            "Wrong state key or modified manifest")
    require(files(source, destination) == expected, "Backup file set or content changed")
    return len(expected)


@contextmanager
def publish(target):
    # A failed copy never leaves an apparently valid, partially populated state.
    require(not os.path.lexists(target), "Destination already exists. Use a new directory")
    with tempfile.TemporaryDirectory(dir=target.parent, prefix=".pokerlab-") as scratch:
        stage = Path(scratch)
        yield stage
        sync_dir(stage)
        require(not os.path.lexists(target), "Destination changed during copy")
        stage.rename(target)
        sync_dir(target.parent)


def run(action, root, archive):
    app = Path(__file__).resolve().parents[1]
    root, archive = root.absolute(), archive.absolute()
    require(not any(p.resolve().is_relative_to(app) for p in (root, archive)),
            "Keep private files and backups outside the application tree")
    require(not archive.resolve().is_relative_to(root.resolve()) and
            not root.resolve().is_relative_to(archive.resolve()),
            "Use separate private and backup directories")
    private(root, True)
    server = root / "server"
    private(server, True)
    state_key = server / "state.key"
    require(private(state_key) <= 128, "Invalid state key")
    raw = state_key.read_text(encoding="ascii").strip()
    require(re.fullmatch("[0-9A-Fa-f]{64}", raw) and int(raw, 16), "Invalid state key")
    key = bytes.fromhex(raw)
    state = root / "state"
    if action == "verify":
        return verify(archive, key)
    if action == "create":
        private(state, True)
        with stopped(state), publish(archive) as destination:
            entries = files(state, destination, creating=True)
            doc = {"format": FORMAT, "files": entries, "mac": signature(key, entries)}
            write(destination / MANIFEST, json.dumps(doc, sort_keys=True).encode("ascii"))
            return verify(destination, key)
    private(server / "accounts.json")
    with publish(state) as destination:
        return verify(archive, key, destination)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--dir", type=Path, default=Path.home() / ".pokerlab-private",
                        help="Private root containing server/state.key")
    parser.add_argument("action", choices=["create", "verify", "restore"])
    parser.add_argument("backup", type=Path, help="Backup directory outside the private root")
    args = parser.parse_args()
    try:
        count = run(args.action, args.dir, args.backup)
    except (OSError, ValueError) as error:
        parser.error(str(error))
    print(f"PASS {args.action}, {count} state files")


if __name__ == "__main__":
    main()
