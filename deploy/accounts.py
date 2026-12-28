"""Local-only PokerLab account provisioning. No HTTP requests or passwords."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import secrets
import tempfile


ROLES = ["member", "player", "analyst"]


def put(target, text):
    with tempfile.NamedTemporaryFile("w", dir=target.parent, encoding="utf-8", delete=False) as f:
        scratch = Path(f.name)
        try:
            f.write(text + "\n")
            f.flush()
            os.fsync(f.fileno())
            f.close()
            os.replace(scratch, target)
        finally:
            scratch.unlink(missing_ok=True)


def main():
    parser = argparse.ArgumentParser(description="Provision random PokerLab access keys locally")
    parser.add_argument("--dir", type=Path, default=Path.home() / ".pokerlab-private")
    parser.add_argument("action", choices=["add", "rotate", "role", "remove"])
    parser.add_argument("username")
    parser.add_argument("--role", choices=ROLES)
    a = parser.parse_args()
    name = a.username
    if not re.fullmatch("[A-Za-z0-9_-]{1,48}", name):
        parser.error("Use 1–48 ASCII letters, digits, underscores or hyphens")
    if a.action == "role" and not a.role:
        parser.error("Specify --role")
    if a.action in ("rotate", "remove") and a.role:
        parser.error("Use the role action to change a role")
    root = a.dir.resolve()
    if root.is_relative_to(Path(__file__).resolve().parents[1]):
        parser.error("Keep the private directory outside the application tree")
    for directory in [root, root/"admin", root/"server", root/"state"]:
        directory.mkdir(parents=True, mode=0o700, exist_ok=True)
        if directory.is_symlink() or (os.name == "posix" and
                (directory.stat().st_uid != os.getuid() or directory.stat().st_mode & 0o077)):
            parser.error("Choose a private directory owned by your user with mode 0700")
    lock = root / ".updating"
    lock.mkdir(mode=0o700)
    try:
        accounts = root / "server" / "accounts.json"
        state_key = root / "server" / "state.key"
        rows = json.loads(accounts.read_text(encoding="utf-8")) if accounts.exists() else []
        existing = next((row for row in rows if row["username"] == name), None)
        if a.action == "add":
            if existing or len(rows) >= 1024:
                parser.error("Account already exists or account limit reached")
            existing = {"username": name, "role": a.role or "member"}
            rows.append(existing)
        elif not existing:
            parser.error("Unknown username")
        if not state_key.exists():
            if accounts.exists() or any((root / "state").glob("*.rr1*")):
                parser.error("Missing state.key. Restore it from your secure backup")
            put(state_key, secrets.token_hex(32))
        if a.action == "remove":
            rows.remove(existing)
        elif a.action == "role":
            existing["role"] = a.role
        else:
            key = secrets.token_hex(32)
            existing["key_hash"] = hashlib.sha256(key.encode("ascii")).hexdigest()
            # Unique path, including across rotations. Never print the actual secret.
            private = root / "admin" / f"{name}-{secrets.token_hex(8)}.key"
            put(private, key)
        put(accounts, json.dumps(rows, indent=2))
        if a.action in ("add", "rotate"):
            print(f"Private account key saved locally to {private}")
        print("Restart PokerLab to load account changes. No active accounts prevents startup."
              if not rows else "Restart PokerLab to load account changes.")
    finally:
        lock.rmdir()


if __name__ == "__main__":
    main()
