"""Build and verify the immutable v0.38 flop projections used for practice.

python -B scripts/build-flop-pack.py --source PATH/TO/practice-library
python -B scripts/build-flop-pack.py --check [--source PATH/TO/practice-library]

Without --source, --check independently reconstructs the index from the shipped
bytes and the public solver report. The original multi-GB archives are never
opened. The pack is a concatenation of the unmodified .flop files in report
order. JSON number spellings in those files are preserved byte for byte.
"""

import argparse
from hashlib import sha256
import json
from pathlib import Path
import re


ROOT = Path(__file__).resolve().parents[1]
REPORT = ROOT / "docs/benchmarks/practice-build-0380.json"
OUTPUT = ROOT / "apps/arena-server/src/jobs/practice/pack"
PUBLIC_SHA256 = "d921edf716bb60a5263dacce8a42e292a654f3caa72d2b95c1352e1f8baa2589"
COUNT = 40


def require(condition, message):
    if not condition:
        raise ValueError(message)


def read(path, limit):
    require(not path.is_symlink() and path.is_file(), f"missing or unsafe file {path}")
    with path.open("rb") as stream:
        data = stream.read(limit + 1)
    require(0 < len(data) <= limit, f"invalid file size {path}")
    return data


def compact(value):
    return json.dumps(value, sort_keys=True, separators=(",", ":"), allow_nan=False).encode()


def archive(source, rows):
    index = read(source / "practice.rri", 8 << 20)
    require(index[:8] == b"RRPI\x01\r\n\x1a" and sha256(index[40:]).digest() == index[8:40],
            "invalid practice.rri header or digest")
    entries = json.loads(index[40:])["records"]
    lookup = {entry["info"]["entry"]: entry for entry in entries}
    require(len(entries) == len(lookup) == COUNT, "expected the complete public index")
    for row in rows:
        key = row["entry"]["entry"]
        record = lookup[key]
        require(record["info"] == row["entry"], f"{key} index differs from report")
        data = read(source / (key + ".flop"), 1 << 20)
        attachment = {"bytes": len(data), "sha256": list(sha256(data).digest())}
        require(record["flop"] == attachment, f"{key} incorrect .flop length or SHA-256")
        yield data


def unpack(output):
    data = read(output / "flops.bin", 10 << 20)
    require(sha256(data).hexdigest() == PUBLIC_SHA256, "unexpected public pack SHA-256")
    # Each projection is a compact ASCII JSON array. Decode the stream without
    # trusting lengths, spot counts, offsets or identifiers from the manifest.
    stream = data.decode("ascii")
    decoder = json.JSONDecoder()
    start = 0
    while start < len(data):
        _, end = decoder.raw_decode(stream, start)
        yield data[start:end]
        start = end


def describe(row, raw):
    key, request, result = json.loads(raw)
    info = row["entry"]
    nodes = result["nodes"]
    first = row["after"][0]
    require(key == info["entry"] and row["flop_available"] and
            sha256(compact(nodes)).hexdigest() == row["flop_sha256"] == first["sha256"],
            f"{key} wrong solver projection")
    require(all(request[k] == v for k, v in row["saved_settings"].items()) and
            all(request[k] == info[k] for k in ("board", "pot", "stack")) and
            all(len(request[k]) == info[k] for k in ("oop", "ip")) and
            all(result[k] == info[k] for k in ("iterations", "mean_gap_pct")) and
            request["export_runout"] == result["export_runout"] == [] and
            "save_checkpoint" not in request and
            result["node_count"] == row["nodes"] and nodes[0]["pot"] == info["pot"] and
            result["exported_nodes"] == len(nodes) == first["nodes"] and
            sum(len(node["combos"]) for node in nodes) == first["combos"],
            f"{key} inconsistent solver metadata")
    paths = {0: []}
    spots = []
    for i, node in enumerate(nodes):
        actor = node["actor"]
        require(i == node["id"] and i in paths and node["board"] == info["board"] and
                actor in ("oop", "ip") and len(node["combos"]) == info[actor],
                f"{key} inconsistent node {i}")
        live = sum(hand["reach"] > 0 for hand in node["combos"])
        spots.append(dict(id=i, actor=actor, path=paths[i], combos=live))
        for action in node["actions"]:
            child = action["child"]
            require(not action["runouts"], f"{key} unexpected future cards")
            if child is not None:
                require(i < child < len(nodes) and child not in paths, f"{key} invalid tree")
                paths[child] = paths[i] + [action["label"]]
    return dict(info=dict(info, bytes=len(raw)), spots=spots, sha256=sha256(raw).hexdigest())


def build(source, output, check):
    rows = json.loads(REPORT.read_bytes())
    ids = {row["entry"]["entry"] for row in rows}
    require(len(ids) == len(rows) == COUNT and all(re.fullmatch("[a-f0-9]{32}", key) for key in ids),
            "invalid public report IDs")
    chunks = list(archive(source, rows) if source else unpack(output))
    data = b"".join(chunks)
    # Pin the entire public input, including original range weights and all
    # fields outside the node hashes. Never package another operator's data.
    require(len(chunks) == COUNT and sha256(data).hexdigest() == PUBLIC_SHA256,
            "unexpected public pack SHA-256")
    index = [describe(row, raw) for row, raw in zip(rows, chunks)]
    files = {"flops.bin": data, "manifest.json": compact(index)}
    if not check:
        output.mkdir(parents=True, exist_ok=True)
    for name, value in files.items():
        path = output / name
        require(not path.is_symlink(), f"unsafe output {path}")
        if check:
            require(read(path, len(value)) == value, f"rebuild differs from {path}")
        else:
            path.write_bytes(value)
    spots = [spot for item in index for spot in item["spots"]]
    print(f"entries={len(rows)} spots={len(spots)} combos={sum(s['combos'] for s in spots)} "
          f"bytes={len(data)} sha256={PUBLIC_SHA256}")


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--source", type=Path, help="directory with practice.rri and the public .flop files")
    parser.add_argument("--output", type=Path, default=OUTPUT, help="pack directory")
    parser.add_argument("--check", action="store_true", help="verify the shipped bytes without writing")
    args = parser.parse_args()
    if not args.source and not args.check:
        parser.error("specify --source to rebuild, or --check to verify the bundled files")
    try:
        build(args.source, args.output, args.check)
    except (OSError, ValueError, IndexError, KeyError, TypeError) as exc:
        parser.error(str(exc))


if __name__ == "__main__":
    main()
