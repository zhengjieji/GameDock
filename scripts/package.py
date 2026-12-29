"""Bundle the native binary, both guides and the license."""
from pathlib import Path
import argparse
import hashlib
import os
import shutil
import tarfile
import tempfile
import tomllib
import zipfile

root = Path(__file__).resolve().parents[1]
parser = argparse.ArgumentParser()
parser.add_argument("binary", type=Path)
parser.add_argument("target")
args = parser.parse_args()
version = tomllib.loads((root / "Cargo.toml").read_text(encoding="utf8"))["package"]["version"]
name = f"GuanDanLab-v{version}-{args.target}"
windows = args.binary.suffix == ".exe"
output = root / "dist"
output.mkdir(exist_ok=True)
archive = output / (name + (".zip" if windows else ".tar.gz"))
with tempfile.TemporaryDirectory() as tmp:
    stage = Path(tmp) / name
    stage.mkdir()
    for file in ["README.md", "README.zh-CN.md", "LICENSE"]:
        shutil.copy2(root / file, stage / file)
    shutil.copytree(root / "docs", stage / "docs")
    shutil.copy2(args.binary, stage / args.binary.name)
    if windows:
        (stage / "Play.cmd").write_bytes(
            b'@echo off\r\ncd /d "%~dp0"\r\nstart "" /b guandanlab.exe\r\n'
            b'timeout /t 1 /nobreak >nul\r\nstart "" http://127.0.0.1:8877/\r\n'
            b'echo Close this window to stop GuanDanLab.\r\npause >nul\r\n'
        )
        with zipfile.ZipFile(archive, "w", zipfile.ZIP_DEFLATED) as z:
            for p in sorted(stage.rglob("*")):
                if p.is_file():
                    z.write(p, p.relative_to(tmp))
        with zipfile.ZipFile(archive) as z:
            assert z.testzip() is None
            assert z.read(name + "/guandanlab.exe") == args.binary.read_bytes()
    else:
        os.chmod(stage / "guandanlab", 0o755)
        with tarfile.open(archive, "w:gz") as tar:
            tar.add(stage, arcname=name)
        with tarfile.open(archive, "r:gz") as tar:
            binary = tar.getmember(name + "/guandanlab")
            assert binary.mode & 0o111
            assert tar.extractfile(binary).read() == args.binary.read_bytes()
print(hashlib.sha256(archive.read_bytes()).hexdigest(), archive.name)
