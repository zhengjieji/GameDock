"""Time the published drill, retry and range-inspection workflow on loopback.

  python -B tests/preflop_latency.py --players 2
  python -B tests/preflop_latency.py --output latency.json

POKERLAB_BIN selects the server. HTTP timings exclude process startup and
client-side assertions. One observation per seat count, no speed threshold.
"""
import argparse
import hashlib
import json
import os
from pathlib import Path
from time import perf_counter_ns

from preflop_policy import (DRILL, ROOT, archive_policy, check, hero_class, key, policy_v27,
                            read_policies, server, summary, verify_policy, without_time, write_report)


FIXTURE = ROOT / "docs/examples/preflop-positions.json"


def digest(value):
    return hashlib.sha256(json.dumps(value, sort_keys=True, allow_nan=False).encode()).hexdigest()


def run(post, binary, case, evidence):
    n, hero = case["players"], case["hero"]
    tag = f"P{n:02d}"
    size = case["answer"]["to"]
    other = hero.translate(str.maketrans("cdhs", "dhsc"))
    check(hero != other and hero_class(hero) == hero_class(other), f"{tag}: invalid suit rotation")
    prefix = {k: case[k] for k in ("players", "sb", "bb", "ante", "stacks", "hero", "history", "seed")}
    question, question_ms = post(DRILL, prefix)
    check(set(question) == {"position", "actors", "hero", "choices"}, f"{tag}: answer leak")
    check(case["answer"] not in question["choices"], f"{tag}: expected a custom size")
    menu = question["choices"] + [case["answer"]]
    timings = {}

    def measure(client, phase, request):
        r, ms = client(DRILL, request)
        check(r["position"] == question["position"] and r["actors"] == question["actors"]
              and r["hero"] == request["hero"] and r["choices"] == menu, f"{tag}/{phase}: wrong spot")
        if request.get("inspect"):
            check(r.get("inspected") is True and "answer" not in r and "jam_check" not in r,
                  f"{tag}/{phase}: wrong inspection response")
        else:
            check(r["answer"] == request["answer"] and r["jam_check"]["samples"] == 2000,
                  f"{tag}/{phase}: missing answer or jam analysis")
        model = verify_policy(tag, request, r, require_breakdown=True, require_switches=True)
        check("error" not in model, f"{tag}/{phase}: adaptive analysis unavailable")
        check([key(a) for a in model["actions"]] == [key(a) for a in menu], f"{tag}/{phase}: menu")
        timings[phase] = dict(http_ms=ms, baseline_ms=r["evaluation"]["elapsed_ms"],
                              adaptive_ms=model["elapsed_ms"])
        return r

    first = dict(case, adaptive=True, stress=True, include_to=size)
    retry = dict(first, answer=dict(action="check" if question["position"]["legal"]["check"] else "fold", to=0))
    inspect = dict(prefix, hero=other, inspect=True, adaptive=True, include_to=size,
                   max_samples=case["max_samples"], budget_ms=case["budget_ms"])
    initial = measure(post, "first", first)
    repeat = measure(post, "retry", retry)
    for field in ("evaluation", "adaptive"):
        check(without_time(initial[field]) == without_time(repeat[field]), f"{tag}: retry changed {field}")
    check(initial["jam_check"] == repeat["jam_check"], f"{tag}: retry changed jam estimates")
    warm = measure(post, "inspect", inspect)
    policy = initial["adaptive"]
    check(policy["table"] == warm["adaptive"]["table"], f"{tag}: private cards changed training")
    check([a["frequency"] for a in policy["actions"]] == [a["frequency"] for a in warm["adaptive"]["actions"]],
          f"{tag}: same-class suit rotation changed frequencies")
    # A fresh process per position cannot reuse any prior in-memory strategy.
    start = perf_counter_ns()
    with server(binary) as fresh:
        startup_ms = (perf_counter_ns() - start) / 1e6
        cold = measure(fresh, "cold_inspect", inspect)
    for field in ("evaluation", "adaptive"):
        check(without_time(warm[field]) == without_time(cold[field]), f"{tag}: cold inspection changed {field}")
    pair = dict(first_retry_sha256=policy, warm_cold_inspect_sha256=warm["adaptive"])
    for model in pair.values():
        archive_policy(evidence, model, digest)
    return dict(players=n, hero=hero, inspected_hero=other, seed=case["seed"], include_to=size,
                retry=retry["answer"], train_samples=policy["train_samples"], question_ms=question_ms,
                cold_startup_ms=startup_ms, timings=timings, table_sha256=digest(policy["table"]),
                v27_sha256={k: digest(policy_v27(m)) for k, m in pair.items()},
                **{k: digest(without_time(m)) for k, m in pair.items()})


def verify_models(report):
    check(report["schema"] == "preflop-latency-v28" and report["samples"] == 2000, "wrong seat panel")
    policies = read_policies(report["evidence"], digest)
    used = set()
    for row in report["cases"]:
        names = ("first_retry_sha256", "warm_cold_inspect_sha256")
        check(set(row["v27_sha256"]) == set(names), "missing historical fingerprints")
        for k in names:
            used.add(row[k])
            model = policies[row[k]]
            check(digest(model["table"]) == row["table_sha256"] and
                  digest(policy_v27(model)) == row["v27_sha256"][k], "seat fingerprint mismatch")
            check(model["seed"] == model["training_seed"] == row["seed"] and
                  model["train_samples"] == row["train_samples"] and
                  ("raise_to", row["include_to"]) in map(key, model["actions"]), "seat policy mismatch")
    check(used == set(policies), "unused seat policy")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--players", type=int, nargs="+", choices=range(2, 10), default=range(2, 10))
    parser.add_argument("--output", type=Path, help="Save a new JSON report without overwriting")
    args = parser.parse_args()
    if args.output and args.output.exists():
        parser.error("select an unused --output file")
    binary = Path(os.environ.get("POKERLAB_BIN", ROOT / "target/release" /
                                 ("pokerlab.exe" if os.name == "nt" else "pokerlab"))).resolve()
    cases = json.loads(FIXTURE.read_text("utf-8-sig"))
    check([c["players"] for c in cases] == list(range(2, 10)) and
          all(c["max_samples"] == 2000 for c in cases), "unexpected published positions")
    rows, evidence = [], {}
    print("seats   first   retry  inspect   cold   (HTTP ms)")
    with server(binary) as post:
        for case in cases:
            if case["players"] in args.players:
                row = run(post, binary, case, evidence)
                rows.append(row)
                print(f"{row['players']:5d}", *(f"{t['http_ms']:7.1f}" for t in row["timings"].values()), flush=True)
    metrics = {phase: summary(r["timings"][phase]["http_ms"] for r in rows) for phase in rows[0]["timings"]}
    print("p50  ", *(f"{m['p50']:7.1f}" for m in metrics.values()))
    print("p95  ", *(f"{m['p95']:7.1f}" for m in metrics.values()))
    if args.output:
        report = dict(schema="preflop-latency-v28",
                      comparison="Full holdout hashes include switch_to. v27_sha256 omits only that new "
                                 "action field. Both exclude adaptive.elapsed_ms.",
                      binary_sha256=hashlib.sha256(binary.read_bytes()).hexdigest(),
                      positions_sha256=hashlib.sha256(FIXTURE.read_bytes()).hexdigest(),
                      samples=2000, http_ms=metrics, cases=rows, evidence=evidence)
        verify_models(report)
        write_report(args.output, report)


if __name__ == "__main__":
    main()
