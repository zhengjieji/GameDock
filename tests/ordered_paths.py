"""MIT. Ordered turn/river acceptance gate for a PokerLab binary.

Usage: python -B ordered_paths.py OUTPUT.json
Override the executable with POKERLAB_BIN. Requires a working CUDA driver.
"""
import argparse
import hashlib
import itertools
import json
import math
import os
from pathlib import Path
import platform
import sys

sys.dont_write_bytecode = True
from checkpoints import Checkpoints
from acceptance import rank5

CONTRACT = Path(__file__).resolve().parents[1] / "apps/arena-server/openapi.json"
VERSION = json.loads(CONTRACT.read_text(encoding="utf-8"))["info"]["version"]
FLOP = ["Ac", "Ah", "2s"]
OOP, IP = "AsAd", "3c4c"
ORDERS = [("2c", "5c"), ("5c", "2c")]
START, END = 3, 9
BASE = dict(board=FLOP, oop=[OOP], ip=[IP], pot=100, stack=50,
            bets=[50], algorithm="cfr_plus", root_only=False,
            threads=2, collect_curve=True)
TOL = 1e-7


def require(ok, message):
    if not ok:
        raise AssertionError(message)


def routes(result):
    """Follow exported check/check edges, independent of numeric node or suit ordering."""
    tree = result["nodes"]
    require(len(tree) == result["node_count"] == 4 * (1 + 45 + 45 * 44),
            "unexpected size of the single-pair all-in tree")
    for index, node in enumerate(tree):
        require(node["id"] == index, "unexpected or duplicate node id")
    chosen = []
    for order in ORDERS:
        path = [0]
        board = FLOP.copy()
        for card in order:
            oop = tree[path[-1]]
            ip = tree[oop["actions"][0]["child"]]
            require(oop["actor"] == "oop" and ip["actor"] == "ip"
                    and oop["board"] == ip["board"] == board
                    and oop["actions"][0]["label"] == ip["actions"][0]["label"] == "Check",
                    "invalid check/check transition")
            draws = ip["actions"][0]["runouts"]
            require(len(draws) == len({x["card"] for x in draws}) == 48 - len(board),
                    "missing or repeated public draw")
            [dest] = [x["child"] for x in draws if x["card"] == card]
            board.append(card)
            require(tree[dest]["board"] == board, "export lost order")
            path.extend([ip["id"], dest])
        root = tree[path[-1]]
        require([a["label"] for a in root["actions"]] == ["Check", "All-in 50"],
                "river action order changed")
        replies = [edge["child"] for edge in root["actions"]]
        for child, labels in zip(replies, (["Check", "All-in 50"], ["Fold", "Call 50"])):
            reply = tree[child]
            require(reply["board"] == board and reply["actor"] == "ip"
                    and [a["label"] for a in reply["actions"]] == labels,
                    "unexpected IP reply")
        chosen.append(dict(board=board, path=path, ip_replies=replies))
    a, b = chosen
    require(set(a["board"]) == set(b["board"]) and a["board"] != b["board"],
            "test paths did not transpose")
    require(set(a["path"][2:] + a["ip_replies"]).isdisjoint(b["path"][2:] + b["ip_replies"]),
            "reused decision nodes across paths")
    return chosen


def constraints(paths):
    # IP has a straight flush on the shared board. Fix IP to check behind
    # or call a shove. OOP's check and shove must be worth 0 and -50 chips.
    # Ancestors remain trainable. Their first iteration supplies positive reach.
    locks = []
    for j, path in enumerate(paths):
        locks.append(dict(node=path["path"][-1], combo=OOP, strategy=[1-j, j]))
        for node, strategy in zip(path["ip_replies"], ([1, 0], [0, 1])):
            locks.append(dict(node=node, combo=IP, strategy=strategy))
    return locks


def validate(api, job_id, state, cfg, paths, offset):
    r = state["result"]
    backend = cfg["backend"]
    total = cfg["iterations"]
    require(state["source"] == r["backend"] == backend, "wrong backend or cached result")
    require(state["resumed_from"] == offset and state["checkpoint_ready"]
            and state["current"] == state["checkpoint_iteration"] == r["iterations"] == total,
            "resume or checkpoint iteration mismatch")
    if backend == "cuda":
        require(r["gpu"]["iterations"] == total - offset, "CUDA did not execute requested steps")
    require(abs(r["oop_ev"] + r["ip_ev"] - BASE["pot"]) < TOL, "chip conservation")
    require(routes(r) == paths, "public path or node ids changed")
    locks = {item["node"]: item for item in cfg["locks"]}
    actual = {n["id"]: (c["combo"], c["strategy"]) for n in r["nodes"]
              for c in n["combos"] if c["locked"]}
    require(len(locks) == r["lock_count"] == 6
            and actual == {n: (v["combo"], v["strategy"]) for n, v in locks.items()},
            "a lock leaked, vanished or changed strategy")
    rows = []
    for j, path in enumerate(paths):
        n = path["path"][-1]
        node = r["nodes"][n]
        [row] = node["combos"]
        require(row["reach"] > 0 and row["combo"] == OOP and row["strategy"] == [1-j, j],
                "unreached or mislocked river combo")
        require(len(row["action_ev"]) == 2 and abs(row["action_ev"][0]) < TOL
                and abs(row["action_ev"][1] + 50) < TOL and abs(row["ev"] + j * 50) < TOL,
                f"expected river check 0 and shove -50, found {row}")
        # The strategy lookup must also distinguish the two ordered boards.
        request = dict(node=n, combo=OOP, board=path["board"])
        endpoint = f"/{job_id}/strategy"
        reply = api.api(endpoint, request)
        require(reply["version"] == VERSION and reply["board"] == path["board"]
                and reply["row"] == row and api.api(f"/{job_id}/nodes/{n}") == node,
                "node and strategy endpoints disagree")
        api.api(endpoint, dict(request, board=paths[1-j]["board"]), status=409)
        rows.append(dict(node=n, **row))
    return dict(iterations=total, source=state["source"], resumed_from=offset,
                device=(r.get("gpu") or {}).get("device"), oop_ev=r["oop_ev"],
                ip_ev=r["ip_ev"], gap=r["gap"], river_rows=rows)


def compare(cpu, gpu):
    """Compare full exported profiles, including unreachable rows and all chance edges."""
    largest = dict(strategy=0., action_ev=0., ev=0., reach=0., root=0.)
    def compare_value(name, a, b):
        if a is None or b is None:
            require(a is b, f"null mismatch for {name}")
            return
        delta = abs(a - b)
        require(math.isfinite(delta) and delta <= TOL, f"{name} mismatch {a} vs {b}")
        largest[name] = max(largest[name], delta)
    for key in ("oop_ev", "ip_ev", "gap"):
        compare_value("root", cpu[key], gpu[key])
    for a, b in zip(cpu["nodes"], gpu["nodes"], strict=True):
        for key in ("id", "actor", "board", "actions", "pot"):
            require(a[key] == b[key], f"tree mismatch at {a['id']}")
        for x, y in zip(a["combos"], b["combos"], strict=True):
            require(x["combo"] == y["combo"] and x["locked"] == y["locked"], "row mismatch")
            for key in ("strategy", "action_ev"):
                for p, q in zip(x[key], y[key], strict=True):
                    compare_value(key, p, q)
            for key in ("ev", "reach"):
                compare_value(key, x[key], y[key])
    return largest


def run(binary):
    os.environ["POKERLAB_BIN"] = str(binary)
    api = Checkpoints()
    report = dict(version=VERSION, platform=platform.system(),
                  executable_sha256=hashlib.sha256(binary.read_bytes()).hexdigest(),
                  tolerance=TOL, backends={})
    for order in ORDERS:
        def rank(combo):
            cards = FLOP + list(order) + [combo[:2], combo[2:]]
            return max(rank5(row) for row in itertools.combinations(cards, 5))
        require(rank(OOP)[0] == 7 and rank(IP)[0] == 8, "independent rank check failed")
    # Each Checkpoints.server() creates a separate process bound to an
    # OS-assigned 127.0.0.1 port with a temporary working directory and no cache.
    saved = {}
    with api.server():
        seed = api.wait(api.submit(dict(BASE, backend="cpu", iterations=1)))["result"]
        paths = routes(seed)
        report.update(paths=paths, nodes=seed["node_count"])
        del seed
        cfg = dict(BASE, locks=constraints(paths))
        report["config"] = cfg
        for backend in ("cpu", "cuda"):
            initial = dict(cfg, backend=backend, iterations=START)
            job_id = api.submit(dict(initial, save_checkpoint=True))
            state = api.wait(job_id)
            observed = validate(api, job_id, state, initial, paths, 0)
            data = api.api(f"/{job_id}/checkpoint")
            require(data.startswith(b"RRCP") and len(data) == state["checkpoint_bytes"],
                    "missing checkpoint")
            saved[backend] = (initial, data)
            report["backends"][backend] = dict(before=observed, checkpoint_bytes=len(data))
            del state
    profiles = {}
    with api.server():
        for backend, (initial, data) in saved.items():
            info = api.api("/checkpoint-info", data)
            require(info["iterations"] == START and info["request"] == initial, "metadata mismatch")
            target = dict(initial, iterations=END)
            resume = api.api(f"/resume?iterations={END}", data, status=202)
            require(resume["request"] == target and resume["resumed_from"] == START,
                    "bad resumption request")
            jid = resume["id"]
            recovered = api.wait(jid)
            record = report["backends"][backend]
            record["resumed"] = validate(api, jid, recovered, target, paths, START)
            jid = api.submit(dict(target, save_checkpoint=True))
            fresh = api.wait(jid)
            record["continuous"] = validate(api, jid, fresh, target, paths, 0)
            # Hardware timing/counters describe different amounts of work.
            for state in (fresh, recovered):
                state["result"].pop("gpu", None)
            require(fresh["result"] == recovered["result"], "resumed result differs from continuous")
            record["exact_resume_except_device_metrics"] = True
            profiles[backend] = fresh["result"]
            del fresh, recovered
    report["cpu_cuda_max_abs_delta"] = compare(profiles["cpu"], profiles["cuda"])
    report["wrong_board_rejected_409"] = True
    report["passed"] = True
    return report


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    default = Path(__file__).resolve().parents[1] / 'target/release' / ('pokerlab.exe' if os.name == 'nt' else 'pokerlab')
    exe = Path(os.environ.get("POKERLAB_BIN", default)).resolve(strict=True)
    result = run(exe)
    args.output.write_text(json.dumps(result, indent=2, allow_nan=False) + "\n", encoding="utf-8")
    print(result["platform"], result["nodes"], result["cpu_cuda_max_abs_delta"])
