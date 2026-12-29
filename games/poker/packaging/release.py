"""Package an explicit target built with cargo build --release --target TRIPLE."""
import argparse
import hashlib
import json
import re
import shutil
import subprocess
import tarfile
import tempfile
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
DIST = ROOT / "dist"
PLATFORMS = {"source": "source", "x86_64-pc-windows-gnu": "Windows-x64",
             "x86_64-pc-windows-msvc": "Windows-x64", "x86_64-unknown-linux-musl": "Linux-x64",
             "x86_64-unknown-linux-gnu": "Linux-x64-gnu",
             "aarch64-apple-darwin": "macOS-arm64", "x86_64-apple-darwin": "macOS-x64"}
VERSION = next(line.split('"')[1] for line in (ROOT / "apps/arena-server/Cargo.toml").read_text().splitlines()
               if line.startswith("version = "))


def output(*args):
    return subprocess.check_output(args, cwd=ROOT, encoding="utf-8").strip()


def notices(dest, triple):
    info = json.loads(output("cargo", "metadata", "--format-version", "1", "--locked",
                             "--filter-platform", triple))
    lines = ["Third-party notices for " + triple, output("rustc", "-V"), ""]
    for pkg in info["packages"]:
        if pkg["source"] is None:
            continue
        folder = Path(pkg["manifest_path"]).parent
        name = pkg["name"] + "-" + pkg["version"]
        lines.append(f"{name}   {pkg['license']}")
        files = [p for p in folder.iterdir() if p.is_file() and
                 p.name.upper().startswith(("LICENSE", "COPYING", "COPYRIGHT", "NOTICE"))]
        # The import-library crate omits the monorepo license files. Source
        # those exact notices from its locked parent in the same repository.
        if not files and name == "winapi-x86_64-pc-windows-gnu-0.4.0":
            parent = next(p for p in info["packages"] if p["name"] == "winapi"
                          and p["version"] == "0.3.9" and p["repository"] == pkg["repository"]
                          and p["license"] == pkg["license"])
            files = [Path(parent["manifest_path"]).parent / notice
                     for notice in ("LICENSE-MIT", "LICENSE-APACHE")]
        if not files:
            raise RuntimeError(f"Missing license for {name}")
        (dest / name).mkdir(parents=True)
        for path in files:
            shutil.copyfile(path, dest / name / path.name)
    std = Path(output("rustc", "--print", "sysroot")) / "share/doc/rust"
    shutil.copyfile(std / "COPYRIGHT-library.html", dest / "COPYRIGHT-library.html")
    shutil.copytree(std / "licenses", dest / "licenses")
    if "musl" in triple:
        shutil.copyfile(ROOT / "packaging/musl-COPYRIGHT.txt", dest / "musl-COPYRIGHT.txt")
    (dest / "INDEX.txt").write_text("\n".join(lines) + "\n", encoding="utf-8")


def binary_guide(data):
    """Keep links to bundled material. Identify paths in the separate source ZIP."""
    data = data.replace(b"(../apps/arena-server/openapi.json)", b"(openapi.json)")
    return re.sub(
        rb"\[([^\]\n]+)\]\((?:\.\./)?((?:apps/|tests/|scripts/|packaging/|platform/|crates/|\.github/|Cargo\.toml)[^)]*)\)",
        lambda m: b"[" + m[1] + b"](https://github.com/zhengjieji/PokerLab/blob/main/" + m[2] + b")", data)


def package(triple):
    DIST.mkdir(exist_ok=True)
    linux = "linux" in triple
    unix = linux or "darwin" in triple
    name = f"PokerLab-v{VERSION}-{PLATFORMS[triple]}"
    archive = DIST / (name + (".tar.gz" if unix else ".zip"))
    with tempfile.TemporaryDirectory(dir=DIST) as work:
        base = Path(work) / name
        base.mkdir()
        for filename in ("LICENSE", "README.md", "README.zh-CN.md", "CONTRIBUTING.md",
                         "CONTRIBUTING.zh-CN.md", "SECURITY.md", "SECURITY.zh-CN.md"):
            shutil.copyfile(ROOT / filename, base / filename)
        for folder in ("docs", "sdk"):
            shutil.copytree(ROOT / folder, base / folder,
                            ignore=shutil.ignore_patterns("__pycache__", "*.pyc", ".DS_Store",
                                                         ".env*", "*.egg-info", "build", "node_modules", "*-seat.json"))
        (base / "deploy").mkdir()
        for filename in ("Caddyfile", "compose.yaml", "README.md", "smoke.py", "accounts.py",
                         "secured.yaml", "secure_smoke.py", "backup.py", "README.zh-CN.md"):
            shutil.copyfile(ROOT / "deploy" / filename, base / "deploy" / filename)
        shutil.copyfile(ROOT / "apps/arena-server/openapi.json", base / "docs/openapi.json")
        if triple == "source":
            # The hub's account database and keys must never enter a release.
            for item in ("README.md", "README.zh-CN.md", "requirements.txt", "auth_store.py",
                         "init_owner.py", "server.py", "web/index.html", "web/auth.css",
                         "web/auth.js", "web/client.js", "tests/test_auth.py", "tests/stack.py",
                         "tests/auth-ui.cjs", "tests/journey.cjs"):
                dest = base / "platform" / item
                dest.parent.mkdir(parents=True, exist_ok=True)
                shutil.copyfile(ROOT / "platform" / item, dest)
            for filename in (".dockerignore", ".gitattributes", ".gitignore", "Cargo.lock", "Cargo.toml",
                             "Dockerfile", "compose.yaml"):
                shutil.copyfile(ROOT / filename, base / filename)
            for folder in (".github", "apps", "crates", "tests", "packaging", "scripts"):
                shutil.copytree(ROOT / folder, base / folder,
                                ignore=shutil.ignore_patterns("__pycache__", "*.pyc", ".DS_Store", ".env*", "*.egg-info", "build", "node_modules"))
        else:
            for guide in base.rglob("*.md"):
                guide.write_bytes(binary_guide(guide.read_bytes()))
            exe = "pokerlab" if unix else "pokerlab.exe"
            shutil.copyfile(ROOT / "target" / triple / "release" / exe, base / exe)
            from preflop_pack import members
            books = base / "preflop-library"
            books.mkdir()
            for filename, source in members(ROOT / "target/preflop-library").items():
                shutil.copyfile(source, books / filename)
            notices(base / "notices", triple)
            if 'musl' in triple:
                shutil.copyfile(ROOT / "packaging/Dockerfile.binary", base / "Dockerfile")
                shutil.copyfile(ROOT / "compose.yaml", base / "compose.yaml")
        if unix:
            def permissions(entry):
                entry.mode = 0o755 if entry.isdir() or entry.name == name + "/pokerlab" else 0o644
                entry.uid = entry.gid = 0
                entry.uname = entry.gname = ""
                return entry
            with tarfile.open(archive, "w:gz") as f:
                f.add(base, arcname=name, filter=permissions)
        else:
            with zipfile.ZipFile(archive, "w", zipfile.ZIP_DEFLATED) as f:
                for p in sorted(base.rglob("*")):
                    if p.is_file():
                        f.write(p, p.relative_to(work))
    print(hashlib.sha256(archive.read_bytes()).hexdigest(), archive.name)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("targets", choices=PLATFORMS, nargs="+")
    for target in parser.parse_args().targets:
        package(target)
