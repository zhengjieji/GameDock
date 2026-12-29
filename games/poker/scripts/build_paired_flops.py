#!/usr/bin/env python3
"""Build two independent 40-board flop curricula from public inputs.

Run with --binary PATH --work DIR to solve, retaining validated individual
flops in DIR for interruption recovery. --publish reproduces the frozen
projection and catalog after all 80 have been verified. The current build
report goes in DIR so the original solver provenance stays intact.
"""
import argparse
from functools import cache
from hashlib import sha256
import json
from pathlib import Path
import time

from build_practice_library import api, exercise, scoring
from build_preflop_library import local_server, require
from curriculum import PAIRED, PAIRED_INDEX, checked_profile, verify_quality
from practice_catalog import CATALOG, definition, public_line


ROOT = Path(__file__).resolve().parents[1]
PACK = ROOT / "apps/arena-server/src/jobs/practice/pack"
BOOK = "rrbook-1-8d736a0c7c6cbf62"
BOARDS = """
AsKh7d AsKs7d AsKh7h AsKs7s
AdQh3c AdQd3c AdQh3d AdQd3d
KcQhJd KcQcJd KcQhJh KcQcJc
Qs9h5d Qs9s5d Qs9h5h Qs9s5s
JdTh7c JdTd7c JdTh7h JdTd7d
Ts9h8d Ts9s8d Ts9h8h Ts9s8s
7s6h5d 7s6s5d 7s6h5h 7s6s5s
6d4s2c 6d4d2c 6d4s2s 6d4d2d
AsAhKd AsAhKs Kh5s5c Kh5s5h
QsQh2c QsQh2s 7h7s7d 2s2d2c
""".split()
GROUPS = (("six", "raise"), ("short", "commit"))
CASES = {route + "_" + b: (route, " ".join((b[:2], b[2:4], b[4:])), menu)
         for route, menu in GROUPS for b in BOARDS}


def encode(obj):
    return json.dumps(obj, allow_nan=False, separators=(",", ":"), sort_keys=True).encode("ascii")


def digest(raw):
    return sha256(raw).hexdigest()


def prepare():
    def board_key(b):
        return tuple(sorted(b.split()))
    old = {board_key(flop) for _, flop, _ in CATALOG.values()}
    new = {board_key(flop) for _, flop, _ in CASES.values()}
    require(len(CASES) == 80 and len(new) == 40 and not old & new, "board count or duplicate")
    for name in CASES:
        _, board, _ = definition(name, CASES)
        require(len(set(board)) == 3 and all(c[0] in "23456789TJQKA" and c[1] in "cdhs"
                                            for c in board), "invalid flop")


def solve(c, name):
    line, request = exercise(c, name, CASES)
    require(line == public_line(name, BOOK, CASES), "preflop strategy release differs")
    request.pop("save_checkpoint")
    start = time.monotonic()
    path = "/api/jobs/" + api(c, "/api/jobs", request)["id"]
    while True:
        status = api(c, path + "?summary=true")
        if status["status"] == "done":
            break
        require(status["status"] in ("queued", "running"), str(status)[:500])
        require(time.monotonic() - start < 900, f"{name} time limit")
        time.sleep(.12)
    result = api(c, path)["result"]
    elapsed = round(time.monotonic() - start, 3)
    data, _ = projection(name, references()[name], request, result)
    return data, elapsed


def projection(name, original, request, result):
    key, expected, old = original
    require(request == expected and key == digest(public_line(name, BOOK, CASES).encode())[:32],
            f"{name}: request or lesson changed")
    # Rebuild the public projection from the new solve. The vector table
    # pins its exact SHA-256 and the response gains and action EVs separately.
    data = encode([key, request, checked_profile(name, old, result)])
    return data, verify_quality(name, data, result)


@cache
def references():
    views = {}
    data = (PACK / "pairs.bin").read_bytes()
    index = (PACK / "pairs.json").read_bytes()
    require(digest(data) == PAIRED and digest(index) == PAIRED_INDEX, "invalid paired release")
    at = 0
    catalog = json.loads(index)
    require(len(catalog) == len(CASES), "invalid reference count")
    for key, item in zip(CASES, catalog):
        stop = at + item["info"]["bytes"]
        raw = data[at:stop]
        require(item == check(key, raw), f"{key}: unexpected reference")
        views[key] = json.loads(raw)
        at = stop
    require(at == len(data), "invalid reference length")
    return views


def check(name, raw):
    key, request, result = json.loads(raw)
    require("flop_quality" not in result, f"{name}: response vectors must be stored separately")
    line = public_line(name, BOOK, CASES)
    _, board, menu = definition(name, CASES)
    require(key == digest(line.encode())[:32] and request["board"] == board
            and request["street_menus"] == menu and request["large_tree"]
            and request["algorithm"] == "dcfr" and request["iterations"] == 650
            and request["target_gap"] == .002 * request["pot"] and "save_checkpoint" not in request
            and request["export_runout"] == result["export_runout"] == []
            and 0 < result["iterations"] <= 650 and 0 <= result["mean_gap_pct"] <= .1
            and abs(50 * result["gap"] / request["pot"] - result["mean_gap_pct"]) < 1e-9,
            f"{name} failed solver or gap check")
    nodes = result["nodes"]
    require(len(nodes) == result["exported_nodes"] < result["node_count"] and
            nodes[0]["pot"] == request["pot"] and not result["root_only"], "wrong projection")
    paths, spots = {0: []}, []
    for idx, n in enumerate(nodes):
        side = n["actor"]
        require(n["id"] == idx and n["board"] == board and side in ("oop", "ip")
                and [h["combo"] for h in n["combos"]] == [h["combo"] for h in request[side]],
                f"{name} invalid hands")
        spots.append(dict(id=idx, actor=side, path=paths[idx],
                          combos=sum(h["reach"] > 0 for h in n["combos"])))
        for a in n["actions"]:
            child = a["child"]
            require(not a["runouts"], "unexpected runout")
            if child is not None:
                require(idx < child < len(nodes) and child not in paths, "invalid flop edge")
                paths[child] = paths[idx] + [a["label"]]
    info = dict(entry=key, line=line, board=board, bytes=len(raw),
                oop=len(request["oop"]), ip=len(request["ip"]), stack=request["stack"],
                pot=request["pot"], iterations=result["iterations"], mean_gap_pct=result["mean_gap_pct"])
    return dict(info=info, spots=spots, sha256=digest(raw))


def build(binary, work, names):
    work.mkdir(parents=True, exist_ok=True)
    source = digest(binary.read_bytes())
    # The full 650-iteration ceiling on some low boards exceeds the normal
    # workstation work budget. Keep the same ranges, menus and stopping test.
    with local_server(binary, "--no-preflop-library", "--high-memory", timeout=120) as c:
        version = api(c, "/api/health")["version"]
        for i, name in enumerate(names):
            path = work / (name + ".flop")
            meta = work / (name + ".json")
            if path.is_file() and meta.is_file():
                old = json.loads(meta.read_bytes())
                require(old["binary_sha256"] == source and old["sha256"] == check(name, path.read_bytes())["sha256"],
                        f"{name} changed, use a clean directory")
                continue
            raw, seconds = solve(c, name)
            row = check(name, raw)
            _, request, result = json.loads(raw)
            summary = dict(case=name, sha256=row["sha256"], nodes_sha256=digest(encode(result["nodes"])),
                           version=version, binary_sha256=source, backend=result["backend"],
                           seconds=seconds, iterations=result["iterations"], mean_gap_pct=result["mean_gap_pct"],
                           scoring=scoring(request, result, request["board"]))
            path.write_bytes(raw)
            meta.write_bytes(encode(summary))
            print(i+1, name, result["backend"], seconds, result["iterations"], result["mean_gap_pct"], flush=True)


def assemble(work):
    """Recreate the immutable projections and catalog from the completed jobs."""
    chunks, index, reports = [], [], []
    for name in CASES:
        data = (work / (name + ".flop")).read_bytes()
        summary = json.loads((work / (name + ".json")).read_bytes())
        row = check(name, data)
        _, request, result = json.loads(data)
        require(summary["case"] == name and summary["sha256"] == digest(data)
                and summary["nodes_sha256"] == digest(encode(result["nodes"]))
                and all(summary[k] == result[k] for k in ("iterations", "backend", "mean_gap_pct"))
                and summary["scoring"] == scoring(request, result, request["board"]),
                f"{name} report does not match projection")
        chunks.append(data)
        index.append(row)
        reports.append(summary)
    require(len({r["binary_sha256"] for r in reports}) == 1, "expected a single solver build")
    return b"".join(chunks), encode(index), reports


def publish(work):
    data, index, rows = assemble(work)
    report = dict(solver=rows[0]["version"], binary_sha256=rows[0]["binary_sha256"],
                  book=BOOK, boards=BOARDS, count=len(rows), bytes=len(data),
                  sha256=digest(data), index_sha256=digest(index),
                  seconds=round(sum(r["seconds"] for r in rows), 3),
                  max_mean_gap_pct=max(r["mean_gap_pct"] for r in rows),
                  entries=rows)
    require(report["sha256"] == PAIRED and report["index_sha256"] == PAIRED_INDEX,
            "regenerated assets differ from the published curriculum")
    for name, payload in (("pairs.bin", data), ("pairs.json", index)):
        path = PACK / name
        if not path.exists() or path.read_bytes() != payload:
            path.write_bytes(payload)
    (work / "reproduction.json").write_text(json.dumps(report, indent=2, allow_nan=False) + "\n",
                                            encoding="utf-8")
    print("Paired projections", digest(data), len(data), "manifest", digest(index))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--binary", type=Path, required=True)
    parser.add_argument("--work", type=Path, required=True)
    parser.add_argument("--only", choices=CASES, nargs="+")
    parser.add_argument("--publish", action="store_true")
    args = parser.parse_args()
    prepare()
    build(args.binary, args.work, args.only or list(CASES))
    if args.publish:
        publish(args.work)
