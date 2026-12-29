"""Observe overload and recovery of the public, loopback-only review endpoint.

    python -B tests/study_burst.py --before OLD --output base.json
    python -B tests/study_burst.py --before OLD --reuse-before base.json --after NEW --output pair.json
    python -B tests/study_burst.py --verify pair.json
    python -B tests/study_burst.py --before OLD --partial failed.json --output prefixes.json

All clients submit the same archived 10,000-sample decision. No HTTP retries,
warm-up, delay before recovery, queue tuning, or assumed count of admissions.
--partial creates separate evidence and never changes a failed measurement.
"""
import argparse
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
import json
from pathlib import Path
from statistics import median
from threading import Barrier
from time import perf_counter_ns

from review_scaling import (SOURCE, archived, check, digest, differing, fingerprint,
                            full, observe, request, server, validate)


WIDTHS = (4, 10)


def record(q, raw):
    row = observe("concurrent", q, raw)
    if row["http_status"] == 429:
        try:
            error = json.loads(raw[1])
        except (ValueError, UnicodeError):
            error = None
        # Retain only the error fingerprint and a shape check. A rejection
        # must not leak an action, an estimate or a partial review.
        row["error_only"] = (isinstance(error, dict) and set(error) == {"error"}
                             and isinstance(error["error"], str) and bool(error["error"].strip()))
    return row


def burst(binary, width, q):
    with server(binary) as port:
        with ThreadPoolExecutor(max_workers=width) as pool:
            gate = Barrier(width)
            origin = perf_counter_ns()
            jobs = [pool.submit(request, port, q, origin, gate) for _ in range(width)]
            attempts = [job.result() for job in jobs]
            # Same process, immediately after the last response. Decode the
            # potentially large explanation payloads only after this probe.
            probe = request(port, q, origin)
    return dict(clients=[record(q, r) for r in attempts], recovery=record(q, probe))


def measure(binary):
    initial = fingerprint(binary)
    q = archived()["q"]
    rounds = {}
    for width in WIDTHS:
        group = rounds[str(width)] = burst(binary, width, q)
        print(binary.name, width, dict(Counter(r["http_status"] for r in group["clients"])),
              "recovery", group["recovery"]["http_status"], flush=True)
    check(fingerprint(binary) == initial, "program changed during test")
    return dict(binary_sha256=initial, bursts=rounds)


def span(values):
    return dict(min=min(values), median=median(values), max=max(values)) if values else None


def metrics(group):
    rows = group["clients"]
    starts = [r["start_ms"] for r in rows]
    ends = [r["start_ms"] + r["http_ms"] for r in rows]
    probe = group["recovery"]
    check(probe["start_ms"] + 1e-6 >= max(ends), "recovery overlapped the burst")
    peak = max(sum(a <= t < b for a, b in zip(starts, ends)) for t in starts)
    ok = [r for r in rows if r["http_status"] == 200]
    rejected = [r for r in rows if r["http_status"] == 429]
    return dict(http_200=len(ok), http_429=len(rejected), full=sum(map(full, rows)),
                stop_reasons=dict(Counter(r["stop_reason"] for r in ok)),
                start_spread_ms=max(starts)-min(starts), peak_http_overlap=peak,
                wall_ms=max(ends)-min(starts), success_http_ms=span([r["http_ms"] for r in ok]),
                rejected_http_ms=span([r["http_ms"] for r in rejected]),
                compute_ms=span([r["elapsed_ms"] for r in ok]),
                recovery_http_ms=probe["http_ms"], recovery_full=full(probe))


def summarize(runs):
    check(set(runs) in ({"before"}, {"before", "after"}), "unexpected programs")
    q, problems, references, scores = archived()["q"], [], {}, {}
    for side in ("before", "after"):
        if side not in runs:
            continue
        run = runs[side]
        check(len(bytes.fromhex(run["binary_sha256"])) == 32 and
              set(run["bursts"]) == {str(n) for n in WIDTHS}, "wrong program or burst set")
        scores[side] = {}
        for n in WIDTHS:
            group = run["bursts"][str(n)]
            label = f"{side}/{n}"
            check(len(group["clients"]) == n, "missing clients")
            for i, row in enumerate(group["clients"] + [group["recovery"]]):
                who = f"{label}/" + ("recovery" if i == n else str(i+1))
                validate(q, row)
                if row["http_status"] == 429:
                    if i == n or row["error_only"] is not True:
                        problems.append([who, "unexpected rejection or error body"])
                    continue
                if row["http_status"] != 200:
                    problems.append([who, "HTTP", row["http_status"]])
                    continue
                if not full(row) or row["samples"] != q["max_samples"]:
                    problems.append([who, "incomplete holdout", row["samples"]])
                if row["review_ready"]:
                    # Keep comparability even in a failed run. A deadline
                    # can only be compared to another identical sample count.
                    first = references.setdefault(row["samples"], row)
                    changed = differing(first, row)
                    if changed:
                        problems.append([who, "changed fields", changed])
            summary = scores[side][str(n)] = metrics(group)
            if not summary["http_200"]:
                problems.append([label, "no clients served"])
    result = dict(by_program=scores, integrity_errors=problems, verified=not problems)
    if "after" in runs:
        # Counts and durations are observations. The barrier aligns senders
        # but cannot dictate acceptance order or queue release scheduling.
        shifts = {}
        for width, old in scores["before"].items():
            new = scores["after"][width]
            shifts[width] = {k: new[k]-old[k] for k in ("full", "http_429", "wall_ms", "recovery_http_ms")}
            for label in ("success_http_ms", "rejected_http_ms"):
                a, b = old[label], new[label]
                shifts[width][label + "_median"] = b["median"]-a["median"] if a and b else None
        result["after_minus_before"] = shifts
    return result


def report(runs):
    return dict(schema="study-burst-v1", source=SOURCE, query=archived()["q"], method=[
        "Fresh local server per width. One request per client with a common start barrier.",
        "Recovery uses the same process after every client finishes. No waiting or retry.",
        "HTTP timing includes transport and response bytes. It cannot isolate queue wait time.",
        "Verified requires full identical successful results, valid 429 bodies and successful recovery.",
        "Admission counts and response times depend on scheduling. Differences are descriptive."
    ], runs=runs, evidence_sha256=digest(runs), summary=summarize(runs))


def read_checked(path, binaries):
    data = json.loads(path.read_bytes())
    check(digest(data) == digest(report(data["runs"])), "changed workload, measurements or summary")
    for side, binary in binaries.items():
        check(fingerprint(binary) == data["runs"][side]["binary_sha256"], f"{side} binary mismatch")
    return data


def partials(runs):
    for side, run in runs.items():
        for width, group in run["bursts"].items():
            for i, row in enumerate(group["clients"] + [group["recovery"]]):
                if row["http_status"] == 200 and row["stop_reason"] == "deadline":
                    item = "recovery" if i == int(width) else str(i+1)
                    yield side, f"{side}/{width}/{item}", row


def diagnosis(source, controls):
    """Report prefix equality independently of the original full-sample test."""
    check(digest(source) == digest(report(source["runs"])), "changed original pressure run")
    targets = list(partials(source["runs"]))
    check(targets and set(controls) == {name for _, name, _ in targets}, "missing deadline probes")
    confirmed, failed = {}, {}
    for _, name, measured in targets:
        n, replay = measured["samples"], controls[name]
        if not n:
            check(replay is None, "cannot replay a zero-sample request")
            failed[name] = ["empty original sample"]
            continue
        # The only request change is the exact sample cap. Neither the seed
        # nor the original two-second budget may change. Never shrink it again.
        validate(dict(source["query"], max_samples=n), replay)
        if not measured["review_ready"] or not full(replay) or replay["samples"] != n:
            failed[name] = ["unusable measured result or incomplete replay"]
            continue
        changed = differing(measured, replay, prefix=True)
        if changed:
            failed[name] = changed
        else:
            confirmed[name] = n
    summary = dict(original_full_test_passed=source["summary"]["verified"],
                   equal_prefixes=confirmed, failed_prefixes=failed, all_prefixes_equal=not failed)
    return dict(schema="study-burst-prefix-v1",
                method="Same binary and seed per deadline. Only max_samples changes to the observed "
                       "count. Compare every response field except elapsed_ms and stop_reason. "
                       "Matching prefixes do not satisfy the original full-sample requirement.",
                original=source, controls=controls, evidence_sha256=digest([source, controls]), summary=summary)


def replay_partial(path, binaries):
    source = read_checked(path, binaries)
    controls = {}
    for side, name, row in partials(source["runs"]):
        check(side in binaries, f"replay needs --{side} with the original executable")
        n = row["samples"]
        if n == 0:
            controls[name] = None
            continue
        with server(binaries[side]) as port:
            q = dict(source["query"], max_samples=n)
            controls[name] = record(q, request(port, q, perf_counter_ns()))
        check(fingerprint(binaries[side]) == source["runs"][side]["binary_sha256"], "replay binary changed")
    return diagnosis(source, controls)


def verify(path, binaries):
    data = json.loads(path.read_bytes())
    if data.get("schema") != "study-burst-prefix-v1":
        return read_checked(path, binaries)
    check(digest(data) == digest(diagnosis(data["original"], data["controls"])),
          "changed diagnostic evidence")
    for side, binary in binaries.items():
        check(fingerprint(binary) == data["original"]["runs"][side]["binary_sha256"], "wrong replay binary")
    return data


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for flag in ("before", "after", "reuse-before", "output", "verify", "partial"):
        parser.add_argument("--" + flag, type=Path)
    args = parser.parse_args()
    binaries = {k: p for k, p in (("before", args.before), ("after", args.after)) if p}
    if args.verify:
        check(not args.reuse_before and not args.output and not args.partial, "--verify is read only")
        data = verify(args.verify, binaries)
    else:
        check(args.output and not args.output.exists(), "provide an unused --output")
        if args.partial:
            check(not args.reuse_before, "--partial uses the recorded build and requests")
            data = replay_partial(args.partial, binaries)
        else:
            check(args.before, "provide --before")
            if args.reuse_before:
                base = read_checked(args.reuse_before, {"before": args.before})
                check(args.after and set(base["runs"]) == {"before"} and base["summary"]["verified"],
                      "expected a validated baseline and candidate")
                runs = base["runs"]
            else:
                runs = {"before": measure(args.before)}
            if args.after:
                runs["after"] = measure(args.after)
            data = report(runs)
        with args.output.open("x", encoding="utf-8") as output:
            json.dump(data, output, indent=2, allow_nan=False)
            output.write("\n")
        verify(args.output, binaries)
    print(json.dumps(data["summary"], indent=2))
    if data["schema"] == "study-burst-prefix-v1":
        check(data["summary"]["all_prefixes_equal"], "different or unverified deadline prefixes")
    else:
        check(data["summary"]["verified"], "failed holdout, rejection shape, repeatability or recovery")


if __name__ == "__main__":
    main()
