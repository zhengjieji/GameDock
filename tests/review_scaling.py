"""Compare completed samples and exact review payloads on local binaries.

    python -B tests/review_scaling.py --before OLD --output base.json
    python -B tests/review_scaling.py --before OLD --reuse-before base.json --after NEW --output pair.json
    python -B tests/review_scaling.py --verify pair.json

The timed workload and the matched-prefix experiment are separate. The latter
never replaces a deadline, retries a shorter prefix or counts as a full solve.
"""
import argparse
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
import hashlib
import http.client
import json
import math
import os
from pathlib import Path
import statistics
import subprocess
import tempfile
from threading import Barrier, Timer
from time import perf_counter_ns
from urllib.parse import urlsplit

from review_explanation import ROOT, check, check_ranges, check_responses, index


ARCHIVE = ROOT / "docs/benchmarks/review-0140.json"
SOURCE = "docs/benchmarks/review-0140.json decisions[2].q"
QUERY_HASH = "6454724ba1cc42072110128eca8d993d458b23950c556becdb12dbe3db947f7f"
STREETS = {0: "preflop", 3: "flop", 4: "turn", 5: "river"}
MODES = ("serial", "concurrent")


def digest(data):
    return hashlib.sha256(json.dumps(data, sort_keys=True, separators=(",", ":"),
                                     allow_nan=False).encode()).hexdigest()


def fingerprint(binary):
    return hashlib.sha256(binary.read_bytes()).hexdigest()


def archived():
    case = json.loads(ARCHIVE.read_bytes())["decisions"][2]
    check(digest(case["q"]) == QUERY_HASH, "archived workload changed")
    return case


def move(seat, action, to=0, street="preflop"):
    return dict(seat=seat, street=street, action=action, to=to)


def panel():
    # Reconstruct the public lines of review_api.test_real_rooms_two_through_nine_all_streets.
    # BTN is seat 0. Deal only the acting seat's known cards in each request.
    for n in range(2, 10):
        history = []
        for k, (length, street) in enumerate(STREETS.items()):
            first = (0 if n == 2 else 3 % n) if not k else 1
            yield f"{n}-{street}", dict(
                stacks=[183 + 11*i for i in range(n)], button=0, sb=3, bb=7, ante=2,
                rake_bps=450, rake_cap=9, viewer=first, hole=["Ad", "Kh"] if k else ["Th", "6h"],
                board=["9s", "5h", "Js", "6d", "7c"][:length], history=list(history),
                include_to=[[19, 31], [11, 23], [13, 27], [23, 39]][k],
                explain=(n+k) % 2 == 0, seed=673182000 + 10*n + k, budget_ms=2000, max_samples=128)
            price = [19, 11, 0, 23][k]
            for j in range(n):
                seat = (first+j) % n
                action = "check" if not price else "call" if j else "raise_to"
                history.append(move(seat, action, 0 if j else price, street))

    # Three independently checkable edge cases from tests/review_api.py.
    q = dict(button=0, sb=2, bb=5, ante=0, rake_bps=500, rake_cap=6,
             budget_ms=2000, max_samples=128, explain=True, include_to=[])
    line = [move(0, "all_in"), move(1, "call"), move(2, "call")]
    line += [move(i, "check", street=s) for s in ("flop", "turn") for i in (1, 2)]
    yield "royal-side", dict(q, stacks=[20, 60, 100], viewer=2, hole=["As", "Ks"],
                             board=["Qs", "Js", "Ts", "2h", "3c"], seed=673182101,
                             history=line + [move(1, "raise_to", 40, "river")])
    line = [move(0, "call"), move(1, "check")]
    line += [move(i, "check", street=s) for s in ("flop", "turn") for i in (1, 0)]
    yield "odd-refund", dict(q, stacks=[100, 30], viewer=1, hole=["2h", "3c"],
                             board=["As", "Ks", "Qs", "Js", "Ts"], seed=673182102,
                             history=line + [move(1, "check", street="river"), move(0, "all_in", street="river")])
    yield "short-reraise", dict(q, stacks=[13, 21, 42, 131], sb=3, bb=7, ante=2,
                                rake_bps=450, rake_cap=9, viewer=3, hole=["Ad", "Kh"],
                                board=["9s", "5h", "Js"], seed=673182103,
                                history=[move(3, "raise_to", 19), move(0, "call"), move(1, "call"),
                                         move(2, "call"), move(2, "check", street="flop"),
                                         move(3, "raise_to", 14, "flop"), move(2, "all_in", street="flop")])


@contextmanager
def server(binary):
    with tempfile.TemporaryDirectory() as work, subprocess.Popen(
            [str(binary.resolve()), "--bind", "127.0.0.1:0"], cwd=work, stdout=subprocess.PIPE,
            text=True, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
            env={k: v for k, v in os.environ.items() if not k.startswith("POKERLAB_")}) as child:
        guard = Timer(15, child.kill)
        guard.daemon = True
        guard.start()
        try:
            url = urlsplit(child.stdout.readline().split()[1])
            guard.cancel()
            check(url.hostname == "127.0.0.1" and url.port, "loopback only")
            yield url.port
        finally:
            guard.cancel()
            child.terminate()


def request(port, q, origin, gate=None):
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=12)
    payload = json.dumps(q)
    try:
        if gate:
            gate.wait(timeout=5)
        start = perf_counter_ns()
        conn.request("POST", "/api/study/review", payload, {"Content-Type": "application/json"})
        response = conn.getresponse()
        body = response.read()
        end = perf_counter_ns()
        return dict(start_ms=(start-origin)/1e6, http_ms=(end-start)/1e6, http_status=response.status), body
    finally:
        conn.close()


def audit(tag, q, r):
    n = r["samples"]
    check(r["method"] == "paired_rollout" and r["seed"] == q["seed"], "wrong model or seed")
    pos = r["position"]
    check(pos["actor"] == q["viewer"] and pos["board"] == q["board"] and
          pos["street"] == STREETS[len(q["board"])] and len(pos["seats"]) == len(q["stacks"]),
          "wrong position")
    if tag in MODES:
        check(pos == archived()["result"]["position"], "four-way position drift")
    for seat, stack in zip(pos["seats"], q["stacks"], strict=True):
        check(seat["stack"] + seat["paid"] == stack, "mismatched stack")
    check(sum(s["paid"] for s in pos["seats"]) == pos["pot"], "mismatched pot")
    if not r["review_ready"]:
        check(not r["actions"] and "explanation" not in r, "published incomplete estimates")
        return
    check(n >= 8 and r["review_status"] == "ready" and r["range_model"] == "conditioned_v2",
          "unexpected review status")
    ids = index(r)
    check(len(ids) >= 2 and all(("raise_to", v) in ids for v in q["include_to"]), "lost an action")
    for i, row in enumerate(r["actions"]):
        check(row["se"] >= 0 and len(row["difference_se"]) == len(row["difference_loo"]) == len(ids),
              "invalid paired matrix")
        for j, other in enumerate(r["actions"]):
            lo, hi = row["difference_loo"][j]
            check(row["difference_se"][j] == other["difference_se"][i] >= 0 and
                  [-hi, -lo] == other["difference_loo"][i] and lo-1e-7 <= row["ev"]-other["ev"] <= hi+1e-7,
                  "asymmetric difference or invalid deletion interval")
    check(("explanation" in r) == q["explain"], "explanation coverage mismatch")
    if q["explain"]:
        check_ranges(q, r)
        check_responses(r)
    if tag in ("royal-side", "odd-refund"):
        call = r["actions"][ids[("call", 0)]]
        # Side pots: 60+80-6 rake-40 call. Split: 29 after rake-25 call.
        check(call["ev"] == (94 if tag == "royal-side" else 4) and call["se"] == 0, "wrong exact EV")
    if tag == "short-reraise":
        check(set(ids) == {("fold", 0), ("call", 0)} and pos["legal"]["call_add"] == 7,
              "short all-in reopened betting")


def observe(tag, q, result):
    entry, body = result
    if entry["http_status"] != 200:
        return dict(entry, error_sha256=hashlib.sha256(body).hexdigest())
    r = json.loads(body)
    audit(tag, q, r)
    # Hash exact JSON values, retaining every field and list order. The
    # separate stop reason makes deadline vs fixed-prefix replay explicit.
    elapsed = r.pop("elapsed_ms")
    whole = digest(r)
    reason = r.pop("stop_reason")
    fields = {k: digest(v) for k, v in r.items() if k not in
              ("method", "review_ready", "review_status", "range_model", "range_basis",
               "samples", "seed", "explanation")}
    for k, v in r.get("explanation", {}).items():
        fields["explanation." + k] = digest(v)
    labels = {k: r[k] for k in ("method", "review_ready", "review_status", "range_model",
                                 "range_basis", "samples", "seed")}
    return dict(entry, **labels, elapsed_ms=elapsed, stop_reason=reason,
                non_time_sha256=whole, prefix_sha256=digest(r), fields=fields)


def measure(binary):
    build = fingerprint(binary)
    heavy = archived()["q"]
    runs = {}
    for mode in MODES:
        with server(binary) as port:
            origin = perf_counter_ns()
            if mode == "serial":
                raw = [request(port, heavy, origin) for _ in range(3)]
            else:
                gate = Barrier(3)
                with ThreadPoolExecutor(max_workers=3) as pool:
                    jobs = [pool.submit(request, port, heavy, origin, gate) for _ in range(3)]
                    raw = [job.result() for job in jobs]
        # No JSON decoding, validation or fingerprinting in the timed window.
        runs[mode] = [observe(mode, heavy, r) for r in raw]
        print(binary.name, mode, [(r["http_status"], r.get("samples"), r.get("stop_reason"))
                                  for r in runs[mode]], flush=True)
    with server(binary) as port:
        cases = {k: observe(k, q, request(port, q, perf_counter_ns())) for k, q in panel()}
    check(build == fingerprint(binary), "binary changed during measurement")
    return dict(binary_sha256=build, runs=runs, cases=cases)


def rows(run):
    heavy = archived()["q"]
    check(set(run["runs"]) == set(MODES) and set(run["cases"]) == set(dict(panel())), "partial panel")
    for mode in MODES:
        check(len(run["runs"][mode]) == 3, "missing measured request")
        for i, response in enumerate(run["runs"][mode], 1):
            yield f"{mode}/{i}", (mode, heavy, response)
    for tag, q in panel():
        yield tag, (tag, q, run["cases"][tag])


def ready(row):
    return row["http_status"] == 200 and row["review_ready"]


def full(row):
    return ready(row) and row["stop_reason"] == "samples"


def validate(q, row):
    check(row["http_ms"] > 0 and row["start_ms"] >= 0 and 100 <= row["http_status"] <= 599, "HTTP data")
    if row["http_status"] != 200:
        check(len(bytes.fromhex(row["error_sha256"])) == 32, "missing HTTP error digest")
        return
    n = row["samples"]
    check(type(n) is int and 0 <= n <= q["max_samples"] and row["elapsed_ms"] >= 0 and
          row["seed"] == q["seed"] and row["method"] == "paired_rollout", "invalid samples or seed")
    check(row["stop_reason"] == ("samples" if n == q["max_samples"] else "deadline"), "wrong stop reason")
    check(type(row["review_ready"]) is bool and row["review_ready"] == (row["review_status"] == "ready"),
          "wrong readiness flag")
    required = {"actions", "position"}
    if ready(row):
        check(n >= 8 and row["range_model"] == "conditioned_v2", "unexpected evaluator")
        if q["explain"]:
            required.update({"explanation.ranges", "explanation.range_method", "explanation.responses"})
    check(required <= row["fields"].keys(), "missing evidence")
    for s in [row["non_time_sha256"], row["prefix_sha256"], *row["fields"].values()]:
        check(len(s) == 64 and len(bytes.fromhex(s)) == 32, "bad result digest")


def summarize(run):
    check(len(bytes.fromhex(run["binary_sha256"])) == 32, "missing binary digest")
    seen = {}
    for _, (tag, q, r) in rows(run):
        validate(q, r)
        if tag in MODES and ready(r):
            first = seen.setdefault(r["samples"], r["non_time_sha256"])
            check(first == r["non_time_sha256"], "identical samples changed across loads")
    result = {}
    for mode in MODES:
        batch = run["runs"][mode]
        starts = [r["start_ms"] for r in batch]
        ends = [r["start_ms"]+r["http_ms"] for r in batch]
        overlap = max(0, min(ends)-max(starts))
        if mode == "serial":
            check(all(end <= start + 1e-6 for end, start in zip(ends, starts[1:])), "overlapping serial calls")
        else:
            check(overlap > 0, "three clients did not overlap")
        wall = max(ends)-min(starts)
        count = sum(r.get("samples", 0) for r in batch)
        result[mode] = dict(http_200=sum(r["http_status"] == 200 for r in batch),
                            ready=sum(map(ready, batch)), full=sum(map(full, batch)),
                            samples=count, requested_samples=30000,
                            median_http_ms=statistics.median(r["http_ms"] for r in batch),
                            wall_ms=wall, triple_overlap_ms=overlap, samples_per_second=1000*count/wall)
    result["panel"] = dict(questions=len(run["cases"]), full=sum(map(full, run["cases"].values())))
    return result


def matched(runs):
    before, after = (dict(rows(runs[k])) for k in ("before", "after"))
    for name, (tag, q, a) in before.items():
        b = after[name][2]
        cap = min(a["samples"], b["samples"]) if ready(a) and ready(b) else 0
        yield name, tag, q, a, b, cap


def replays(runs, binaries):
    # A fresh, independent run at a common exact cap on BOTH binaries. Keep
    # every measured deadline in the report even when the replay matches.
    controls = {name: dict(max_samples=cap) for name, _, q, _, _, cap in matched(runs)
                if 0 < cap < q["max_samples"]}
    if controls:
        for side, binary in binaries.items():
            with server(binary) as port:
                for name, tag, q, _, _, cap in matched(runs):
                    if name in controls:
                        cfg = dict(q, max_samples=cap)
                        controls[name][side] = observe(tag, cfg, request(port, cfg, perf_counter_ns()))
            check(fingerprint(binary) == runs[side]["binary_sha256"], "replay executable changed")
    return controls


def differing(left, right, prefix=False):
    key = "prefix_sha256" if prefix else "non_time_sha256"
    if left[key] == right[key]:
        return []
    def fields(row):
        result = dict(row["fields"])
        for k in ("method", "seed", "review_ready", "review_status", "range_model", "range_basis", "samples"):
            result[k] = row[k]
        if not prefix:
            result["stop_reason"] = row["stop_reason"]
        return result
    a, b = fields(left), fields(right)
    return sorted(k for k in a.keys() | b.keys() if a.get(k) != b.get(k)) or ["payload"]


def comparison(runs, controls):
    incomplete, differences, prefixes = [], {}, {}
    complete = 0
    for name, _, q, a, b, cap in matched(runs):
        if not cap:
            incomplete.append(name)
            continue
        if cap == q["max_samples"]:
            delta = differing(a, b)
            complete += not delta
        else:
            pair = controls[name]
            check(set(pair) == {"max_samples", "before", "after"} and pair["max_samples"] == cap,
                  "replay did not use the original common prefix")
            prefixes[name] = cap
            left, right = pair["before"], pair["after"]
            for row in (left, right):
                validate(dict(q, max_samples=cap), row)
            if not (full(left) and full(right)):
                incomplete.append(name)
                continue
            delta = differing(left, right)
            # A truncated measured row must reproduce the result at the fixed
            # cap. Only the expected deadline -> samples stop reason changes.
            for measured, replay in ((a, left), (b, right)):
                if measured["samples"] == cap:
                    delta.extend(differing(measured, replay, prefix=True))
        if delta:
            differences[name] = sorted(set(delta))
    check(set(prefixes) == set(controls), "unmatched prefix controls")
    return dict(full_equal=complete, matched_prefixes=prefixes, unverified=incomplete,
                changed_fields=differences, comparable_equal=not (differences or incomplete),
                all_requested_samples_equal=not (prefixes or differences or incomplete))


def report(runs, controls):
    check(set(runs) in ({"before"}, {"before", "after"}), "unknown versions")
    summary = {k: summarize(run) for k, run in runs.items()}
    if "after" in runs:
        summary["comparison"] = comparison(runs, controls)
    else:
        check(not controls, "unexpected controls in baseline")
    return dict(schema="review-scaling-v1", workload=SOURCE, query=archived()["q"],
                panel_source="tests/review_scaling.py panel(), 128 samples and 2000 ms each",
                panel_sha256=digest(dict(panel())), method=[
                    "Each load uses a fresh loopback process. Three sequential posts or three simultaneous clients.",
                    "HTTP time spans send to last response byte. Server elapsed_ms measures computation.",
                    "non_time_sha256 covers every JSON value except elapsed_ms. prefix_sha256 also omits stop_reason.",
                    "A deadline remains partial. Controls rerun both builds at the smaller completed count, never less.",
                    "Samples per second measures throughput. Equality tests reproducibility, not strategy quality."
                ], runs=runs, controls=controls, evidence_sha256=digest([runs, controls]), summary=summary)


def read_checked(path, binaries):
    data = json.loads(path.read_bytes())
    check(digest(data) == digest(report(data["runs"], data["controls"])), "stale report or changed evidence")
    for side, binary in binaries.items():
        check(fingerprint(binary) == data["runs"][side]["binary_sha256"], f"{side} binary changed")
    return data


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for flag in ("before", "after", "reuse-before", "output", "verify"):
        parser.add_argument("--" + flag, type=Path)
    args = parser.parse_args()
    binaries = {k: path for k, path in (("before", args.before), ("after", args.after)) if path}
    if args.verify:
        check(not args.reuse_before and not args.output, "verification is read-only")
        data = read_checked(args.verify, binaries)
    else:
        check(args.before and args.output and not args.output.exists(), "provide --before and unused --output")
        if args.reuse_before:
            data = read_checked(args.reuse_before, {"before": args.before})
            check(args.after and set(data["runs"]) == {"before"}, "expected a baseline and candidate")
            runs = data["runs"]
        else:
            runs = {"before": measure(args.before)}
        if args.after:
            runs["after"] = measure(args.after)
        data = report(runs, replays(runs, binaries) if args.after else {})
        with args.output.open("x", encoding="utf-8") as out:
            json.dump(data, out, indent=2, allow_nan=False)
            out.write("\n")
        read_checked(args.output, binaries)
    print(json.dumps(data["summary"], indent=2))
    if "after" in data["runs"]:
        check(data["summary"]["comparison"]["comparable_equal"], "changed or unverifiable results")


if __name__ == "__main__":
    main()
