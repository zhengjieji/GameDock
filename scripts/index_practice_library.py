#!/usr/bin/env python3
"""Attach seek indexes to a closed, local v0.36+ practice library.

An explicit upgrade preserves entry IDs and optimizer files. It needs a
valid .flop and a full archive read for each missing index. Re-run the
command after an interruption: completed entries are skipped.
"""
import argparse
import json
import time
from pathlib import Path

from build_practice_library import LIB, api, elapsed, job, local_server, require


def index(binary, directory, only=(), high_memory=False):
    folder = directory.resolve(strict=True)
    require((folder / "practice.rri").is_file(), "expected a practice library")
    profile = "--high-memory" if high_memory else "--workstation"
    args = (binary, profile, "--practice-library", str(folder))
    with local_server(*args) as conn:
        rows = api(conn, LIB)["entries"]
    require(set(only) <= {r["entry"] for r in rows}, "unknown exercise ID")
    for row in rows:
        key = row["entry"]
        if only and key not in only:
            continue
        # Use an independent process per entry so the previous opened
        # checkpoint is released before reading another large strategy.
        with local_server(*args, timeout=360) as conn:
            identity = dict(entry=key, line=row["line"])
            if (folder / (key + ".seek")).is_file():
                print(json.dumps(dict(**identity, skipped="existing seek file")), flush=True)
                continue
            print(f"Opening {key}, {row['bytes']} bytes", flush=True)
            path, original, seconds, _ = job(conn, None, dict(**identity, runout=[]))
            require(original["iterations"] == row["iterations"], "unexpected optimizer state")
            start = time.perf_counter()
            result = api(conn, path + "/practice-index", identity)
            require(result["indexed"] and result["bytes"] > 0, "index not installed")
            duration = elapsed(start)
            require(api(conn, LIB)["entries"] == rows, "entry list changed during migration")
            print(json.dumps(dict(**identity, archive_bytes=row["bytes"], open_s=seconds,
                                  index_bytes=result["bytes"], index_s=duration)), flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--binary", type=Path, required=True)
    parser.add_argument("--directory", type=Path, required=True)
    parser.add_argument("--entry", action="append", default=[])
    parser.add_argument("--high-memory", action="store_true")
    opts = parser.parse_args()
    index(opts.binary, opts.directory, opts.entry, opts.high_memory)


if __name__ == "__main__":
    main()
