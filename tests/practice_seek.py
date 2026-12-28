"""Compare cold selective reads with archived full-optimizer projections.

No solve or /open call in this test. Each card path gets a fresh server.
Record end-to-end API time, including JSON decoding. Disk caches may be warm.
"""
import argparse
import json
import math
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
from build_practice_library import LIB, api, digest, elapsed, local_server, require  # noqa: E402


def check_rivers(view):
    """Reconstruct each actor's reach and gain from original policy rows."""
    nodes = view["nodes"]
    quality = view.get("river_quality", {})
    river_ids = {str(n["id"]) for n in nodes if len(n["board"]) == 5}
    require(set(quality) == river_ids, "river report is missing or stale")
    if not river_ids:
        return None
    table = [{r["combo"]: r for r in n["combos"]} for n in nodes]
    route = {0: []}
    stack = [0]
    while stack:
        i = stack.pop()
        for a, edge in enumerate(nodes[i]["actions"]):
            children = [deal["child"] for deal in edge["runouts"]]
            if edge["child"] is not None:
                children.append(edge["child"])
            for child in children:
                require(child not in route, "reused child")
                route[child] = route[i] + [(i, a)]
                stack.append(child)
    require(len(route) == len(nodes), "unconnected decisions")
    out = dict(sha256=digest(quality), decisions=len(quality), supported=0, unsupported=0,
               rare=0, material=0, reversed=0, max_gain_error=0., max_path_error=0.)
    for key, info in quality.items():
        n = nodes[int(key)]
        actor = n["actor"]
        require(n.get("source_id", n["id"]) == info["source_id"] and n["board"] == info["board"]
                and actor == info["actor"], "river identity drift")
        parts = []
        for r, entry in zip(n["combos"], info["rows"], strict=True):
            if r["reach"] == 0:
                require(entry is None, "empty row exposes counterfactual EV")
                out["unsupported"] += 1
                continue
            h, path, *ev = entry
            require(h == r["combo"] and len(ev) == len(n["actions"]), "hand/action drift")
            p = math.prod(table[i][h]["strategy"][a] for i, a in route[n["id"]]
                          if nodes[i]["actor"] == actor)
            require(0 < path <= 1 and math.isclose(p, path, rel_tol=1e-9), "path drift")
            out["max_path_error"] = max(out["max_path_error"], abs(path-p))
            base = r["action_ev"]
            delta = [v-b for v, b in zip(ev, base, strict=True)]
            require(all(math.isfinite(d) and d >= -1e-8 for d in delta), "negative improvement")
            best = math.fsum(v*f for v, f in zip(ev, r["strategy"])) if r["locked"] else max(ev)
            parts.append(r["reach"] * (best - r["ev"]))
            out["supported"] += 1
            out["rare"] += int(path < 1e-4)
            out["material"] += int(max(delta) > .005 * n["pot"])
            # A strict change in the maximizing action, excluding numerical ties.
            out["reversed"] += int(all(b < max(base)-1e-8 or v < max(ev)-1e-8
                                       for b, v in zip(base, ev)))
        for side in ("oop", "ip"):
            g = info[side + "_gain"]
            require((math.isfinite(g) and g >= 0) if parts else g is None, "invalid local gain")
        if parts:
            error = abs(math.fsum(parts) - info[actor + "_gain"])
            require(error < 1e-8, "weighted actor gain drift")
            out["max_gain_error"] = max(out["max_gain_error"], error)
    return out


def verify(binary, folder, record, river_quality=False):
    row = record["entry"]
    result = dict(case=record["case"], entry=row, after=[], projections=[])
    identity = dict(entry=row["entry"], line=row["line"])
    require((folder / (row["entry"] + ".rrcp")).stat().st_size == row["bytes"], "wrong file size")
    seek_bytes = (folder / (row["entry"] + ".seek")).stat().st_size
    result["index_bytes"] = seek_bytes
    for runout in (["Ac"], ["Ac", "Kd"]):
        with local_server(binary, "--workstation", "--practice-library", str(folder), timeout=90) as conn:
            start = time.perf_counter()
            doc = api(conn, LIB + "/view", dict(**identity, runout=runout))
            seconds = elapsed(start)
            request, view, io = doc["request"], doc["result"], doc["io"]
            require(view["iterations"] == row["iterations"] and request["save_checkpoint"], "iteration drift")
            require(request["export_runout"] == view["export_runout"] == runout, "wrong card path")
            require(len(request["oop"]) == row["oop"] and len(request["ip"]) == row["ip"], "range drift")
            require(view["mean_gap_pct"] == row["mean_gap_pct"], "gap drift")
            require(io["archive_bytes"] == row["bytes"] and 0 < io["read_bytes"] < row["bytes"] // 10
                    and io["spans"] >= 3, "expected a selective read for the reference pack")
            nodes = view["nodes"]
            measured = dict(sha256=digest(nodes), nodes=len(nodes), combos=sum(len(n["combos"]) for n in nodes))
            require(measured == record["after"][len(runout)], "projection differs from validated full read")
            if river_quality:
                summary = check_rivers(view)
                if len(runout) == 2:
                    require(summary, "projected river is empty")
                    result["river_quality"] = summary
            flop = api(conn, LIB + "/flop", dict(**identity, runout=[]))
            start_nodes = flop["result"]["nodes"]
            start_measurement = dict(sha256=digest(start_nodes), nodes=len(start_nodes),
                                     combos=sum(len(n["combos"]) for n in start_nodes))
            require(start_measurement == record["after"][0], "flop mismatch")
            if not result["after"]:
                result["after"].append(start_measurement)
                result["flop_sha256"] = start_measurement["sha256"]
            result["after"].append(measured)
            require(flop["request"] == dict(request, export_runout=[]), "request drift")
            require(nodes[0]["combos"] == flop["result"]["nodes"][0]["combos"], "future card changed flop")
            result["projections"].append(dict(**measured, runout=runout, seconds=seconds, **io))
            print(record["case"], "/".join(runout), seconds, "s", io["read_bytes"], "/", row["bytes"],
                  "bytes", len(nodes), "nodes", flush=True)
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--binary", type=Path, required=True)
    parser.add_argument("--directory", type=Path, required=True)
    parser.add_argument("--reference", type=Path, default=Path("docs/benchmarks/practice-build-0380.json"))
    parser.add_argument("--report", type=Path)
    parser.add_argument("--only", action="append")
    parser.add_argument("--river-quality", action="store_true")
    args = parser.parse_args()
    ref = json.loads(args.reference.read_bytes())
    require(ref and set(args.only or ()) <= {r["case"] for r in ref}, "missing reference")
    result = []
    for record in ref:
        if not args.only or record["case"] in args.only:
            result.append(verify(args.binary, args.directory.resolve(strict=True), record, args.river_quality))
    if args.report:
        args.report.write_text(json.dumps(result, indent=2) + "\n", encoding="utf-8")
    print("PASS", len(result) * 2, "cold views, original flop + all action EVs, reach and policy cells")
    if args.river_quality:
        print("PASS river quality", {key: sum(r["river_quality"][key] for r in result)
                                    for key in ("decisions", "supported", "unsupported",
                                                "rare", "material", "reversed")})


if __name__ == "__main__":
    main()
