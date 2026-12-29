"""Compare locally trained and on-disk preflop fits using the same executable.

  python -B tests/library_parity.py --binary ./pokerlab --library preflop-library --output parity.json
  python -B tests/library_parity.py --verify parity.json

--extended adds eight questions from each available larger tier. The two
servers handle requests sequentially to avoid parallel training load.
--verify is offline. Add --binary or --library to also check local files.
"""
import argparse
import hashlib
import json
import math
import os
from pathlib import Path
from statistics import median
import sys
from time import perf_counter_ns

from preflop_policy import CLASSES, check, check_switches, near, verify_policy

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
import build_preflop_library as manifest


SMALL = ("hu-10-first", "three-sb-vs-btn-85", "sdk-4-sb-19", "ante-5-sb-jam",
         "cash-6-btn-hj-100", "uneven-7-bb-face", "uneven-8-sb-flat", "cash-9-btn-flat")
STANDARD = ("p2-four-s2", "p3-face6-s9", "p4-cold-s6", "p5-isolate-s9",
            "p6-cold-s6", "p7-isolate-s9", "p8-cold-s6", "p9-cold-s6")
FULL = ("p2-face-s13", "p3-flat-s19", "p4-isolate-s25", "p5-face-s31",
        "p6-three-s37", "p7-isolate-s25", "p8-three-s37", "p9-face15-s13")
SEED = 42
RANGE_SAMPLES = 256


def encode(obj):
    return json.dumps(obj, sort_keys=True, separators=(",", ":"), allow_nan=False).encode("ascii")


def digest(data):
    return hashlib.sha256(data).hexdigest()


def compare(tag, left, right):
    """Report the first offending field, including single-ULP differences."""
    if encode(left) == encode(right):
        return
    if type(left) is type(right):
        if isinstance(left, dict) and left.keys() == right.keys():
            for key in left:
                compare(f"{tag}.{key}", left[key], right[key])
        elif isinstance(left, list) and len(left) == len(right):
            for i, (a, b) in enumerate(zip(left, right)):
                compare(f"{tag}[{i}]", a, b)
    raise AssertionError(f"{tag}: disabled {str(left)[:80]}, enabled {str(right)[:80]}")


def distinct(pairs):
    obj = dict(pairs)
    check(len(obj) == len(pairs), "duplicate JSON field")
    return obj


def read_index(path):
    raw = (path / "library.json").read_bytes()
    index = json.loads(raw, object_pairs_hook=distinct)
    rows = [row["spot"] for row in index["entries"]]
    tier = next((t for t, count in manifest.TIERS.items() if len(rows) == 8*count), None)
    check(tier is not None, "expected one complete generated tier")
    manifest.check(rows, tier)
    check(index["version"] == 1 and index["training_seed"] == SEED and index["train_samples"] == 65536,
          "unexpected library version or training budget")
    return dict(index_sha256=digest(raw), public_sha256=manifest.public_digest(rows),
                model=index["model"], tier=tier), rows


def plan(tier, samples, extended):
    check(type(samples) is int and 8 <= samples <= 10000, "samples must be 8..10000")
    check(type(extended) is bool and (not extended or tier != "small"),
          "--extended needs a standard or full library")
    tags = SMALL
    if extended:
        tags += STANDARD
        if tier == "full":
            tags += FULL
    source = {row["id"]: row["request"] for row in manifest.generate(tier)}
    check([source[t]["players"] for t in tags] == list(range(2, 10)) * (len(tags)//8),
          "must cover every table size")
    for i, tag in enumerate(tags):
        q = source[tag]
        base = dict(q, hero="AsKh", inspect=True, adaptive=True, seed=SEED,
                    max_samples=samples, budget_ms=2000)
        # First use on each server is cold. Neither the holding nor the
        # independent evaluation seed belongs to the policy identity.
        yield tag, "first", True, base
        yield tag, "suits", True, dict(base, hero="AcKd", seed=807923+i, training_seed=SEED)
        answer = manifest.move(manifest.C)
        if manifest.replay(q)[1]["legal"]["check"]:
            answer = dict(action="check", to=0)
        changed = dict(base, hero="9h8h", seed=7246159+i, training_seed=SEED, answer=answer)
        del changed["inspect"]
        yield tag, "answer", True, changed
        if i in (0, 2, 4):
            yield tag, "range", True, dict(q, hero="AdQs", seed=405843+i, training_seed=SEED,
                                          adaptive=True, inspect=True, range_samples=RANGE_SAMPLES)
    # Matching cards and evaluation seeds alone must never return the library
    # fit. Flip each part of the public key in isolation on a cheap fixture.
    for tag, kind, patch in (
        (SMALL[0], "implicit_training", dict(seed=71)),
        (SMALL[1], "explicit_training", dict(training_seed=71)),
        (SMALL[2], "new_price", dict(include_to=20)),
        (SMALL[1], "new_history", dict(history=[manifest.move(25)])),
    ):
        q = dict(source[tag], hero="AsKh", inspect=True, adaptive=True, seed=SEED,
                 max_samples=samples, budget_ms=2000)
        q.update(patch)
        yield tag, kind, False, q


def post(conn, endpoint, query):
    start = perf_counter_ns()
    conn.request("POST", "/api/study/" + endpoint, encode(query), {"Content-Type": "application/json"})
    response = conn.getresponse()
    data = response.read()
    elapsed = perf_counter_ns() - start
    check(response.status == 200, f"{endpoint}: HTTP {response.status} {data[:200]!r}")
    return json.loads(data, object_pairs_hook=distinct), elapsed


def check_catalog(conn, rows):
    catalog, _ = post(conn, "preflop_library", {})
    check(catalog["count"] == len(rows) == len(catalog["entries"])
          and catalog["training_seed"] == SEED and catalog["train_samples"] == 65536,
          "server loaded wrong catalog")
    for row, entry in zip(rows, catalog["entries"], strict=True):
        actors, p = manifest.replay(row["request"])
        check(entry == dict(row, actors=actors, actor=p["actor"], pot=p["pot"]),
              "catalog differs from public index")


def measure(conn, tag, query, hit):
    data, elapsed = post(conn, "preflop_drill", query)
    actors, position = manifest.replay(query)
    choices = manifest.expected_menu(query, position)
    check(data["actors"] == actors and data["position"] == position and data["hero"] == query["hero"]
          and data["choices"] == choices, f"{tag}: wrong public decision")
    check(data.get("answer") == query.get("answer") and data.get("inspected") == query.get("inspect"),
          "wrong answer protocol")
    field = "range_eval" if "range_samples" in query else "adaptive"
    check(field in data and "adaptive_error" not in data, f"{tag}: no {field}: {data.get('adaptive_error')}")
    policy = data[field]
    check((policy.get("policy_source") == "library" if hit else "policy_source" not in policy),
          f"{tag}: unexpected policy source for {field}")
    if field == "adaptive":
        verify_policy(tag, query, data, require_breakdown=True, require_switches=True)
    info = dict(http_ns=elapsed, elapsed_ms=policy.pop("elapsed_ms"), source=policy.pop("policy_source", None))
    info["sha256"] = digest(encode(policy))
    return info, policy


def collect(binary, library, samples, extended):
    meta, rows = read_index(library)
    trials = list(plan(meta["tier"], samples, extended))
    exe = digest(binary.read_bytes())
    records, tables, bodies = [], {}, {}
    with manifest.local_server(binary, "--no-preflop-library", timeout=120) as disabled, \
            manifest.local_server(binary, "--preflop-library", str(library.resolve()), timeout=120) as enabled:
        check_catalog(disabled, [])
        check_catalog(enabled, rows)
        for tag, kind, hit, query in trials:
            before, a = measure(disabled, tag, query, False)
            after, b = measure(enabled, tag, query, hit)
            compare(f"{tag} {kind}", a, b)
            records.append(dict(id=tag, kind=kind, request=query, disabled=before, enabled=after))
            table = a.pop("table")
            key = digest(encode(table))
            tables[key] = table
            bodies[before["sha256"]] = dict(table=key, body=a)
            if kind == "first" or not hit or kind == "range":
                print(f"{tag} {kind} match, {before['elapsed_ms']:.1f} / {after['elapsed_ms']:.1f} ms",
                      flush=True)
    check(digest(binary.read_bytes()) == exe and read_index(library)[0] == meta, "inputs changed")
    return dict(format="preflop_library_parity_v1", binary_sha256=exe, library=meta,
                samples=samples, extended=extended, records=records, evidence=dict(tables=tables, models=bodies))


def check_matrix(q, model, trained):
    check(model["method"] == "preflop_range" and model["samples_per_class"] == RANGE_SAMPLES
          and len(model["table"]) == 169 and {r["class"] for r in model["table"]} == CLASSES,
          "missing range estimates")
    table = {r["class"]: r for r in trained}
    rows = model["table"]
    check(near(math.fsum(r["reach"] for r in rows), 1.), "wrong range mass")
    count = len(manifest.expected_menu(q, manifest.replay(q)[1]))
    for row in rows:
        check(all(row[k] == table[row["class"]][k] for k in ("frequencies", "before_adjustment")),
              "range fit differs from single-hand fit")
        check(len(row["ev"]) == len(row["se"]) == len(row["difference_se"]) == count
              and all(len(r) == count for r in row["difference_se"]), "range axes")
        check(near(row["mix_ev"], math.fsum(p*x for p, x in zip(row["frequencies"], row["ev"]))),
              "class EV mismatch")
    for k in ("ev", "frequencies"):
        for j in range(count):
            check(near(model[k][j], math.fsum(r["reach"]*r[k][j] for r in rows)), "range weighting")
    check(near(model["mix_ev"], math.fsum(r["reach"]*r["mix_ev"] for r in rows)), "range EV mismatch")


def summarize(report):
    meta = report["library"]
    check(report["format"] == "preflop_library_parity_v1"
          and meta["public_sha256"] == manifest.PUBLIC_DIGEST[meta["tier"]], "version or manifest drift")
    for sha in (report["binary_sha256"], meta["index_sha256"]):
        check(len(sha) == 64 and bytes.fromhex(sha).hex() == sha, "missing fingerprint")
    trials = list(plan(meta["tier"], report["samples"], report["extended"]))
    tables = report["evidence"]["tables"]
    models = report["evidence"]["models"]
    check(set(tables) == {row["table"] for row in models.values()} and
          all(digest(encode(t)) == h for h, t in tables.items()), "missing or changed tables")
    records = report["records"]
    check({r["disabled"]["sha256"] for r in records} == set(models), "missing or unused models")
    trained = {}
    for row, (tag, kind, hit, q) in zip(records, trials, strict=True):
        check(row["id"] == tag and row["kind"] == kind and encode(row["request"]) == encode(q),
              "incorrect trial order or query")
        key = row["disabled"]["sha256"]
        model = dict(models[key]["body"], table=tables[models[key]["table"]])
        check("elapsed_ms" not in model and "policy_source" not in model and
              digest(encode(model)) == key == row["enabled"]["sha256"], "model hash mismatch")
        for side in ("disabled", "enabled"):
            info = row[side]
            check(info["source"] == ("library" if hit and side == "enabled" else None),
                  "unexpected source")
            check(info["http_ns"] > 0 and math.isfinite(info["elapsed_ms"]) and info["elapsed_ms"] >= 0,
                  "invalid timing")
        check(model["training_seed"] == q.get("training_seed", q["seed"])
              and model["seed"] == q["seed"] and model["train_samples"] == 65536
              and model["adjustment_per_class"] == 256, "wrong seeds or fit budget")
        if kind == "range":
            check_matrix(q, model, trained[tag])
            continue
        if kind == "first":
            trained[tag] = model["table"]
        if hit:
            check(encode(trained[tag]) == encode(model["table"]), "redraw changed policy")
        else:
            check(encode(trained[tag]) != encode(model["table"]), "changed input reused policy")
        check(model["method"] == "preflop_mccfr" and model["samples"] == q["max_samples"]
              and len(model["table"]) == 169 and {r["class"] for r in model["table"]} == CLASSES
              and sum(r["visits"] for r in model["table"]) == 65536, "incomplete strategy")
        expected = manifest.expected_menu(q, manifest.replay(q)[1])
        check([dict(action=a["action"], to=a["to"]) for a in model["actions"]] == expected,
              "menu changed")
        check_switches(model)
    timings = {}
    for kind in ("first", "suits", "answer", "range"):
        group = [r for r in records if r["kind"] == kind]
        timings[kind] = {
            side: dict(median_http_ms=median(r[side]["http_ns"] for r in group)/1e6,
                       median_model_ms=median(r[side]["elapsed_ms"] for r in group))
            for side in ("disabled", "enabled")
        }
    return dict(positions=len(trained), comparisons=len(trials), hits=sum(t[2] for t in trials),
                misses=sum(not t[2] for t in trials), ranges=sum(t[1] == "range" for t in trials),
                range_samples=RANGE_SAMPLES, timings=timings,
                measured_sha256=digest(encode(records)),
                notes=["Identical model fields except elapsed_ms and independently verified policy_source.",
                       "One paired run. Timing includes concurrent host load. Suits, answer and range reuse fits.",
                       "Checks storage fidelity and online equivalence, not strategy quality."])


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--binary", type=Path)
    parser.add_argument("--library", type=Path)
    parser.add_argument("--samples", type=int, help="adaptive evaluation groups (default 2000)")
    parser.add_argument("--extended", action="store_true")
    parser.add_argument("--output", type=Path)
    parser.add_argument("--verify", type=Path, help="recheck archived evidence offline")
    args = parser.parse_args()
    if args.verify:
        if args.output or args.extended or args.samples is not None:
            parser.error("--verify only reads a completed report")
        report = json.loads(args.verify.read_bytes(), object_pairs_hook=distinct)
        if args.binary:
            check(digest(args.binary.read_bytes()) == report["binary_sha256"], "wrong executable")
        if args.library:
            check(read_index(args.library)[0] == report["library"], "wrong library")
        check(encode(report["summary"]) == encode(summarize(report)), "report differs from evidence")
    else:
        if args.binary is None and "POKERLAB_BIN" in os.environ:
            args.binary = Path(os.environ["POKERLAB_BIN"])
        if args.binary is None or args.library is None:
            parser.error("provide --library and --binary or POKERLAB_BIN")
        if args.output and args.output.exists():
            parser.error("choose a new output path")
        report = collect(args.binary, args.library, 2000 if args.samples is None else args.samples, args.extended)
        report["summary"] = summarize(report)
        if args.output:
            with args.output.open("xb") as f:
                f.write(encode(report) + b"\n")
    print(json.dumps(report["summary"], indent=2))


if __name__ == "__main__":
    main()
