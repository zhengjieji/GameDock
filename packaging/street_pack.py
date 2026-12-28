"""Assemble a new, portable street library for the public PokerLab exercises.

The solver assigns a fresh opaque id to every user save. The publisher can bind
a fresh save to the immutable exercise id only after verifying the complete
flop solution. No user archive or original index is ever rewritten.
"""
import argparse
import hashlib
from copy import deepcopy
from hashlib import sha256
import json
from pathlib import Path
import re
import shutil
import struct
import sys
import tempfile
from zipfile import ZipFile, ZIP_STORED

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scripts"))
from build_preflop_library import require
from build_street_library import references, identical, PACK, CASES, BOOK, public_line, encode
from curriculum import PAIRED, binding

MAGIC = b"RRPI\x01\r\n\x1a"
PUBLIC = "d921edf716bb60a5263dacce8a42e292a654f3caa72d2b95c1352e1f8baa2589"


def checked(path, bound, size=None):
    require(path.is_file() and not path.is_symlink(), f"missing or unexpected {path.name}")
    n = path.stat().st_size
    require(0 < n <= bound and (size is None or n == size), f"unexpected length {path.name}")
    return path


def index(folder):
    path = checked(folder / "practice.rri", 8 << 20)
    raw = path.read_bytes()
    require(raw[:8] == MAGIC and sha256(raw[40:]).digest() == raw[8:40], "index hash mismatch")
    doc = json.loads(raw[40:])
    require(not any(doc.get(k) for k in ("garbage", "garbage_flop", "garbage_seek")), "pending recovery")
    records = {}
    ids = set()
    for r in doc["records"]:
        row = r["info"]
        key, line = row["entry"], row["line"]
        require(re.fullmatch("[a-f0-9]{32}", key) and key not in ids and line not in records,
                "invalid or duplicate record")
        require(r.get("flop") and r.get("seek"), "both projections and branch indexes required")
        records[line] = r
        ids.add(key)
    return records


def public():
    data = (PACK / "flops.bin").read_bytes()
    require(sha256(data).hexdigest() == PUBLIC and
            sha256((PACK / "pairs.bin").read_bytes()).hexdigest() == PAIRED, "wrong curriculum")
    offset, legacy = 0, {}
    for row in json.loads((PACK / "manifest.json").read_bytes()):
        info = row["info"]
        raw = data[offset:offset+info["bytes"]]
        require(sha256(raw).hexdigest() == row["sha256"], "flop digest mismatch")
        legacy[info["line"]] = (info, raw)
        offset += len(raw)
    require(len(legacy) == 40 and offset == len(data), "missing original exercise")
    paired = {public_line(name, BOOK, CASES): (name, ref) for name, ref in references().items()}
    require(len(paired) == 80 and legacy.keys().isdisjoint(paired), "duplicate public line")
    return legacy, paired


def file_hash(path):
    with path.open("rb") as f:
        return hashlib.file_digest(f, "sha256").digest()


def files(folder, record):
    row = record["info"]
    for ext, metadata, limit in (("flop", record["flop"], 64 << 20),
                                 ("seek", record["seek"], 112 << 20),
                                 ("rrcp", {"bytes": row["bytes"], "sha256": record["sha256"]}, 10 << 30)):
        path = checked(folder / (row["entry"] + "." + ext), limit, metadata["bytes"])
        yield ext, path, bytes(metadata["sha256"])


def bind(line, record, raw, legacy, paired):
    """Preserve the optimizer and all floating point spellings in the flop file."""
    item = deepcopy(record)
    row = item["info"]
    old = row["entry"]
    require(sha256(raw).digest() == bytes(item["flop"]["sha256"]), "source projection hash")
    require(line == row["line"], "inconsistent line")
    if line in legacy:
        expected, view = legacy[line]
        require(view == raw and row == dict(expected, bytes=row["bytes"]), "unrecognized old exercise")
        require(bytes(item["sha256"]) == binding(view)[0], "wrong original checkpoint")
        return item, raw
    require(line in paired, "line is not in the paired curriculum")
    name, original = paired[line]
    key, req, result = json.loads(raw)
    require(key == old and raw.startswith(b'["' + old.encode("ascii") + b'",'), "invalid projection id")
    # The storage layer omits the transient save flag. /flop adds it back
    # for the caller. Verify both representations without editing the file.
    require(req == original[1], f"{name}: unexpected stored request")
    archive = identical(name, original, dict(req, save_checkpoint=True), result)
    require(bytes(item["sha256"]) == archive, f"{name}: wrong checkpoint")
    require(row["board"] == req["board"] and row["stack"] == req["stack"] and row["pot"] == req["pot"]
            and all(row[s] == len(req[s]) for s in ("oop", "ip"))
            and all(row[s] == result[s] for s in ("iterations", "mean_gap_pct")), "inconsistent index")
    row["entry"] = original[0]
    raw = b'["' + original[0].encode("ascii") + raw[34:]
    require(json.loads(raw) == [original[0], req, result], "non-id bytes changed")
    item["flop"]["sha256"] = list(sha256(raw).digest())
    return item, raw


def assemble(paired_source, previous, target, only=None):
    require(not target.exists() and not target.is_symlink(), "choose a new directory")
    legacy, paired = public()
    wanted = set(only) if only else set(CASES)
    require(wanted and wanted <= set(CASES), "unknown exercise")
    inputs = [(paired_source, {line for line, (name, _) in paired.items() if name in wanted})]
    if previous:
        inputs.append((previous, set(legacy)))
    out, ids = [], set()
    target.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=target.parent) as scratch:
        build = Path(scratch) / "practice-library"
        build.mkdir()
        for folder, lines in inputs:
            records = index(folder)
            require(lines <= records.keys(), f"missing {len(lines-records.keys())} public exercises")
            for line in sorted(lines):
                record = records[line]
                for ext, path, checksum in files(folder, record):
                    if ext == "flop":
                        item, data = bind(line, record, path.read_bytes(), legacy, paired)
                        key = item["info"]["entry"]
                        require(key not in ids, "duplicate stable id")
                        ids.add(key)
                        (build / (key + ".flop")).write_bytes(data)
                    else:
                        dest = build / (key + "." + ext)
                        # Only link immutable solver files in the publisher's
                        # dedicated workspace. Never link the user's old library.
                        if folder == paired_source and folder.stat().st_dev == build.stat().st_dev:
                            try:
                                dest.hardlink_to(path)
                            except OSError:
                                shutil.copyfile(path, dest)
                        else:
                            shutil.copyfile(path, dest)
                        require(file_hash(dest) == checksum, f"{key} {ext} archive corruption")
                out.append(item)
                print(len(out), "bound", key, flush=True)
        payload = encode({"records": out, "garbage": None})
        (build / "practice.rri").write_bytes(MAGIC + sha256(payload).digest() + payload)
        require(len(index(build)) == len(out), "incomplete index")
        build.rename(target)
    print("Ready", len(out), target)


def package(folder, archive, only=None):
    """Write a standard ZIP64 with a checksummed read-only directory.

    A 56-byte ZIP comment points to the final stored member. Its SHA256
    checks the directory against corruption. The operator must still use
    a trusted package, just as with the extracted practice library.
    """
    require(archive.suffix == ".zip" and not archive.exists()
            and not archive.with_suffix(".zip.sha256").exists(), "choose a new zip")
    old, paired = public()
    records = index(folder)
    wanted = ({k for k, (name, _) in paired.items() if name in only}
              if only else old.keys() | paired.keys())
    require(wanted and records.keys() == wanted, "unexpected exercise list")
    projections = {r["info"]["entry"]: r["sha256"] for name in ("manifest", "pairs")
                   for r in json.loads((PACK / (name+".json")).read_bytes())}
    root = archive.stem + "/"
    prefix = root + "practice-library/"
    sources = {prefix+"practice.rri": (folder / "practice.rri", file_hash(folder / "practice.rri")),
               root+"LICENSE": (ROOT / "LICENSE", file_hash(ROOT / "LICENSE"))}
    for line, record in records.items():
        for ext, path, checksum in files(folder, record):
            if ext == "flop":
                item, _ = bind(line, record, path.read_bytes(), old, paired)
                require(record == item, "unbound projection")
            sources[prefix+path.name] = path, checksum
    require(len(sources) == 2+3*len(wanted), "incomplete exercise set")
    with tempfile.TemporaryDirectory(dir=archive.parent) as scratch:
        tmp = Path(scratch) / archive.name
        manifest = {}
        with ZipFile(tmp, "x", compression=ZIP_STORED, allowZip64=True) as out:
            for name, (source, checksum) in sources.items():
                out.write(source, name)
                if source.suffix not in (".seek", ".rrcp"):
                    continue
                key = source.stem
                size = out.getinfo(name).file_size
                row = manifest.setdefault(key, dict(entry=key, projection=projections[key]))
                row[source.suffix[1:]] = dict(offset=out.start_dir-size, length=size,
                                               sha256=checksum.hex())
            body = encode(list(manifest.values()))
            manifest_name = root + "streets.json"
            out.writestr(manifest_name, body)
            out.comment = (b"RRST\x01\r\n\x1a" + struct.pack("<QQ", out.start_dir-len(body), len(body))
                           + sha256(body).digest())
        with ZipFile(tmp, "r") as z:
            require(z.namelist() == list(sources)+[manifest_name] and z.read(manifest_name) == body,
                    "member order or count changed")
            for name, (_, checksum) in sources.items():
                with z.open(name) as stream:
                    require(hashlib.file_digest(stream, "sha256").digest() == checksum, name)
        tmp.rename(archive)
    line = file_hash(archive).hex() + "  " + archive.name
    with archive.with_suffix(".zip.sha256").open("x", encoding="ascii") as f:
        f.write(line + "\n")
    print(line)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--directory", required=True, type=Path)
    parser.add_argument("--paired", type=Path)
    parser.add_argument("--previous", type=Path)
    parser.add_argument("--only", choices=CASES, nargs="+")
    parser.add_argument("--archive", type=Path)
    args = parser.parse_args()
    if args.paired:
        assemble(args.paired, args.previous, args.directory, args.only)
    if args.archive:
        package(args.directory, args.archive, args.only)
    if not args.paired and not args.archive:
        parser.error("supply --paired to assemble or --archive to package")
