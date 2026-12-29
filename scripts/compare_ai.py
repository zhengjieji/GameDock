"""Compare the working tree's AI with d1000f5 on paired deals.

Run from a clone containing the baseline commit, with the locked Cargo dependencies
already cached. Use --control to run the old policy on both sides as a symmetry check.
"""
import argparse
from pathlib import Path
import shutil
import subprocess
import tempfile


ROOT = Path(__file__).resolve().parents[1]
BASE = "d1000f5ab2694af0f95746f61c0cdf2252c440ad"


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--pairs", type=int, default=2080, help="deal count, ideally a multiple of 52")
    parser.add_argument("--seed", type=int, default=72198346)
    parser.add_argument("--control", action="store_true", help="play the baseline against itself")
    args = parser.parse_args()
    if not 0 < args.pairs < 2**31 or not 0 <= args.seed < 2**64:
        parser.error("Expected a positive 31-bit deal count and an unsigned 64-bit seed.")

    baseline = subprocess.check_output(["git", "show", f"{BASE}:src/ai.rs"], cwd=ROOT)
    with tempfile.TemporaryDirectory(prefix="guandanlab-ai-") as tmp:
        stage = Path(tmp)
        for name in ("Cargo.toml", "Cargo.lock"):
            shutil.copyfile(ROOT / name, stage / name)
        src = stage / "src"
        src.mkdir()
        for name in ("cards.rs", "game.rs", "ai.rs"):
            shutil.copyfile(ROOT / "src" / name, src / name)
        shutil.copytree(ROOT / "src" / "ai", src / "ai")
        (src / "old.rs").write_bytes(baseline)
        shutil.copyfile(ROOT / "scripts" / "compare_ai.rs", src / "main.rs")
        command = [
            "cargo", "run", "--offline", "--locked", "--release",
            "--target-dir", str(stage / "target"), "--",
        ]
        command.extend([str(args.pairs), str(args.seed)])
        if args.control:
            command.append("--control")
        subprocess.run(command, cwd=stage, check=True)


if __name__ == "__main__":
    main()
