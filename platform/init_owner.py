"""Initialize a new game hub using an interactive terminal."""
import argparse
import getpass
from pathlib import Path
import secrets

from auth_store import Store, now, password, Problem


def main():
    args = argparse.ArgumentParser(description=__doc__)
    args.add_argument("--private", type=Path, required=True)
    folder = args.parse_args().private.resolve()
    folder.mkdir(parents=True, exist_ok=True, mode=0o700)
    key = folder / "gateway.key"
    db = folder / "accounts.db"
    if db.exists() or key.exists():
        raise SystemExit("Choose an empty private directory. Existing installations cannot be reset here.")
    try:
        value = password({"password":getpass.getpass("Owner password (10–128 characters): ")})
    except Problem as error:
        raise SystemExit(str(error))
    if value != getpass.getpass("Confirm password: "):
        raise SystemExit("Passwords do not match.")
    key.touch(mode=0o600, exist_ok=False)
    key.write_text(secrets.token_hex(32), encoding="ascii")
    db.touch(mode=0o600, exist_ok=False)
    store = Store(db)
    try:
        with store.transaction():
            store.db.execute("INSERT INTO accounts(uid,username,name,hash,created) VALUES(?,?,?,?,?)",
                             ("owner","owner","owner",store.ph.hash(value),now()))
    finally:
        store.db.close()
    print("Owner created. Both games must read the same private gateway.key.")


if __name__ == "__main__":
    main()
