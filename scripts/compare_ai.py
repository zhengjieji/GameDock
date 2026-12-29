"""Compare the working tree's AI with a pinned release on paired deals.

Run from a clone containing the baseline commit, with the locked Cargo dependencies
already cached. Use --control to run the old policy on both sides as a symmetry check.
"""
import argparse
from pathlib import Path
import shutil
import subprocess
import tempfile


ROOT = Path(__file__).resolve().parents[1]
BASES = {
    "5667575": "56675751960d5da7d15b7b71b22691b216011d86",
    "473bf00": "473bf00e8f44a31782a6e9b8ec4097ebeaee572f",
    "d1000f5": "d1000f5ab2694af0f95746f61c0cdf2252c440ad",
}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--pairs", type=int, default=2080, help="deal count, ideally a multiple of 52")
    parser.add_argument("--seed", type=int, default=72198346)
    parser.add_argument("--baseline", choices=["v0.4.0", "v0.3.0", *BASES], default="v0.4.0")
    parser.add_argument("--target-dir", type=Path, help="Reuse dependencies across comparison runs")
    parser.add_argument("--control", action="store_true", help="play the baseline against itself")
    args = parser.parse_args()
    if not 0 < args.pairs < 2**31 or not 0 <= args.seed < 2**64:
        parser.error("Expected a positive 31-bit deal count and an unsigned 64-bit seed.")

    release = {"v0.4.0": "5667575", "v0.3.0": "473bf00"}.get(args.baseline, args.baseline)
    ref = BASES[release]
    legacy = ref == BASES["d1000f5"]
    print(f"baseline={ref}", flush=True)

    def original(file):
        return subprocess.check_output(["git", "show", f"{ref}:src/{file}"], cwd=ROOT)

    with tempfile.TemporaryDirectory(prefix="guandanlab-ai-") as tmp:
        stage = Path(tmp)
        for name in ("Cargo.toml", "Cargo.lock"):
            shutil.copyfile(ROOT / name, stage / name)
        with (stage / "Cargo.toml").open("a", encoding="utf-8") as manifest:
            manifest.write("\n[features]\nlegacy = []\n")
        src = stage / "src"
        src.mkdir()
        for name in ("cards.rs", "game.rs", "ai.rs"):
            shutil.copyfile(ROOT / "src" / name, src / name)
        shutil.copytree(ROOT / "src" / "ai", src / "ai")
        (src / "old.rs").write_bytes(original("ai.rs"))
        if not legacy:
            (src / "old").mkdir()
            files = ["plan.rs", "table.rs"]
            if release == "5667575":
                files.append("endgame.rs")
            for name in files:
                (src / "old" / name).write_bytes(original(f"ai/{name}"))
        shutil.copyfile(ROOT / "scripts" / "compare_ai.rs", src / "main.rs")
        command = [
            "cargo", "run", "--quiet", "--offline", "--locked", "--release",
            "--target-dir", str(args.target_dir.resolve() if args.target_dir else stage / "target"),
        ]
        if legacy:
            command.extend(["--features", "legacy"])
        command.extend(["--", str(args.pairs), str(args.seed)])
        if args.control:
            command.append("--control")
        subprocess.run(command, cwd=stage, check=True)


if __name__ == "__main__":
    main()
