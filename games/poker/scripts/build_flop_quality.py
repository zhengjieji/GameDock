"""Build compact flop response vectors from the full, read-only curriculum.

Build the Rust exporter with cargo build --release -p pokerlab --example flop_export.
For each record the exporter reconstructs all legal runouts and verifies the
stored profile. This compiler additionally checks the immutable public projection.
"""
import argparse
from concurrent.futures import ThreadPoolExecutor
from hashlib import sha256
import json
from math import fsum, isfinite
from pathlib import Path
from struct import pack
import subprocess
from time import monotonic

ROOT = Path(__file__).resolve().parents[1]
PACK = ROOT / "apps/arena-server/src/jobs/practice/pack"
MAGIC = b"RRBR\x01\r\n\x1a"


def require(condition, reason):
    if not condition:
        raise ValueError(reason)


def catalog():
    for name, manifest in (("flops.bin", "manifest.json"), ("pairs.bin", "pairs.json")):
        buf = memoryview((PACK / name).read_bytes())
        for record in json.loads((PACK / manifest).read_bytes()):
            size = record["info"]["bytes"]
            data, buf = bytes(buf[:size]), buf[size:]
            require(sha256(data).hexdigest() == record["sha256"], "invalid public projection")
            yield record, json.loads(data)
        require(not buf, "extra projection bytes")


def encode(result, response):
    require(set(response) == {str(n["id"]) for n in result["nodes"]}, "incomplete flop")
    out = bytearray()
    for n in result["nodes"]:
        info = response[str(n["id"])]
        require(all(info[k] == n[k] for k in ("actor", "source_id", "board")), "wrong decision")
        gains = info["oop_gain"], info["ip_gain"]
        require(all(isfinite(g) and g >= 0 for g in gains), "invalid gains")
        if n["id"] == 0:
            require(abs(sum(gains)-result["gap"]) < 1e-7, "wrong root gain")
        out.extend(pack("<dd", *gains))
        total = []
        for hand, row in zip(n["combos"], info["rows"], strict=True):
            if not hand["reach"]:
                require(row is None, "unreachable holding")
                continue
            label, own, *values = row
            require(label == hand["combo"] and 0 <= own <= 1 and not hand["locked"], "wrong holding")
            require(all(isfinite(v) and v >= base-1e-8 for v, base in
                        zip(values, hand["action_ev"], strict=True)), "invalid best response")
            total.append(hand["reach"] * (max(values)-hand["ev"]))
            out.extend(pack("<" + "d"*(len(values)+1), own, *values))
        require(abs(fsum(total)-info[n["actor"]+"_gain"]) < 1e-7, "inconsistent weighted gain")
    return out


def build(args):
    index = (args.directory/"practice.rri").read_bytes()
    require(index[:8] == b"RRPI\x01\r\n\x1a" and sha256(index[40:]).digest() == index[8:40], "index")
    records = {r["info"]["entry"]: r for r in json.loads(index[40:])["records"]}
    require(len(records) == 120, "expected the full 120-lesson library")

    def compile_one(item):
        record, original = item
        key, request, result = original
        source = records[key]
        initial = (args.directory/(key+".flop")).read_bytes()
        require(sha256(initial).digest() == bytes(source["flop"]["sha256"]), "initial checksum")
        saved, q, stored = json.loads(initial)
        require(key == saved == record["info"]["entry"] and request == q, "stored request changed")
        for k in ("nodes", "iterations", "oop_ev", "ip_ev", "node_count", "gap", "mean_gap_pct"):
            require(result[k] == stored[k], f"{key}: original solution differs in {k}")
        cache = args.cache/(key+".json") if args.cache else None
        if cache and cache.is_file():
            raw = cache.read_bytes()
        else:
            raw = subprocess.check_output([args.exporter, args.directory, key])
            if cache:
                cache.write_bytes(raw)
        doc = json.loads(raw)
        require(doc["id"] == key and bytes.fromhex(doc["initial"]) == bytes(source["flop"]["sha256"])
                and bytes.fromhex(doc["archive"]) == bytes(source["sha256"]), "wrong checkpoint")
        body = encode(result, doc["flop_quality"])
        header = (bytes.fromhex(record["sha256"]) + bytes.fromhex(doc["initial"]) +
                  bytes.fromhex(doc["archive"]) + pack("<I", len(body)))
        return header + body

    start = monotonic()
    output = bytearray(MAGIC)
    with ThreadPoolExecutor(max_workers=args.workers) as pool:
        for count, record in enumerate(pool.map(compile_one, catalog()), 1):
            output.extend(record)
            if count % 10 == 0:
                print(count, len(output), round(monotonic()-start, 2), flush=True)
    require(count == 120, "missing public lessons")
    print("sha256", sha256(output).hexdigest())
    if args.write:
        args.output.write_bytes(output)
    else:
        require(output == args.output.read_bytes(), "flop response bytes differ")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--directory", required=True, type=Path)
    parser.add_argument("--exporter", required=True, type=Path)
    parser.add_argument("--output", type=Path, default=PACK/"responses.bin")
    parser.add_argument("--workers", type=int, choices=range(1, 5), default=2)
    parser.add_argument("--cache", type=Path, help="local exporter cache, omit for a fresh independent rebuild")
    parser.add_argument("--write", action="store_true", help="write an asset instead of checking it")
    options = parser.parse_args()
    if options.cache:
        options.cache.mkdir(parents=True, exist_ok=True)
    build(options)
