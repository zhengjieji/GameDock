"""Replay the browser's four D10 evaluations on two real loopback servers.

  python -B tests/preflop_load.py --before OLD --after NEW --mode both --output load.json
  python -B tests/preflop_load.py --verify load.json --panels docs/benchmarks

Live runs compare v0.31 to v0.32 by default. Use --reference-0300 for the
v0.30 to v0.31 pair, or an earlier reference for older pairs. Verification
automatically picks the paired versions from the recorded schema.
Each mode uses fresh processes. Concurrent clients start together, then
make their own requests without waiting for one another. Offline verification
checks recorded fingerprints and intervals. Only a live run measures speed.
"""
import argparse
from concurrent.futures import ThreadPoolExecutor
import hashlib
import json
import math
from pathlib import Path
from threading import Barrier
from time import perf_counter_ns

from preflop_latency import verify_models
from preflop_policy import (DRILL, ROOT, archive_policy, check, key, policy_v27,
                            read_policies, server, verify_policy, without_time, write_report)

LIMIT_MS = 24_000
SEED = 42
# Browser order, not the order used for the three-fit average on screen.
RUNS = (
    ("answer", SEED, SEED),
    ("redraw", (SEED + 0xDAA66D2B) & 0xFFFFFFFF, SEED),
    ("refit_1", SEED, (SEED + 0x9E3779B9) & 0xFFFFFFFF),
    ("refit_2", SEED, (SEED + 0x3C6EF372) & 0xFFFFFFFF),
)
FINGERPRINTS = ("position", "adaptive", "actions", "table")
V28 = "preflop-load-v28"
V29 = "preflop-load-v29"
V30 = "preflop-load-v30"
V31 = "preflop-load-v31"
SCHEMA = "preflop-load-v32"
VERSIONS = {None: ("0260", "0270"), V28: ("0270", "0280"), V29: ("0280", "0290"),
            V30: ("0290", "0300"), V31: ("0300", "0310"), SCHEMA: ("0310", "0320")}
FULL = (V29, V30, V31, SCHEMA)
FULL_COMPARISON = ("identical requires the full position, adaptive policy, actions including switch_to, "
                   "and table to match across builds and loads. Only adaptive.elapsed_ms is omitted. "
                   "Baseline simulation and jam_check values are outside these fingerprints.")
COMPARISON = {
    V28: ("identical compares the full position, adaptive policy, actions and table, excluding "
          "adaptive.elapsed_ms. Across v0.27 and v0.28 only action.switch_to is omitted. Within a "
          "build the full hashes, including switch_to in v0.28, must match under both loads. "
          "Baseline simulation and jam_check values are outside these fingerprints."),
    V29: FULL_COMPARISON,
    V30: FULL_COMPARISON,
    V31: FULL_COMPARISON,
    SCHEMA: FULL_COMPARISON,
}


def digest(value):
    data = json.dumps(value, sort_keys=True, allow_nan=False, separators=(",", ":")).encode()
    return hashlib.sha256(data).hexdigest()


def fixture(tag):
    name, i = {"D10": ("depth", 9), "P09": ("positions", 7), "A09": ("all-classes", 7)}[tag]
    raw = json.loads((ROOT / "docs/examples" / f"preflop-{name}.json").read_bytes())[i]
    q = {k: raw[k] for k in ("players", "sb", "bb", "ante", "buy_in", "stacks", "hero", "history") if k in raw}
    check(q["players"] == 9 and raw["answer"]["action"] == "raise_to", "wrong public question")
    if tag == "D10":
        check((q["sb"], q["bb"], q["ante"], q["buy_in"], q["hero"], q["history"], raw["answer"]["to"]) ==
              (5, 10, 1, 2250, "JsJc", [], 26), "D10 changed")
    return dict(q, seed=SEED), raw["answer"]


def requests_for(tag, menu):
    prefix, answer = fixture(tag)
    q = dict(prefix, adaptive=True, stress=True, max_samples=2000, budget_ms=2000)
    if answer not in menu:
        q["include_to"] = answer["to"]
    for phase, seed, fit in RUNS:
        yield dict(q, answer=answer, table=True) if phase == "answer" else dict(
            q, seed=seed, training_seed=fit, inspect=True)


def client(post, tag, blind, gate, origin):
    # Keep verification work, printing and hashing outside the measured
    # sequence. No fit or policy request is used as a warm-up.
    pending = []
    gate.wait(timeout=5)
    for q in requests_for(tag, blind["choices"]):
        start = perf_counter_ns()
        reply, http_ms = post(DRILL, q)
        end = perf_counter_ns()
        pending.append((q, reply, dict(start_ms=(start-origin)/1e6, end_ms=(end-origin)/1e6,
                                       http_ms=http_ms)))
    return pending


def validate(tag, blind, pending, evidence, project):
    _, answer = fixture(tag)
    menu = blind["choices"] + ([] if answer in blind["choices"] else [answer])
    phases = []
    for (phase, seed, fit), (q, reply, times) in zip(RUNS, pending, strict=True):
        check(all(reply[k] == blind[k] for k in ("position", "actors", "hero")) and
              reply["choices"] == menu, f"{tag}/{phase}: changed game")
        if phase == "answer":
            check(reply["answer"] == answer and not reply.get("inspected"), "wrong answer")
        else:
            check(reply.get("inspected") and "answer" not in reply, "expected inspection")
        check(reply["jam_check"]["samples"] == 2000 and reply["jam_check"]["seed"] == seed,
              f"{tag}/{phase}: missing shove check")
        # Validate probabilities, class coverage, all outcome partitions,
        # paired errors and leave-one-out bounds before hashing the ORIGINAL
        # server object. No rounding or selective comparison of estimates.
        verify_policy(tag, q, reply, require_breakdown=True, require_switches=evidence is not None)
        model = reply["adaptive"]
        check(model["training_seed"] == fit and model["train_samples"] == 65536 and
              model["adjustment_per_class"] == 256 and
              [key(a) for a in model["actions"]] == [key(a) for a in menu], "incomplete training")
        stable = dict(position={k: reply[k] for k in ("position", "actors", "hero", "choices")},
                      adaptive=without_time(model), actions=model["actions"], table=model["table"])
        phases.append(dict(phase=phase, request=q, **times, adaptive_ms=model["elapsed_ms"],
                           samples=model["samples"], baseline_samples=reply["evaluation"]["samples"],
                           train_samples=model["train_samples"], adjustment_per_class=model["adjustment_per_class"],
                           sha256={name: digest(value) for name, value in stable.items()}))
        if evidence is not None:
            archive_policy(evidence, model, digest)
            if project:
                previous = policy_v27(model)
                phases[-1]["v27_sha256"] = dict(phases[-1]["sha256"], adaptive=digest(previous),
                                                actions=digest(previous["actions"]))
        else:
            check(all("switch_to" not in a for a in model["actions"]), "expected a v0.27 reference")
    return dict(blind_choices=blind["choices"], phases=phases)


def measure(binary, tags, evidence, project):
    with server(binary) as post:
        questions = {}
        for tag in tags:
            prefix, _ = fixture(tag)
            blind, _ = post(DRILL, prefix)
            check(set(blind) == {"position", "actors", "hero", "choices"} and
                  blind["hero"] == prefix["hero"], "invalid blind question")
            questions[tag] = blind
        gate, origin = Barrier(len(tags)), perf_counter_ns()
        with ThreadPoolExecutor(max_workers=len(tags)) as pool:
            jobs = {tag: pool.submit(client, post, tag, questions[tag], gate, origin) for tag in tags}
            replies = {tag: job.result() for tag, job in jobs.items()}
    return {tag: validate(tag, questions[tag], replies[tag], evidence, project) for tag in tags}


def timing(tag, row):
    phases = row["phases"]
    requests = requests_for(tag, row["blind_choices"])
    previous = 0
    for step, (label, _, _), q in zip(phases, RUNS, requests, strict=True):
        check(step["phase"] == label and step["request"] == q, f"{tag}: wrong UI sequence")
        check(step["samples"] == step["baseline_samples"] == 2000 and
              step["train_samples"] == 65536 and step["adjustment_per_class"] == 256, "reduced budget")
        check(previous <= step["start_ms"] < step["end_ms"] and math.isfinite(step["end_ms"]) and
              0 < step["http_ms"] <= step["end_ms"] - step["start_ms"] + 1e-6 and
              0 <= step["adaptive_ms"] <= step["http_ms"] + 1, "invalid clocks")
        previous = step["end_ms"]
        sha = step["sha256"]
        check(set(sha) == set(FINGERPRINTS) and all(len(x) == 64 and len(bytes.fromhex(x)) == 32
                                                  for x in sha.values()), "missing result fingerprint")
        check(sha["position"] == phases[0]["sha256"]["position"], "changing menu or position")
    check(phases[0]["sha256"]["table"] == phases[1]["sha256"]["table"], "redraw changed training")
    first = phases[0]["end_ms"] - phases[0]["start_ms"]
    review = phases[-1]["end_ms"] - phases[0]["end_ms"]
    return dict(answer_ms=first, verification_ms=review, all_four_ms=first+review,
                answer_within_24s=first <= LIMIT_MS, verification_within_24s=review <= LIMIT_MS,
                all_four_within_24s=first+review <= LIMIT_MS)


def verify_phases(tag, group, models, used, project):
    _, answer = fixture(tag)
    menu = group["blind_choices"] + ([] if answer in group["blind_choices"] else [answer])
    for step, (_, seed, fit) in zip(group["phases"], RUNS, strict=True):
        sha = step["sha256"]
        model = models[sha["adaptive"]]
        used.add(sha["adaptive"])
        check(model["seed"] == seed and model["training_seed"] == fit and
              [key(a) for a in model["actions"]] == [key(m) for m in menu], "wrong policy for phase")
        check(sha["actions"] == digest(model["actions"]) and sha["table"] == digest(model["table"]),
              "invalid full action or table fingerprint")
        if project:
            previous = policy_v27(model)
            check(step["v27_sha256"] == dict(sha, adaptive=digest(previous), actions=digest(previous["actions"])),
                  "historical projection differs from the archived response")


def summarize(raw, evidence=None):
    schema = raw.get("schema")
    if schema in COMPARISON:
        models = read_policies(evidence, digest)
    else:
        check("schema" not in raw and evidence is None, "unrecognized load report")
    check(raw["mode"] in {"solo", "concurrent", "both"} and raw["peer"] in {"P09", "A09"}, "mode")
    check(raw["limit_ms"] == LIMIT_MS, "changed deadline")
    modes = ["solo", "concurrent"] if raw["mode"] == "both" else [raw["mode"]]
    check(set(raw["runs"]) == set(modes), "incomplete scenario panel")
    reference, complete, rows, mismatches, used = {}, {}, {}, [], set()
    met = {"before": True, "after": True}
    for mode in modes:
        tags = ["D10"] + ([raw["peer"]] if mode == "concurrent" else [])
        pair = raw["runs"][mode]
        check(set(pair) == set(met), "missing version")
        rows[mode] = {}
        for side in met:
            groups = pair[side]
            check(set(groups) == set(tags), "missing concurrent client")
            clocks = {t: timing(t, groups[t]) for t in tags}
            if len(tags) > 1:
                a, b = (groups[t]["phases"] for t in tags)
                # Python 3.12 changed how sum accumulates floats. Keep the
                # archived timing reproducible on earlier interpreters too.
                overlap = math.fsum(
                    max(0, min(x["end_ms"], y["end_ms"]) - max(x["start_ms"], y["start_ms"]))
                    for x in a for y in b)
                check(overlap > 0, "no actual request overlap")
                clocks["D10"]["overlap_ms"] = overlap
            rows[mode][side] = clocks
            for t in tags:
                met[side] &= clocks[t]["answer_within_24s"] and clocks[t]["verification_within_24s"]
                project = schema == V28 and side == "after"
                if schema in FULL or project:
                    verify_phases(t, groups[t], models, used, project)
                    check(groups[t]["blind_choices"] == pair["before"][t]["blind_choices"], "blind menu drift")
                for step in groups[t]["phases"]:
                    ident = t, step["phase"]
                    full = step["sha256"]
                    # Historical v0.27 cannot supply switch_to. Only in that
                    # comparison do we need separate full, same-build hashes.
                    if project:
                        prior = complete.setdefault(ident, full)
                        for k, v in full.items():
                            if prior[k] != v:
                                mismatches.append([mode, side, *ident, "full_" + k])
                        comparable = step["v27_sha256"]
                    else:
                        check("v27_sha256" not in step, "unexpected projection")
                        comparable = full
                    previous = reference.setdefault(ident, comparable)
                    for key_name, value in comparable.items():
                        if previous[key_name] != value:
                            mismatches.append([mode, side, *ident, key_name])
    result = dict(timings=rows, mismatches=mismatches, identical=not mismatches,
                  all_clients_met_both_waits=met)
    if schema in COMPARISON:
        check(used == set(models), "unused load policy")
        result["comparison"] = COMPARISON[schema]
    return result


def run(before, after, mode, peer, schema=SCHEMA):
    evidence = {}
    raw = dict(schema=schema, mode=mode, peer=peer, limit_ms=LIMIT_MS, runs={},
               method="Fresh loopback process for each build and load. Simultaneous clients share one "
                      "server. HTTP only, no rendering. Time answer and the three consecutive checks "
                      "separately, plus total. Only adaptive.elapsed_ms is omitted from adaptive hashes.",
               binaries={side: hashlib.sha256(path.read_bytes()).hexdigest()
                         for side, path in (("before", before), ("after", after))})
    for name in (["solo", "concurrent"] if mode == "both" else [mode]):
        tags = ["D10"] + ([peer] if name == "concurrent" else [])
        pair = raw["runs"][name] = {}
        versions = [("before", before), ("after", after)]
        if name == "concurrent":
            versions.reverse()
        for side, binary in versions:
            print(name, side, tags, flush=True)
            archive = evidence if schema in FULL or side == "after" else None
            pair[side] = measure(binary, tags, archive, schema == V28 and side == "after")
    return dict(raw=raw, summary=summarize(raw, evidence), evidence=evidence)


def verify_panels(doc, directory):
    """Cross-check the archived seat sweep and the range-workflow examples."""
    binaries = doc["raw"]["binaries"]
    check(binaries["before"] != binaries["after"], "expected different release binaries")
    def read(name, version):
        return json.loads((directory / f"preflop-{name}-{version}.json").read_bytes())

    schema = doc["raw"].get("schema")
    versions = VERSIONS[schema]
    old, new = (read("latency", v) for v in versions)
    if schema in FULL:
        verify_models(old)
    if schema in COMPARISON:
        verify_models(new)
    check(old["positions_sha256"] == new["positions_sha256"] and
          old["samples"] == new["samples"] == 2000, "different evaluation inputs")
    check([c["players"] for c in old["cases"]] == list(range(2, 10)), "incomplete seat sweep")
    for a, b in zip(old["cases"], new["cases"], strict=True):
        for k in ("players", "hero", "inspected_hero", "seed", "include_to", "retry", "train_samples",
                  "table_sha256"):
            check(a[k] == b[k], f"{a['players']} seats: changed {k}")
        for k in ("first_retry_sha256", "warm_cold_inspect_sha256"):
            check(a[k] == (b["v27_sha256"][k] if schema == V28 else b[k]), f"{a['players']} seats: changed {k}")
        check(a["train_samples"] == 65536, "incomplete training")
    prior, candidate = (read("matrix-latency", v) for v in versions)
    for side, seat, matrix in (("before", old, prior), ("after", new, candidate)):
        check(binaries[side] == seat["binary_sha256"] == matrix["binary"], "inconsistent binary")
    check({r["case"] for r in prior["cases"]} == {"A02", "A06", "A09", "BTN"}, "missing range case")
    for a, b in zip(prior["cases"], candidate["cases"], strict=True):
        for k in ("case", "input", "actions"):
            check(a[k] == b[k], f"changed range {k}")
        for count, x, y in zip((256, 1024, 4096), a["repeat"], b["repeat"], strict=True):
            check(x["samples"] == y["samples"] == count, "different range sample counts")
            check(x["focus"] == y["focus"] and x["range_mix_chips"] == y["range_mix_chips"],
                  f"{a['case']}/{count} range mixture or selected hand changed")
    print("Matched 8 seat counts, 24 fingerprints and 12 range mixtures with selected classes")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--before", type=Path, help="reference executable (default pair v0.31/v0.32)")
    pair = parser.add_mutually_exclusive_group()
    pair.add_argument("--reference-0270", action="store_const", const=V28, dest="reference",
                      help="measure the older v0.27/v0.28 pair")
    pair.add_argument("--reference-0280", action="store_const", const=V29, dest="reference",
                      help="measure the older v0.28/v0.29 pair")
    pair.add_argument("--reference-0290", action="store_const", const=V30, dest="reference",
                      help="measure the older v0.29/v0.30 pair")
    pair.add_argument("--reference-0300", action="store_const", const=V31, dest="reference",
                      help="measure the older v0.30/v0.31 pair")
    parser.add_argument("--after", type=Path)
    parser.add_argument("--output", type=Path)
    parser.add_argument("--mode", choices=("solo", "concurrent", "both"), default="both")
    parser.add_argument("--peer", choices=("P09", "A09"), default="P09")
    parser.add_argument("--verify", type=Path, help="verify an existing report without running a server")
    parser.add_argument("--panels", type=Path, help="check the seat and range reports for the recorded versions")
    args = parser.parse_args()
    if args.verify:
        if args.before or args.after or args.output or args.reference:
            parser.error("use --verify by itself")
        doc = json.loads(args.verify.read_bytes())
        check(doc["summary"] == summarize(doc["raw"], doc.get("evidence")), "stored summary mismatch")
    else:
        if not all((args.before, args.after, args.output)) or args.output.exists():
            parser.error("provide --before, --after and an unused --output path")
        doc = run(args.before.resolve(), args.after.resolve(), args.mode, args.peer,
                  args.reference or SCHEMA)
        write_report(args.output, doc)
    if args.panels:
        verify_panels(doc, args.panels)
    summary = doc["summary"]
    print(json.dumps(summary, indent=2, allow_nan=False))
    check(summary["identical"], "different non-timing results")
    check(summary["all_clients_met_both_waits"]["after"], "candidate exceeded the 24s HTTP budget")


if __name__ == "__main__":
    main()
