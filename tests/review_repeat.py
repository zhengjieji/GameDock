"""Repeat the archived four-way decision on eight new RNG streams, locally."""
import argparse
from collections import Counter
import hashlib
import http.client
from itertools import combinations
import json
import math
import os
from pathlib import Path
import statistics
import subprocess
from urllib.parse import urlsplit

ROOT = Path(__file__).resolve().parents[1]
TARGETS = {"raise55": ("raise_to", 55), "raise49": ("raise_to", 49),
           "call": ("call", 0), "fold": ("fold", 0)}
PAIRS = list(combinations(TARGETS, 2))


def require(ok, reason):
    if not ok:
        raise ValueError(reason)


def prefix(frames, index):
    start, current = frames[0], frames[index]
    q = {k: start[k] for k in ("button", "sb", "bb", "ante", "rake_bps", "rake_cap")}
    history = []
    for frame in frames[1:index + 1]:
        for e in frame["events"]:
            if e["kind"] in ("bet", "raise", "check", "call", "fold"):
                raise_to = e["kind"] in ("bet", "raise")
                history.append(dict(seat=e["seat"], street=e["street"],
                                    action="raise_to" if raise_to else e["kind"],
                                    to=e["to"] if raise_to else 0))
    viewer = current["actor"]
    return dict(q, stacks=[s["stack"] + s["paid"] for s in start["seats"]],
                viewer=viewer, hole=current["seats"][viewer]["cards"],
                board=current["board"], history=history)


def public_position(frame):
    state = {k: frame[k] for k in ("actor", "street", "pot", "legal", "board")}
    state["seats"] = [{k: s[k] for k in ("stack", "bet", "paid", "state")} for s in frame["seats"]]
    return state


def extract(result, frame):
    require(result["review_ready"] and result["range_model"] == "conditioned_v2"
            and result["range_basis"] == "public_actions", "Expected fitted review")
    require(result["position"] == public_position(frame), "Unexpected position")
    rows = result["actions"]
    ids = {(r["action"], r["to"]): i for i, r in enumerate(rows)}
    require(len(ids) == len(rows), "Duplicate action")
    selected = {key: ids[action] for key, action in TARGETS.items()}
    ev = {k: rows[i]["ev"] for k, i in selected.items()}
    pairs = {}
    for x, y in PAIRS:
        i, j = selected[x], selected[y]
        se = rows[i]["difference_se"][j]
        require(se == rows[j]["difference_se"][i] and se >= 0, "Asymmetric pair")
        pairs[x + "_minus_" + y] = dict(delta=ev[x] - ev[y], paired_se=se)
    order = ["=".join(k for k, v in ev.items() if v == value)
             for value in sorted(set(ev.values()), reverse=True)]
    return dict(seed=result["seed"], samples=result["samples"], stop_reason=result["stop_reason"],
                order=order, ev=ev, pairs=pairs)


def measure(binary, query, seeds, frame):
    env = {k: v for k, v in os.environ.items() if not k.startswith("POKERLAB_")}
    proc = subprocess.Popen([str(binary), "--bind", "127.0.0.1:0"], env=env,
                            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
                            stdout=subprocess.PIPE, text=True)
    trials = []
    try:
        url = urlsplit(proc.stdout.readline().split()[1])
        require(url.hostname == "127.0.0.1" and url.port, "Expected loopback server")
        for seed in seeds:
            conn = http.client.HTTPConnection("127.0.0.1", url.port, timeout=5)
            try:
                conn.request("POST", "/api/study/review", json.dumps(dict(query, seed=seed)),
                             {"Content-Type": "application/json"})
                response = conn.getresponse()
                require(response.status == 200, str(response.status))
                trial = extract(json.load(response), frame)
                require(trial["seed"] == seed and trial["samples"] == query["max_samples"]
                        and trial["stop_reason"] == "samples", "Incomplete fixed-count run")
                trials.append(trial)
            finally:
                conn.close()
    finally:
        proc.terminate()
        proc.wait(timeout=5)
        proc.stdout.close()
    return trials


def summarize(trials, reference):
    n = len(trials)
    pairs = {}
    for key, ref in reference["pairs"].items():
        draws = [r["pairs"][key] for r in trials]
        means = [v["delta"] for v in draws]
        rms = math.sqrt(statistics.mean(v["paired_se"] ** 2 for v in draws))
        sd = statistics.stdev(means)
        mean = statistics.mean(means)
        gap_se = math.hypot(ref["paired_se"], rms / math.sqrt(n))
        pairs[key] = dict(mean_delta=mean, between_seed_sd=sd, rms_paired_se=rms,
                          sd_over_rms=sd / rms if rms else None,
                          mean_se_from_pairs=rms / math.sqrt(n),
                          mean_se_from_repeats=sd / math.sqrt(n),
                          reference_gap_in_se=(mean - ref["delta"]) / gap_se if gap_se else None,
                          positive=sum(d > 0 for d in means), tied=means.count(0))
    return dict(order_counts=dict(Counter(" > ".join(r["order"]) for r in trials)),
                mean_ev={k: statistics.mean(r["ev"][k] for r in trials) for k in TARGETS},
                pairs=pairs)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, help="Write JSON here instead of stdout")
    args = parser.parse_args()
    binary = Path(os.environ["POKERLAB_BIN"]).resolve()
    archive = json.loads((ROOT / "docs/benchmarks/review-0130.json").read_text(encoding="utf-8"))
    frames = json.loads((ROOT / "docs/examples/multiway.json").read_text(encoding="utf-8"))["replay"]
    frame = frames[7]
    example = archive["example"]
    q = example["q"]
    request = dict(prefix(frames, 7), include_to=[49, 55], seed=q["seed"],
                   budget_ms=q["budget_ms"], max_samples=2000)
    require(request == q and frames[8]["events"][0]["to"] == 49, "Example mismatch")
    ref = extract(example["result"], frame)
    require(ref["seed"] == request.pop("seed"), "Archived seed mismatch")
    # Fixed, distinct streams. The archived example is a reference only.
    seeds = [0x512C87A1 + i * 104729 for i in range(8)]
    require(ref["seed"] not in seeds, "Repeated reference seed")
    request["budget_ms"] = 2000
    trials = measure(binary, request, seeds, frame)
    digest = hashlib.sha256(binary.read_bytes()).hexdigest()
    report = dict(binary_sha256=digest, same_binary=digest == archive["binary_sha256"],
                  source="docs/examples/multiway.json", frame_index=7, request=request,
                  units="chips from decision", reference=ref, trials=trials,
                  summary=summarize(trials, ref),
                  interpretation="Compare between-seed SD with RMS of per-run paired errors. "
                                 "Eight repeats probe sampling variation, not model accuracy.")
    data = json.dumps(report, ensure_ascii=False, indent=2, allow_nan=False)
    if args.output:
        args.output.write_text(data + "\n", encoding="utf-8")
    else:
        print(data)


if __name__ == "__main__":
    main()
