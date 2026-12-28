"""Make a portable exercise pack from a verified, closed practice library.

Only include the specific public exercises from build_practice_library.py.
Never copy other files from the directory, including the process lock.
"""
import argparse
import hashlib
import json
import re
import sys
import zipfile
from pathlib import Path

from release import DIST, ROOT, VERSION

sys.path.insert(0, str(ROOT / "scripts"))
from build_practice_library import CASES, require  # noqa: E402
from practice_catalog import definition, public_line  # noqa: E402


def members(folder, report):
    index = folder / "practice.rri"
    data = index.read_bytes()
    require(data[:8] == b"RRPI\x01\r\n\x1a" and hashlib.sha256(data[40:]).digest() == data[8:40],
            "invalid library index")
    catalog = json.loads(data[40:])
    require(not any(catalog.get(k) for k in ("garbage", "garbage_flop", "garbage_seek")), "pending cleanup")
    records = catalog["records"]
    require(len(records) == len(report) == len(CASES) and
            {r["case"] for r in report} == set(CASES), "wrong exercise list")
    entries = {r["entry"]["entry"]: r for r in report}
    require(len(entries) == len(records), "duplicate ID")
    output = {"practice-library/practice.rri": (index, hashlib.sha256(data).digest()),
              "LICENSE": (ROOT / "LICENSE", hashlib.sha256((ROOT / "LICENSE").read_bytes()).digest())}
    for item in records:
        row = item["info"]
        key = row["entry"]
        require(re.fullmatch("[a-f0-9]{32}", key) and key in entries, "invalid entry ID")
        verified = entries.pop(key)
        require(row == verified["entry"] and verified["flop_sha256"] == verified["after"][0]["sha256"],
                "unverified flop")
        name = verified["case"]
        _, board, _ = definition(name)
        version = row["line"].split("~", 1)[0].split("-", 11)[-1]
        require(re.fullmatch(r"rrbook-[0-9]+-[0-9a-f]{16}", version)
                and row["line"] == public_line(name, version) and row["board"] == board,
                "unexpected public line")
        require(0 <= row["mean_gap_pct"] <= .1 and row["mean_gap_pct"] == verified["reopened_gap_pct"]
                and verified["before"] == verified["after"]
                and verified["scoring"]["flop"]["default_pool"]["scoreable"] > 0,
                "unverified exercise or accuracy target missed")
        require(item.get("seek") and item["seek"]["bytes"] > 0, "missing branch index")
        for suffix, size, checksum in (("rrcp", row["bytes"], item["sha256"]),
                                       ("seek", item["seek"]["bytes"], item["seek"]["sha256"]),
                                       ("flop", item["flop"]["bytes"], item["flop"]["sha256"])):
            part = folder / (key + "." + suffix)
            require(part.is_file() and not part.is_symlink() and part.stat().st_size == size,
                    f"invalid archive member {part.name}")
            output["practice-library/" + part.name] = (part, bytes(checksum))
    return output


def pack(folder, report, archive):
    base = archive.stem + "/"
    files = members(folder, json.loads(report.read_bytes()))
    with zipfile.ZipFile(archive, "x", allowZip64=True) as stream:
        for name, (part, _) in files.items():
            stream.write(part, base + name, compress_type=zipfile.ZIP_STORED)
    with zipfile.ZipFile(archive) as stream:
        require(stream.namelist() == [base + name for name in files], "unexpected files in pack")
        for name, (_, checksum) in files.items():
            with stream.open(base + name) as source:
                require(hashlib.file_digest(source, "sha256").digest() == checksum, name)
    with archive.open("rb") as handle:
        sha = hashlib.file_digest(handle, "sha256").hexdigest()
    print(f"{sha}  {archive.name}")
    archive.with_suffix(".zip.sha256").write_text(f"{sha}  {archive.name}\n", encoding="ascii")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--directory", required=True, type=Path)
    parser.add_argument("--report", required=True, type=Path)
    parser.add_argument("--output", type=Path, default=DIST / f"PokerLab-v{VERSION}-Practice-full.zip")
    args = parser.parse_args()
    pack(args.directory, args.report, args.output)
