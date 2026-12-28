"""Check evaluation of the same on-disk fits on three native targets.

  python -B tests/library_portable.py --binary ./pokerlab --library target/preflop-library --output host.json
  python -B tests/library_portable.py --compare win.json gnu.json musl.json --output portable.json
  python -B tests/library_portable.py --verify portable.json

Run capture natively on each OS. Every query must be a library hit. The
portable archive stores identical answers just once. Offline checks reconstruct
the full untimed range model, including paired errors, for each binary. No
rounding or tolerance when counting differences in the decoded API numbers.
This does not compare fresh training, measure speed or test strategy strength.
"""
import argparse
from itertools import combinations
import json
from pathlib import Path
import platform
import sys

from library_parity import (check_catalog, digest, distinct, encode, manifest, measure,
                            read_index)
from library_quality import PANEL, check, expand, leader, pack, plan, validate


FORMAT = "preflop_library_portable_v1"
TARGETS = ("windows", "linux-gnu", "linux-musl")


def load(path):
    return json.loads(path.read_bytes(), object_pairs_hook=distinct)


def identify(binary):
    data = binary.read_bytes()
    if sys.platform == "win32":
        check(data.startswith(b"MZ"), "expected a Windows executable")
        target = "windows"
    else:
        check(sys.platform == "linux" and data.startswith(b"\x7fELF"), "expected Linux ELF")
        if b"GLIBC_" in data and b"ld-linux-" in data:
            target = "linux-gnu"
        else:
            check(b"musl" in data and b"GLIBC_" not in data, "unrecognized Linux build")
            target = "linux-musl"
    return dict(target=target, machine=platform.machine(), system=platform.system(),
                release=platform.release(), binary_sha256=digest(data))


def fingerprint(directory):
    meta, rows = read_index(directory)
    entries = load(directory / "library.json")["entries"]
    policies = {}
    for entry in entries:
        tag = entry["spot"]["id"]
        if tag in PANEL:
            key = entry["key"]
            check(len(key) == 64 and bytes.fromhex(key).hex() == key, "invalid policy key")
            fit = (directory / (key + ".rrpf")).read_bytes()
            check(len(fit) == entry["bytes"] and digest(fit) == entry["sha256"], "changed fit")
            policies[tag] = entry["sha256"]
    check(set(policies) == set(PANEL), "missing fit")
    return dict(meta, policies=policies), rows


def questions(samples):
    # The first independent evaluation stream of the fixed quality panel.
    for spec in plan(samples):
        yield dict(id=spec["id"], choices=spec["choices"],
                   request=dict(spec["request"], seed=spec["seeds"][0]))


def capture(binary, library, samples):
    host = identify(binary)
    meta, rows = fingerprint(library)
    cases, evidence = [], {}
    with manifest.local_server(binary, "--preflop-library", str(library.resolve()), timeout=120) as conn:
        check_catalog(conn, rows)
        for spec in questions(samples):
            tag, q = spec["id"], spec["request"]
            info, policy = measure(conn, tag, q, True)
            fit, values = pack(policy)
            key = info["sha256"]
            evidence[key] = dict(fit=fit, values=values)
            cases.append(dict(spec, source=info["source"], sha256=key))
            print(host["target"], tag, key[:12], flush=True)
    check(identify(binary) == host and fingerprint(library)[0] == meta, "inputs changed")
    return dict(format=FORMAT, samples=samples, library=meta,
                captures=[dict(host=host, cases=cases)], evidence=evidence)


def compare(left, right):
    metrics = {}

    def observe(name, label, a, b):
        # Distinguish signed zero even when the absolute error is zero.
        diff = float(a).hex() != float(b).hex()
        s = metrics.setdefault(name, dict(count=0, unequal=0, max_abs=0))
        s["count"] += 1
        s["unequal"] += int(diff)
        if diff and ("example" not in s or abs(a-b) > s["max_abs"]):
            s.update(max_abs=abs(a-b), example=dict(at=label, left=a, right=b))

    def vector(name, label, a, b):
        for i, (x, y) in enumerate(zip(a, b, strict=True)):
            observe(name, [*label, i], x, y)

    changed_models, changed_top, changed_orders = [], 0, 0
    for tag in PANEL:
        a, b = left[tag], right[tag]
        if encode(a) != encode(b):
            changed_models.append(tag)
        for k in ("frequencies", "ev"):
            vector("range_" + k, [tag], a[k], b[k])
        observe("range_mix_ev", [tag], a["mix_ev"], b["mix_ev"])
        reps = [i for i, j in enumerate(a["representative_indices"]) if i == j]
        for x, y in zip(a["table"], b["table"], strict=True):
            check(x["class"] == y["class"], "different class ordering")
            key = [tag, x["class"]]
            for k in ("reach", "mix_ev", "mix_se"):
                observe(k, key, x[k], y[k])
            for k in ("frequencies", "before_adjustment", "ev", "se"):
                vector(k, key, x[k], y[k])
            for i, (u, v) in enumerate(zip(x["difference_se"], y["difference_se"], strict=True)):
                vector("difference_se", [*key, i], u[:i], v[:i])
            pair = [[row["ev"][i] for i in reps] for row in (x, y)]
            def rank(values):
                return [(values[i] > values[j]) - (values[i] < values[j])
                        for i, j in combinations(range(len(values)), 2)]
            changed_orders += int(rank(pair[0]) != rank(pair[1]))
            changed_top += int(leader({"ev": pair[0]}) != leader({"ev": pair[1]}))
    return dict(changed_models=changed_models, classes=169*len(PANEL),
                changed_ev_leader=changed_top, changed_ev_ranking=changed_orders, fields=metrics)


def summarize(doc):
    meta, evidence = doc["library"], doc["evidence"]
    check(doc["format"] == FORMAT and doc["samples"] in (256, 1024)
          and meta["public_sha256"] == manifest.PUBLIC_DIGEST[meta["tier"]]
          and set(meta["policies"]) == set(PANEL), "changed library or protocol")
    models, used, binaries = {}, set(), set()
    for capture in doc["captures"]:
        host = capture["host"]
        target = host["target"]
        check(target in TARGETS and target not in models and host["binary_sha256"] not in binaries
              and host["system"] == ("Windows" if target == "windows" else "Linux"),
              "duplicate binary or unexpected platform")
        binaries.add(host["binary_sha256"])
        models[target] = {}
        for row, spec in zip(capture["cases"], questions(doc["samples"]), strict=True):
            check(encode({k: row[k] for k in spec}) == encode(spec), "changed input")
            key = row["sha256"]
            item = evidence[key]
            info = dict(source=row["source"], sha256=key)
            validate(dict(spec, fit=item["fit"]), dict(info=info, values=item["values"]),
                     spec["request"]["seed"])
            models[target][row["id"]] = expand(item["fit"], item["values"])
            used.add(key)
    for h in [*binaries, meta["index_sha256"], *meta["policies"].values()]:
        check(len(h) == 64 and bytes.fromhex(h).hex() == h, "malformed fingerprint")
    check(len(models) in (1, 3) and used == set(evidence), "incomplete or surplus evidence")
    pairs = {a + "_vs_" + b: compare(models[a], models[b])
             for a, b in combinations(TARGETS, 2) if a in models and b in models}
    return dict(capture_sha256=digest(encode({k: v for k, v in doc.items() if k != "summary"})),
                targets=list(models), policy_hits=len(models)*len(PANEL), unique_models=len(used),
                pairs=pairs, notes=[
                    "EV and SE use chips. Frequencies and reach use 0..1. Examples identify spot, "
                    "class where applicable and zero-based action indices. Paired SE counts one triangle.",
                    "All queried columns count, including equivalent wagers. Rankings count representatives "
                    "only. First maximum wins exact ties. Changed ranking includes a change in ties.",
                    "Exact API numbers after JSON decoding, excluding elapsed_ms. Same stored fits and "
                    "evaluation seeds. No claim about training on a different platform."])


def verify(path):
    raw = load(path)
    check(encode(summarize(raw)) == encode(raw["summary"]), "stored comparison or evidence changed")
    return raw


def merge(paths):
    reports = [verify(p) for p in paths]
    first = reports[0]
    evidence, captures = {}, []
    for doc in reports:
        check(len(doc["captures"]) == 1 and doc["library"] == first["library"]
              and doc["samples"] == first["samples"], "need single captures with one library and budget")
        evidence.update(doc["evidence"])
        captures.extend(doc["captures"])
    captures.sort(key=lambda item: TARGETS.index(item["host"]["target"]))
    return dict(format=FORMAT, library=first["library"], samples=first["samples"],
                captures=captures, evidence=evidence)


def main():
    p = argparse.ArgumentParser(description=__doc__)
    mode = p.add_mutually_exclusive_group(required=True)
    mode.add_argument("--binary", type=Path)
    mode.add_argument("--compare", type=Path, nargs=3, metavar=("WIN", "GNU", "MUSL"))
    mode.add_argument("--verify", type=Path)
    p.add_argument("--library", type=Path)
    p.add_argument("--samples", type=int, choices=(256, 1024))
    p.add_argument("--output", type=Path)
    args = p.parse_args()
    if args.verify and args.output:
        p.error("--verify is read-only")
    if not args.binary and (args.library or args.samples):
        p.error("--library and --samples apply to capture only")
    if args.output and args.output.exists():
        p.error("choose a new output file")
    if args.binary:
        if not args.library or not args.output:
            p.error("capture requires --library and --output")
        doc = capture(args.binary, args.library, args.samples or 256)
    elif args.compare:
        doc = merge(args.compare)
    else:
        doc = verify(args.verify)
    if not args.verify:
        doc["summary"] = summarize(doc)
        if args.output:
            with args.output.open("xb") as f:
                f.write(encode(doc) + b"\n")
    print(json.dumps(doc["summary"], indent=2, allow_nan=False))


if __name__ == "__main__":
    main()
