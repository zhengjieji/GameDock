#!/usr/bin/env python3
"""Build full, restartable solutions for the 80 paired flop exercises.

Use the same solver and backend as the published curriculum. An independent
solve is accepted only if its complete initial strategy, reach, values and
tree match the original projection. No line-only matching or rounding.
"""
import argparse
import json
from pathlib import Path
import shutil

from build_paired_flops import BOOK, CASES, PACK, check, digest, encode
from build_practice_library import LIB, api, exercise, job
from build_preflop_library import local_server, require
from practice_catalog import public_line


def references():
    views = {}
    data = (PACK / "pairs.bin").read_bytes()
    at = 0
    catalog = json.loads((PACK / "pairs.json").read_bytes())
    require(len(catalog) == len(CASES), "invalid reference count")
    for key, item in zip(CASES, catalog):
        stop = at + item["info"]["bytes"]
        raw = data[at:stop]
        require(item == check(key, raw), f"{key}: unexpected reference")
        views[key] = json.loads(raw)
        at = stop
    require(at == len(data), "invalid reference length")
    return views


def identical(name, original, req, result):
    _, expected, old = original
    require(req == dict(expected, save_checkpoint=True), f"{name}: request changed")
    # GPU wall times are not solver state. All other fields, including
    # backend, stop criterion, convergence samples and every hand, must match.
    fields = {k for k in set(old) | set(result) if k != "gpu"}
    changed = sorted(k for k in fields if k not in result or k not in old or result[k] != old[k])
    require(not changed, f"{name}: different solution {changed}")


def generate(binary, work, subset):
    directory = work / "generation"
    logs = work / "build"
    directory.mkdir(exist_ok=True, parents=True)
    logs.mkdir(exist_ok=True)
    source = digest(binary.read_bytes())
    refs = references()
    lines = {public_line(name, BOOK, CASES): name for name in CASES}
    require(len(lines) == len(CASES), "duplicate curriculum line")
    names = sorted(subset or CASES, key=lambda n: (not n.split("_")[1].startswith("Ts9"), n))
    flags = ["--no-preflop-library", "--high-memory", "--practice-library", str(directory.resolve())]
    with local_server(binary, *flags, timeout=300) as c:
        version = api(c, "/api/health")["version"]
        entries = api(c, LIB)["entries"]
        present = {e["line"]: e for e in entries}
        require(len(entries) == len(present) and set(present) <= set(lines), "unrelated library")
        for i, name in enumerate(names, 1):
            line, req = exercise(c, name, CASES)
            require(line in lines and lines[line] == name, f"{name}: preflop book changed")
            require(req == dict(refs[name][1], save_checkpoint=True), f"{name}: preflop range changed")
            row = present.get(line)
            seconds = None
            if row is None:
                require(shutil.disk_usage(directory).free > 2 * 2**30, "low disk space")
                path, result, seconds, _ = job(c, req)
                identical(name, refs[name], req, result)
                row = api(c, path + "/practice", {"line": line})
            first = api(c, LIB + "/flop", dict(entry=row["entry"], line=line, runout=[]))
            identical(name, refs[name], first["request"], first["result"])
            require(row["iterations"] == first["result"]["iterations"]
                    and (directory / (row["entry"] + ".seek")).is_file(), "missing branch index")
            log = logs / (name + ".json")
            if seconds is not None or not log.exists():
                report = dict(case=name, original_entry=row["entry"], bytes=row["bytes"],
                              source_sha256=source if seconds is not None else None,
                              solver=version if seconds is not None else None,
                              seconds=seconds, nodes_sha256=digest(encode(first["result"]["nodes"])))
                log.write_bytes(encode(report))
            print(i, name, row["bytes"], seconds if seconds is not None else "verified", flush=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--binary", type=Path, required=True)
    parser.add_argument("--work", type=Path, required=True)
    parser.add_argument("--only", choices=CASES, nargs="+")
    args = parser.parse_args()
    generate(args.binary, args.work, args.only)
