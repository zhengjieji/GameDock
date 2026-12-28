"""Publish only the registered public menu records from an offline build.

Run the native --verify-preflop-library first. These checks cover the
publication boundary and do not substitute for decoding a policy in Rust.
"""
import argparse
from pathlib import Path
import hashlib
import json
import re
import sys
import zipfile


def ensure(ok, why):
    if not ok:
        raise ValueError(str(why))


def digest_file(path):
    h = hashlib.sha256()
    with path.open("rb") as f:
        for block in iter(lambda: f.read(1 << 20), b""):
            h.update(block)
    return h.hexdigest()


def members(source):
    index = source / "library.json"
    ensure(index.is_file() and not index.is_symlink() and index.stat().st_size <= 48 << 20, index)
    data = json.loads(index.read_bytes())
    ensure(set(data) == {"version", "model", "training_seed", "train_samples", "entries"}
           and data["version"] == 1 and data["training_seed"] == 42 and data["train_samples"] == 65536
           and data["model"] == "riverroom-nlhe-adaptive-v27-r2", "model mismatch")
    entries = data["entries"]
    ensure(0 < len(entries) <= 16384, "wrong number of library spots")
    # Never redistribute names, paths, public lines or extra personal fields
    # supplied by a local player. Only the project's deterministic positions
    # are part of the downloadable editions.
    tier = {32: "small", 256: "standard", 2560: "full"}.get(len(entries))
    ensure(tier, "expected a published panel")
    sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
    try:
        from build_preflop_library import generate
        expected = generate(tier)
    finally:
        sys.path.pop(0)
    paths = {"library.json": index}
    for row, spot in zip(entries, expected, strict=True):
        ensure(set(row) == {"spot", "key", "bytes", "sha256", "cells"}
               and row["spot"] == spot, "unexpected position")
        key = row["key"]
        ensure(re.fullmatch("[0-9a-f]{64}", key), "invalid key")
        name = key + ".rrpf"
        path = source / name
        ensure(name not in paths and not path.is_symlink() and path.is_file(), name)
        ensure(72 < row["bytes"] == path.stat().st_size <= (64 << 20) + 72, name)
        blob = path.read_bytes()
        ensure(blob.startswith(b"RRPF\0\0\0\1" + bytes.fromhex(key))
               and hashlib.sha256(blob[72:]).digest() == blob[40:72]
               and hashlib.sha256(blob).hexdigest() == row["sha256"], name)
        paths[name] = path
    return paths


def archive(source, output, verify=False):
    paths = members(source)
    if not verify:
        with zipfile.ZipFile(output, "x", zipfile.ZIP_DEFLATED, compresslevel=3) as z:
            for name, path in paths.items():
                z.write(path, "preflop-library/" + name)
    with zipfile.ZipFile(output) as z:
        ensure(z.namelist() == ["preflop-library/" + name for name in paths], "member list")
        for name, path in paths.items():
            item = z.getinfo("preflop-library/" + name)
            ensure(item.file_size == path.stat().st_size and z.read(item) == path.read_bytes(), name)
    print(json.dumps(dict(records=len(paths)-1, bytes=output.stat().st_size, sha256=digest_file(output),
                          index_sha256=digest_file(paths["library.json"]))))


if __name__ == "__main__":
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("source", type=Path)
    p.add_argument("output", type=Path)
    p.add_argument("--verify", action="store_true")
    args = p.parse_args()
    archive(args.source, args.output, args.verify)
