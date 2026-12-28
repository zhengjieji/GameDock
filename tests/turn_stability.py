#!/usr/bin/env python3
"""Compare two IP holdings on the same T98 DCFR continuation. MIT.

python -B tests/turn_stability.py --binary pokerlab.exe --checkpoint \
    19d5c420e1ca89c7d52a5e818631ed50.rrcp --report turn-stability.json

Open the saved 175-iteration solution once, then continue that same policy
on CUDA to cumulative iteration 350 and 650. This measures stability on one
betting line. A small root gap does not certify an individual decision.
"""
import argparse
import json
from math import fsum, isfinite
from pathlib import Path
from platform import machine, system
from time import monotonic, sleep

from street_integrity import api, local_server, require, sha


BOARD = ["Ts", "9h", "8d"]
HOLDINGS = ("KsKh", "AsKs")
FOCUS = ("5c", "7c", "2s", "6d")
PATH = [0, 1, 1, 0]
TARGETS = (175, 350, 650)
DECK = {r + s for r in "23456789TJQKA" for s in "cdhs"}
MIN_FREQUENCY, MAX_LOSS_FRACTION = .01, .005


def open_checkpoint(c, checkpoint):
    with checkpoint.open("rb") as stream:
        c.request("POST", "/api/jobs/checkpoint-open", stream,
                  {"Content-Type": "application/octet-stream", "Content-Length": str(checkpoint.stat().st_size)})
        reply = c.getresponse()
        raw = reply.read()
    require(reply.status == 202, f"checkpoint-open HTTP {reply.status}: {raw[:250]!r}")
    task = json.loads(raw)
    q = task["request"]
    require(task["opened_at"] == TARGETS[0] and q["board"] == BOARD and q["pot"] == 181
            and q["algorithm"] == "dcfr" and not q["export_runout"], "expected saved 175-iteration T98 flop")
    return task


def wait(c, job, target, previous):
    end = monotonic() + 150
    while True:
        state = api(c, job + "?summary=true")
        if state["status"] == "done":
            break
        require(state["status"] in ("queued", "running"), f"iteration {target}: {state.get('error')}")
        require(monotonic() < end, f"timeout at iteration {target}")
        sleep(.2)
    root = api(c, job)["result"]
    require(root["iterations"] == target and root["algorithm"] == "dcfr", "wrong solve budget")
    if previous:
        gpu = root["gpu"]
        require(root["backend"] == "cuda" and gpu and gpu["device"] and gpu["precision"] == "f64"
                and gpu["iterations"] == target - previous, "expected a real f64 CUDA continuation")
    return root


def verify_projection(c, job, nodes):
    """Check each named example against the ordinary single-turn export."""
    for card in FOCUS:
        view = api(c, job + "/view", dict(runout=[card]))["result"]
        line = view["nodes"]
        node = line[0]
        for index, label in zip(PATH, ("Check", "Bet 60", "Call 60", "Check"), strict=True):
            action = node["actions"][index]
            require(action["label"] == label, "unexpected betting path")
            child = action["child"]
            if child is None:
                edge, = action["runouts"]
                require(edge["card"] == card, "unexpected turn")
                child = edge["child"]
            node = line[child]
        require(all(node[k] == nodes[card][k] for k in ("source_id", "actor", "board", "pot", "combos")),
                f"{card}: sweep differs from /view")
        require(view["turn_quality"][str(node["id"])] == nodes[card]["response"],
                f"{card}: sweep response differs from /view")


def holding(node, combo):
    h, = (r for r in node["combos"] if r["combo"] == combo)
    p, ev = h["strategy"], h["action_ev"]
    require(h["reach"] > 0 and not h["locked"] and len(p) == len(ev) == 2
            and all(isfinite(v) for v in ev) and all(0 <= v <= 1 + 1e-12 for v in p)
            and abs(fsum(p) - 1) < 1e-10 and abs(fsum(a * b for a, b in zip(p, ev)) - h["ev"]) < 1e-8,
            f"invalid or unreachable {combo} on {node['board']}")
    return h


def evaluate(combo, flop, nodes):
    ip = holding(flop, combo)
    cards = DECK.difference(BOARD, (combo[:2], combo[2:]))
    require(len(cards) == 47, "invalid hero cards")
    spots, conflicts = {}, []
    for draw in sorted(cards):
        n = nodes[draw]
        h = holding(n, combo)
        check, bet = h["action_ev"]
        # Compare action EVs on identical terms. IP has invested 60 on
        # the flop, so the trainer's current EV adds 60 to both actions.
        if any(p >= MIN_FREQUENCY and max(check, bet) - v > MAX_LOSS_FRACTION * n["pot"]
               for p, v in zip(h["strategy"], h["action_ev"], strict=True)):
            conflicts.append(draw)
        info = n["response"]
        hand, own, best_check, best_bet = info["rows"][n["combos"].index(h)]
        require(hand == combo and abs(own - ip["strategy"][1]) < 1e-12, "wrong prior action share")
        require(best_check >= check and best_bet >= bet, "a best response cannot lose value")
        local = (info["oop_gain"] + info["ip_gain"]) / (2 * n["pot"])
        shift = max(best_check - check, best_bet - bet) / n["pot"]
        limit = MAX_LOSS_FRACTION + 1e-12
        margin = max(check - best_bet, bet - best_check)
        # Test both extremes for each action, independent of which
        # alternative the player ultimately chooses in practice.
        crosses = any(low <= limit * n["pot"] < high for low, high in
                      ((check - best_bet, best_check - bet), (bet - best_check, best_bet - check)))
        reasons = [k for k, v in (("mix", draw in conflicts), ("prior", own < .01),
                   ("local", local > limit), ("boundary", crosses),
                   ("continuation", shift > limit and margin <= limit * n["pot"])) if v]
        spots[draw] = dict(check=check + 60, bet=bet + 60, delta=bet - check,
                           after_check=best_check + 60, after_bet=best_bet + 60,
                           flip=(bet - check) * (best_bet - best_check) < 0,
                           local_pct=100 * local, max_shift_pct=100 * shift, cautions=reasons,
                           lower_lead=margin, grading_line_crossed=crosses,
                           check_share=h["strategy"][0], bet_share=h["strategy"][1],
                           reach=h["reach"], source_id=n["source_id"])
    return dict(flop_bet_share=ip["strategy"][1], flop_check_share=ip["strategy"][0],
                flop_check_minus_bet=ip["action_ev"][0] - ip["action_ev"][1],
                conflict_count=len(conflicts), disagreements=conflicts, turns=len(spots),
                flips=[d for d, spot in spots.items() if spot["flip"]],
                comparison_only=sum(bool(s["cautions"]) for s in spots.values()), spot=spots)


def measure(c, job, root):
    flop = root["nodes"][root["nodes"][0]["actions"][0]["child"]]
    require(flop["actor"] == "ip" and flop["board"] == BOARD and
            [a["label"] for a in flop["actions"]] == ["Check", "Bet 60"], "wrong flop decision")
    result = api(c, job + "/sweep", dict(runout=[], path=PATH))["result"]
    require(all(result[k] == root[k] for k in ("iterations", "oop_ev", "ip_ev")) and
            result["path"] == PATH and result["export_runout"] == [], "wrong sweep")
    nodes = {n["board"][-1]: n for n in result["nodes"]}
    require(len(result["nodes"]) == 49 and set(nodes) == DECK.difference(BOARD), "missing turns")
    for draw, n in nodes.items():
        require(n["board"] == BOARD + [draw] and n["actor"] == "ip" and n["pot"] == 301
                and [a["label"] for a in n["actions"]] == ["Check", "Bet 151"], "wrong turn decision")
    verify_projection(c, job, nodes)
    return {combo: evaluate(combo, flop, nodes) for combo in HOLDINGS}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for flag in ("binary", "checkpoint", "report"):
        parser.add_argument("--" + flag, type=Path, required=True)
    args = parser.parse_args()
    binary, checkpoint = args.binary.resolve(strict=True), args.checkpoint.resolve(strict=True)
    require(args.report.resolve() not in (binary, checkpoint), "keep report separate from inputs")
    report = dict(exe_sha256=sha(binary), checkpoint=checkpoint.name, checkpoint_sha256=sha(checkpoint),
                  system=system(), architecture=machine(), board=BOARD, path=PATH, focus=FOCUS,
                  actor="ip", flop_bet=60, turn_pot=301, turn_bet=151, ev_basis="current",
                  min_frequency=MIN_FREQUENCY, max_loss_fraction=MAX_LOSS_FRACTION, runs=[])
    with local_server(binary, "--workstation", "--no-preflop-library", timeout=120) as c:
        start = monotonic()
        task = open_checkpoint(c, checkpoint)
        job, previous = "/api/jobs/" + task["id"], 0
        for target in TARGETS:
            if previous:
                patch = dict(iterations=target, backend="cuda")
                if previous == TARGETS[0]:
                    patch["target_gap"] = 0
                job = "/api/jobs/" + api(c, job + "/resume", patch)["id"]
            root = wait(c, job, target, previous)
            hands = measure(c, job, root)
            run = dict(iterations=target, gap_pct=50 * root["gap"] / 181, backend=root["backend"],
                       gpu=root["gpu"], seconds_elapsed=round(monotonic() - start, 3), hands=hands)
            report["runs"].append(run)
            for combo, h in hands.items():
                print(target, combo, "flop bet", f"{h['flop_bet_share']:.6%}",
                      "conflicts", h["conflict_count"], "/ 47", "compare", h["comparison_only"],
                      "flips", len(h["flips"]), "turn bet minus check, bet share",
                      *(f"{d} {h['spot'][d]['delta']:+.4f} {h['spot'][d]['bet_share']:.4%}" for d in FOCUS),
                      flush=True)
            previous = target
    args.report.write_text(json.dumps(report, indent=2, allow_nan=False) + "\n", encoding="utf-8")


if __name__ == "__main__":
    main()
