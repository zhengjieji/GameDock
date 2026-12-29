"""Copy or restore an accounts database without overwriting a live installation."""
import argparse
from contextlib import closing
from pathlib import Path
import sqlite3


def snapshot(source: Path, destination: Path, restore=False):
    source, destination = source.resolve(strict=True), destination.resolve()
    if source == destination or any(Path(str(destination)+suffix).exists() for suffix in ("","-wal","-shm")):
        raise FileExistsError("Choose a new destination without a database or sidecars")
    with closing(sqlite3.connect(source.as_uri()+"?mode=ro",uri=True)) as src:
        if not src.execute("SELECT 1 FROM accounts WHERE uid='owner'").fetchone():
            raise ValueError("Owner missing")
        destination.touch(mode=0o600,exist_ok=False)
        with closing(sqlite3.connect(destination)) as dest:
            src.backup(dest,pages=128,sleep=.1)
            if restore:
                # An old backup must never reinstate browser credentials or invitations.
                with dest:
                    for table in ("sessions","ended","codes","invites"):
                        dest.execute("DELETE FROM "+table)
            if dest.execute("PRAGMA integrity_check").fetchall()!=[("ok",)]:
                raise ValueError("Backup failed integrity check")
            if dest.execute("PRAGMA foreign_key_check").fetchone():
                raise ValueError("Broken references in backup")
            dest.execute("PRAGMA wal_checkpoint(TRUNCATE)")


if __name__=="__main__":
    p=argparse.ArgumentParser(description=__doc__)
    p.add_argument("source",type=Path)
    p.add_argument("destination",type=Path)
    p.add_argument("--restore",action="store_true")
    args=p.parse_args()
    snapshot(args.source,args.destination,args.restore)
    print("GameDock database verified.")
