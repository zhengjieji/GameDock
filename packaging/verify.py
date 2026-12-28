"""Validate local release archives against the current tree without running them."""
import hashlib
import posixpath
import re
from pathlib import Path, PurePosixPath
import struct
import sys
import tarfile
import zipfile

from release import DIST, PLATFORMS, ROOT, VERSION, binary_guide


def check(condition, message):
    if not condition:
        raise ValueError(message)


def check_macho(data, arm):
    magic, cpu, _, kind, count, size, flags, _ = struct.unpack_from("<8I", data)
    check((magic, cpu, kind) == (0xFEEDFACF, 0x100000C if arm else 0x1000007, 2), "Mach-O target")
    check(flags & 1, "unresolved symbols")
    pos, libraries, signed = 32, [], False
    for _ in range(count):
        cmd, length = struct.unpack_from("<II", data, pos)
        check(length >= 8 and pos + length <= len(data), "load command bounds")
        if cmd == 12:
            start, = struct.unpack_from("<I", data, pos+8)
            libraries.append(data[pos+start:pos+length].split(b"\0")[0].decode())
        if cmd == 0x1D:
            offset, length_sig = struct.unpack_from("<II", data, pos+8)
            signed = length_sig > 0 and offset + length_sig <= len(data)
        pos += length
    check(pos == 32 + size, "load command size")
    check("/usr/lib/libSystem.B.dylib" in libraries, "missing libSystem")
    check(all(s.startswith(("/usr/lib/", "/System/Library/")) for s in libraries), libraries)
    check(not arm or signed, "missing ARM code signature data")
    print("  dylibs", libraries, "signature block", signed)


def verify(triple):
    name = f"PokerLab-v{VERSION}-{PLATFORMS[triple]}"
    is_zip = triple == "source" or "windows" in triple
    path = DIST / (name + (".zip" if is_zip else ".tar.gz"))
    print(path.name)
    if is_zip:
        with zipfile.ZipFile(path) as z:
            check(z.testzip() is None, "CRC")
            entries = [(p.filename, z.read(p)) for p in z.infolist()]
    else:
        with tarfile.open(path, "r:gz") as t:
            entries = []
            for p in t:
                check(p.isfile() or p.isdir(), p.name)
                if p.name == name + "/pokerlab":
                    check(p.mode == 0o755, p.mode)
                entries.append((p.name, None if p.isdir() else t.extractfile(p).read()))
    files = {}
    for filename, data in entries:
        p = PurePosixPath(filename)
        check(p.parts and p.parts[0] == name and ".." not in p.parts
              and "\\" not in filename and ":" not in filename, filename)
        f = p.relative_to(name).as_posix()
        check(f not in files and not f.endswith(("-seat.json", "-account.json", ".pyc", ".env", ".pem", ".key", ".rr1", ".rrcp", ".p12")), f)
        if data is not None:
            files[f] = data
    for f, data in files.items():
        if not f.endswith(".md") or f.startswith("notices/"):
            continue
        original = (ROOT / f).read_bytes()
        check(data == (original if triple == "source" else binary_guide(original)), f)
        for url in re.findall(r"\]\(([^)]*)\)", data.decode("utf-8")):
            local = url.split("#", 1)[0]
            if local and ":" not in local:
                ref = posixpath.normpath(posixpath.join(posixpath.dirname(f), local))
                check(ref in files or any(p.startswith(ref + "/") for p in files),
                      f"{f} links to missing {ref}")
    for base in ("README", "CONTRIBUTING", "SECURITY", "sdk/README", "deploy/README",
                 "docs/API-QUICKSTART", "docs/SOLVER", "docs/ARCHITECTURE", "docs/PRACTICE"):
        for suffix in (".md", ".zh-CN.md"):
            check(files.get(base + suffix), base + suffix)
    for f in ("LICENSE", "deploy/accounts.py", "deploy/backup.py", "deploy/secured.yaml",
              "deploy/compose.yaml", "deploy/Caddyfile", "sdk/pyproject.toml"):
        check(files.get(f) == (ROOT / f).read_bytes(), f)
    for folder in ("examples", "benchmarks", "media"):
        for item in (ROOT / "docs" / folder).rglob("*"):
            if item.is_file() and item.name != ".DS_Store":
                member = item.relative_to(ROOT).as_posix()
                check(files.get(member) == item.read_bytes(), member)
    contract = "apps/arena-server/openapi.json"
    linked = contract if triple == "source" else "docs/openapi.json"
    link = "../" + contract if triple == "source" else "openapi.json"
    check(f"]({link})".encode() in files["docs/API-QUICKSTART.md"], "OpenAPI guide link")
    check(files[linked] == (ROOT / contract).read_bytes(), "OpenAPI contract")
    for sdk_file in ("LICENSE", "test_sdk.py", "test_replay.py", "examples/seat_bot.py", "examples/study.json",
                     "examples/hu-jam.json", "examples/preflop-answer.json", "examples/preflop-drill.json",
                     "examples/preflop-adaptive.json", "examples/preflop-range.json", "examples/review-adaptive.json",
                     "examples/table.json", "examples/range-equity.json", "pokerlab/__init__.py", "pokerlab/__main__.py",
                     "pokerlab/client.py", "pokerlab/history.py", "pokerlab/openpoker.py", "pokerlab/replay.py"):
        member = "sdk/" + sdk_file
        check(files.get(member) == (ROOT / member).read_bytes(), member)
    if triple == "source":
        for f in ("Cargo.toml", "Cargo.lock", "Dockerfile", ".gitattributes", ".gitignore",
                  ".dockerignore", "compose.yaml", "apps/arena-server/src/main.rs",
                  "tests/flop_quality.py", "scripts/build_flop_quality.py"):
            check(f in files, f)
        # Check the complete source tree, including newly added crates, assets and tests.
        for folder in (".github", "apps", "crates", "scripts", "tests", "packaging"):
            for item in (ROOT / folder).rglob("*"):
                relative = item.relative_to(ROOT)
                if any(part in ("__pycache__", "node_modules", "build", ".DS_Store")
                       or part.endswith((".pyc", ".egg-info")) or part.startswith(".env")
                       for part in relative.parts):
                    continue
                if item.is_file():
                    check(relative.as_posix() in files, relative)
        for f, data in files.items():
            source = ROOT / ("apps/arena-server/openapi.json" if f == "docs/openapi.json" else f)
            check(source.read_bytes() == data, f)
    else:
        exe = "pokerlab.exe" if is_zip else "pokerlab"
        from preflop_pack import members
        lib = members(ROOT / "target/preflop-library")
        check({name.removeprefix("preflop-library/") for name in files
               if name.startswith("preflop-library/")} == lib.keys(), "preflop manifest")
        for name, source in lib.items():
            check(files["preflop-library/" + name] == source.read_bytes(), name)
        check(files[exe] == (ROOT / "target" / triple / "release" / exe).read_bytes(), exe)
        check(files[linked] in files[exe], "stale embedded OpenAPI contract")
        for asset in ("flops.bin", "manifest.json", "pairs.bin", "pairs.json", "responses.bin"):
            data = (ROOT / "apps/arena-server/src/jobs/practice/pack" / asset).read_bytes()
            check(data and data in files[exe], "stale embedded practice data " + asset)
        for asset in (ROOT / "apps/web").iterdir():
            if asset.is_file() and asset.suffix in (".html", ".css", ".js", ".json"):
                check(asset.read_bytes() in files[exe], "stale embedded " + asset.name)
        check(files["notices/COPYRIGHT-library.html"], "Rust notice")
        index = files["notices/INDEX.txt"].decode().splitlines()
        check(triple in index[0] and len(index) > 3, "notices index")
        for line in index[3:]:
            prefix = "notices/" + line.split()[0] + "/"
            check(any(f.startswith(prefix) and data for f, data in files.items()), prefix)
        if triple.endswith("linux-gnu"):
            check(files[exe][:4] == b"\x7fELF" and b"libcuda.so.1" in files[exe], "Linux GNU CUDA")
        elif "linux" in triple:
            check(files["deploy/Caddyfile"] == (ROOT / "deploy/Caddyfile").read_bytes(), "Caddy")
            check(files[exe][:4] == b"\x7fELF" and files["notices/musl-COPYRIGHT.txt"], "musl")
            check(files["Dockerfile"] == (ROOT / "packaging/Dockerfile.binary").read_bytes(), "image")
        elif "darwin" in triple:
            check_macho(files[exe], triple.startswith("aarch64"))
        else:
            check(files[exe].startswith(b"MZ"), "PE")
    return f"{hashlib.sha256(path.read_bytes()).hexdigest()}  {path.name}\n"


def verify_wheel(wheel):
    prefix = f"pokerlab_client-{VERSION}.dist-info/"
    with zipfile.ZipFile(wheel) as archive:
        check(archive.testzip() is None, "wheel CRC")
        check(len(set(archive.namelist())) == len(archive.namelist()), "duplicate wheel entries")
        expected = {p.relative_to(ROOT / "sdk").as_posix() for p in
                    (ROOT / "sdk" / "pokerlab").glob("*.py")}
        actual = {p for p in archive.namelist() if not p.startswith(prefix)}
        check(actual == expected, "unexpected SDK wheel contents")
        for rel in sorted(expected):
            check(archive.read(rel) == (ROOT / "sdk" / rel).read_bytes(), rel)
        meta = archive.read(prefix + "METADATA").decode("utf-8").splitlines()
        check("License-Expression: MIT" in meta and f"Version: {VERSION}" in meta, "wheel metadata")
        check(archive.read(prefix + "licenses/LICENSE") == (ROOT / "sdk/LICENSE").read_bytes(), "MIT")
    return f"{hashlib.sha256(wheel.read_bytes()).hexdigest()}  {wheel.name}\n"


if __name__ == "__main__":
    targets = sys.argv[1:] or ["source", "x86_64-pc-windows-gnu", "x86_64-unknown-linux-musl",
                               "x86_64-unknown-linux-gnu", "aarch64-apple-darwin", "x86_64-apple-darwin"]
    checksums = "".join(verify(target) for target in targets)
    wheel = DIST / f"pokerlab_client-{VERSION}-py3-none-any.whl"
    if not sys.argv[1:] and wheel.exists():
        checksums += verify_wheel(wheel)
    print(checksums, end="")
    if not sys.argv[1:]:
        (DIST / f"SHA256SUMS-v{VERSION}").write_bytes(checksums.encode("ascii"))
