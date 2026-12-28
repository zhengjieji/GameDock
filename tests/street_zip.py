#!/usr/bin/env python3
"""Cross-check independent extraction and zero-extraction training results.

No archive is extracted or modified here. The reference is produced by
street_integrity.py from a separate workstation with an ordinary library.
"""
import argparse
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing, contextmanager
from hashlib import sha256
from http.client import HTTPConnection
import json
from pathlib import Path
import statistics
import struct
import subprocess
import sys
import tempfile
from time import perf_counter, sleep
from uuid import uuid4
from zipfile import ZIP_STORED, ZipFile

from pack_flops import api
from street_integrity import PACK, LIB, digest, local_server, require, sha


def metadata(path):
    with ZipFile(path) as z, path.open("rb") as source:
        root = path.stem + "/"
        names = set(z.namelist())
        require(len(names) == len(z.namelist()) and root + "streets.json" in names, "unexpected members")
        require(len(z.comment) == 56 and z.comment[:8] == b"RRST\x01\r\n\x1a", "bad footer")
        pos, length = struct.unpack("<QQ", z.comment[8:24])
        source.seek(pos)
        body = source.read(length)
        require(sha256(body).digest() == z.comment[-32:] and body == z.read(root + "streets.json"),
                "directory mismatch")
        listed = json.loads(body)
        members = {i["entry"]: i for i in listed}
        require(len(members) == len(listed) and len(names) == len(listed)*3+3, "wrong membership")
        for key, info in members.items():
            for ext in ("rrcp", "seek"):
                span = info[ext]
                file = z.getinfo(root + "practice-library/" + key + "." + ext)
                require(file.compress_type == ZIP_STORED and file.file_size == span["length"], "bad file")
                source.seek(file.header_offset)
                header = source.read(30)
                n, extra = struct.unpack("<HH", header[26:30])
                require(header[:4] == b"PK\x03\x04" and file.header_offset+30+n+extra == span["offset"],
                        "manifest does not point to member data")
        return members


def damaged_examples(binary, item):
    """Generate tiny test-only fixtures in a private temporary directory."""
    attempts = 0
    with tempfile.TemporaryDirectory() as temp:
        bad = Path(temp) / "bad.zip"
        cases = [[], [item, item], [dict(item, projection="a"*64)],
                 [dict(item, entry="x")], [dict(item, seek=dict(item["seek"], offset=2**64-1))],
                 [dict(item, rrcp=dict(item["rrcp"], length=2**32))]]
        for entries in cases:
            fixture = json.loads(json.dumps(entries))
            for r in fixture:
                for i, ext in enumerate(("seek", "rrcp")):
                    if r[ext]["offset"] < 2**63:
                        r[ext]["offset"] = 60+i*64
                    if r[ext]["length"] < 2**32:
                        r[ext]["length"] = 40
            data = json.dumps(fixture).encode("ascii")
            with ZipFile(bad, "w") as z:
                z.writestr("pad", bytes(256))
                z.writestr("streets.json", data)
                z.comment = b"RRST\x01\r\n\x1a" + struct.pack("<QQ", z.start_dir-len(data), len(data)) + sha256(data).digest()
            res = subprocess.run([str(binary.resolve()), "--bind", "127.0.0.1:0", "--street-pack", str(bad)],
                                 cwd=temp, capture_output=True, timeout=12,
                                 creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
            require(res.returncode != 0 and b"panicked" not in res.stderr and not res.stdout,
                    "invalid directory did not fail cleanly")
            attempts += 1
    return attempts


def compare(port, case, view, item):
    c = HTTPConnection("127.0.0.1", port, timeout=120)
    try:
        start = perf_counter()
        doc = api(c, PACK + "/view", dict(entry=case["entry"], line=case["line"], runout=view["runout"]))
        duration = perf_counter()-start
        result, request, io = doc["result"], doc["request"], doc["io"]
        require(request["save_checkpoint"] is False and request["export_runout"] == view["runout"]
                and result["export_runout"] == view["runout"] and item["rrcp"]["length"] == io["archive_bytes"],
                "wrong street or mode")
        require(len(result["nodes"]) == view["nodes"] and digest(result["nodes"]) == view["sha256"],
                "different hand, action or EV")
        require(all(view[k] == io[k] for k in ("archive_bytes", "read_bytes", "spans")), "wrong IO")
        return dict(entry=case["entry"], runout=view["runout"], seconds=round(duration, 6),
                    sha256=view["sha256"], **io)
    finally:
        c.close()


@contextmanager
def docker_server(binary, path):
    """Verify a locally built static Linux image with one read-only file mount."""
    sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "deploy"))
    from secure_smoke import image_from_binary
    name = "pokerlab-streets-" + uuid4().hex
    with tempfile.TemporaryDirectory() as work:
        image_from_binary(name, binary, Path(work) / "image")
    container = None
    try:
        container = subprocess.check_output([
            "docker", "run", "--pull=never", "--read-only", "--cap-drop=ALL", "-d",
            "--mount", f"type=bind,src={path.resolve()},dst=/streets.zip,readonly",
            "-p", "127.0.0.1::8787", name, "--bind", "0.0.0.0:8787",
            "--street-pack", "/streets.zip", "--no-preflop-library"
        ], text=True).strip()
        binding = subprocess.check_output(["docker", "port", container, "8787/tcp"], text=True).strip()
        host, port = binding.rsplit(":", 1)
        require(host == "127.0.0.1", "expected loopback mapping")
        for attempt in range(80):
            conn = HTTPConnection(host, int(port), timeout=5)
            try:
                if api(conn, "/api/health")["status"] == "ok":
                    break
            except OSError:
                pass
            finally:
                conn.close()
            sleep(.25)
        else:
            raise RuntimeError("container did not reach healthy state")
        with closing(HTTPConnection(host, int(port), timeout=120)) as client:
            yield client
    finally:
        if container:
            subprocess.run(["docker", "rm", "-f", container], check=True, stdout=subprocess.DEVNULL)
        subprocess.run(["docker", "image", "rm", name], check=True, stdout=subprocess.DEVNULL)


def run(binary, path, report, partial, docker):
    members = metadata(path)
    reference = {x["entry"]: x for x in report["entries"]}
    require(set(members) == set(reference) and (partial or len(reference) == 120), "incomplete coverage")
    absent = None
    rejected = 0
    server = docker_server(binary, path) if docker else local_server(
        binary, "--street-pack", str(path.resolve()), "--no-preflop-library", timeout=120)
    with server as c:
        health = api(c, "/api/health")
        require(not health.get("workstation") and not api(c, LIB)["enabled"], "unexpected capabilities")
        catalog = api(c, PACK)["entries"]
        require(len(catalog) == 120 and {r["entry"] for r in catalog if "street_bytes" in r} == set(members),
                "wrong advertised street ids")
        for r in catalog:
            if r["entry"] in members:
                item = members[r["entry"]]
                old = reference[r["entry"]]
                require(r["street_bytes"] == item["rrcp"]["length"] and old["line"] == r["line"],
                        "wrong attachment")
                for ext in ("rrcp", "seek"):
                    require(item[ext]["sha256"] == old["files"][ext]["sha256"], "wrong member digest")
            else:
                absent = r
        first = next(iter(reference.values()))
        payload = dict(entry=first["entry"], line=first["line"], runout=first["views"][0]["runout"])
        board = next(r["board"] for r in catalog if r["entry"] == first["entry"])
        for fields, status in (({"entry": "0"*32},404), ({"line": first["line"]+"-wrong"},409),
                               ({"runout":[]},422), ({"runout":["Ac","Ac"]},422),
                               ({"runout":board[:1]},422), ({"runout":["Ac","Kd","2c"]},422),
                               ({"runout":["XX"]},422)):
            api(c, PACK+"/view", dict(payload, **fields), status)
            rejected += 1
        if absent:
            api(c, PACK+"/view", dict(entry=absent["entry"], line=absent["line"],
                                      runout=[next(v for v in ("As","2d","3c","4h") if v not in absent["board"])]),404)
            rejected += 1
        api(c, LIB+"/view", payload, 403)
        api(c, LIB+"/open", payload, 403)
        rejected += 2
        start = perf_counter()
        with ThreadPoolExecutor(max_workers=4) as pool:
            tasks = [pool.submit(compare, c.port, case, view, members[case["entry"]])
                     for case in reference.values() for view in case["views"]]
            results = [t.result() for t in tasks]
        seconds = perf_counter()-start
    times = sorted(r["seconds"] for r in results)
    count = None if docker else damaged_examples(binary, next(iter(members.values())))
    return dict(version=health["version"], binary_sha256=sha(binary), docker=docker,
                archive=path.name, bytes=path.stat().st_size,
                complete=len(members)==120, entries=len(members), views=len(results), workers=4,
                rejected_requests=rejected, invalid_indexes=count, elapsed_s=round(seconds, 6),
                median_s=statistics.median(times), p95_s=times[(95*len(times)-1)//100], max_s=max(times),
                fetched_bytes=sum(r["read_bytes"] for r in results), full_bytes=sum(r["archive_bytes"] for r in results),
                results=results)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--binary", required=True, type=Path)
    parser.add_argument("--archive", required=True, type=Path)
    parser.add_argument("--reference", required=True, type=Path)
    parser.add_argument("--report", required=True, type=Path)
    parser.add_argument("--partial", action="store_true")
    parser.add_argument("--docker", action="store_true", help="build a disposable image using the musl binary")
    args = parser.parse_args()
    summary = run(args.binary, args.archive, json.loads(args.reference.read_bytes()), args.partial, args.docker)
    args.report.write_text(json.dumps(summary, indent=2, allow_nan=False)+"\n", encoding="utf-8")
    print("PASS", {k:v for k,v in summary.items() if k!="results"})
