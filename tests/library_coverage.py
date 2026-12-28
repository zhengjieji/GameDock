"""Ask and answer a blind question in each registered public position over HTTP.

The server must use the shipped fit on the first answer, without a warmup.
The public action line, chips, EV decomposition and paired response paths are
checked before retaining only timing, counts and policy digests. Offline
verification audits the retained data. Run collection again to retest EV.
"""
import argparse
import json
import math
import re
from pathlib import Path

from library_parity import (
    SEED, check, check_catalog, digest, distinct, encode, manifest, measure, post, read_index,
)


def collect(binary, library, samples):
    meta, positions = read_index(library)
    rows = []
    with manifest.local_server(binary, "--preflop-library", str(library.resolve()), timeout=60) as conn:
        check_catalog(conn, positions)
        for i, spot in enumerate(positions):
            q = spot["request"]
            label = spot["id"]
            request = dict(q, deal_seed=45_901_213 + i)
            question, question_ns = post(conn, "preflop_drill", request)
            check(set(question) == {"position", "actors", "hero", "choices"}, f"{label}: answer leakage")
            actors, position = manifest.replay(q)
            choices = manifest.expected_menu(q, position)
            check(question["actors"] == actors and question["position"] == position and
                  question["choices"] == choices, f"{label}: question mismatch")
            choice = next((a for a in choices if a["action"] == "raise_to" and a["to"] == q.get("include_to")),
                          choices[i % len(choices)])
            query = dict(q, answer=choice, hero=question["hero"], seed=940003 + i, training_seed=SEED,
                         max_samples=samples, budget_ms=2000, adaptive=True)
            info, model = measure(conn, label, query, True)
            check(model["training_seed"] == SEED and model["train_samples"] == 65536 and
                  len(model["table"]) == 169, f"{label}: incomplete fit")
            rows.append(dict(id=label, players=q["players"], hero=question["hero"], choice=choice,
                             question_ns=question_ns, **info))
            if len(rows) % 128 == 0:
                print(f"{len(rows)}/{len(positions)}", flush=True)
    return dict(format=1, binary_sha256=digest(binary.read_bytes()), library=meta, samples=samples, rows=rows)


def latency(rows, field):
    times = sorted(row[field] / 1e6 for row in rows)
    return {name: round(times[math.ceil(p * len(times)) - 1], 3)
            for name, p in (("p50", .5), ("p95", .95), ("max", 1.0))}


def summarize(data):
    meta = data["library"]
    rows = data["rows"]
    check(data["format"] == 1 and 8 <= data["samples"] <= 10000, "unexpected report version or samples")
    check(meta["public_sha256"] == manifest.PUBLIC_DIGEST[meta["tier"]], "unexpected public manifest")
    positions = manifest.generate(meta["tier"])
    for i, (spot, row) in enumerate(zip(positions, rows, strict=True)):
        q, cards = spot["request"], row["hero"]
        check(re.fullmatch(r"([2-9TJQKA][cdhs]){2}", cards) and cards[:2] != cards[2:], "invalid deal")
        choices = manifest.expected_menu(q, manifest.replay(q)[1])
        expected = next((a for a in choices if a["action"] == "raise_to" and a["to"] == q.get("include_to")),
                        choices[i % len(choices)])
        check(row["id"] == spot["id"] and row["players"] == q["players"] and row["choice"] == expected,
              "unmatched decision")
        check(row["source"] == "library" and re.fullmatch("[a-f0-9]{64}", row["sha256"]), "missing hit")
        check(0 < row["question_ns"] and 0 <= row["elapsed_ms"] <= row["http_ns"] / 1e6, "timing")
    check(len(rows) == len(positions), "incomplete coverage")
    return dict(hits=len(rows), classes=169*len(rows), evidence_sha256=digest(encode(data)),
                question_ms=latency(rows, "question_ns"), answer_ms=latency(rows, "http_ns"),
                by_players={str(n): latency([r for r in rows if r["players"] == n], "http_ns")
                            for n in range(2, 10)})


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--binary", type=Path)
    parser.add_argument("--library", type=Path)
    parser.add_argument("--samples", type=int)
    group = parser.add_mutually_exclusive_group(required=True)
    group.add_argument("--output", type=Path)
    group.add_argument("--verify", type=Path)
    args = parser.parse_args()
    if args.verify:
        if args.samples is not None:
            parser.error("verification reads the sampling budget from the report")
        data = json.loads(args.verify.read_bytes(), object_pairs_hook=distinct)
        summary = data.pop("summary")
        check(encode(summary) == encode(summarize(data)), "invalid summary")
        if args.binary:
            check(data["binary_sha256"] == digest(args.binary.read_bytes()), "wrong binary")
        if args.library:
            check(data["library"] == read_index(args.library)[0], "wrong index")
    else:
        samples = args.samples if args.samples is not None else 2000
        if not (args.library and args.binary and 8 <= samples <= 10000) or args.output.exists():
            parser.error("provide a binary, library, 8..10000 samples and an unused output path")
        data = collect(args.binary, args.library, samples)
        summary = summarize(data)
        with args.output.open("xb") as f:
            f.write(encode(dict(data, summary=summary)) + b"\n")
    print(json.dumps(summary))
