"""Compare arrangement structure on identical hands against a prior release.

Run from a clone with the baseline commit and locked Cargo dependencies cached.
Both versions use the same rules, without prior plays or pinned groups.
Flush counts are hands with at least one straight flush. Bombs, low singles
and low pairs count groups. A low rank has comparison strength at most 10.
Proven counts hands with a certified minimum number of groups.
"""
import argparse
from pathlib import Path
import shutil
import subprocess
import tempfile


ROOT = Path(__file__).resolve().parents[1]
BASES = {
    "v0.3.0": "473bf00e8f44a31782a6e9b8ec4097ebeaee572f",
    "d1000f5": "d1000f5ab2694af0f95746f61c0cdf2252c440ad",
}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--hands", type=int, default=320)
    parser.add_argument("--seed", type=int, default=5124017)
    parser.add_argument("--baseline", choices=BASES, default="v0.3.0")
    parser.add_argument("--examples", type=int, default=0, help="Show this many changed deals")
    parser.add_argument("--target-dir", type=Path, help="Reuse dependencies across comparison runs")
    args = parser.parse_args()
    if not 0 <= args.examples <= args.hands:
        parser.error("Example count must be between 0 and the number of hands.")
    if not 0 < args.hands < 2**31 or not 0 <= args.seed < 2**64:
        parser.error("Expected a positive 31-bit hand count and an unsigned 64-bit seed.")

    base = BASES[args.baseline]
    print(f"baseline={args.baseline} ({base})", flush=True)

    def historical(path):
        return subprocess.check_output(["git", "show", f"{base}:src/{path}"], cwd=ROOT)

    with tempfile.TemporaryDirectory(prefix="guandanlab-arrange-") as tmp:
        stage = Path(tmp)
        for name in ("Cargo.toml", "Cargo.lock"):
            shutil.copyfile(ROOT / name, stage / name)
        src = stage / "src"
        src.mkdir()
        for name in ("cards.rs", "arrange.rs"):
            shutil.copyfile(ROOT / "src" / name, src / name)
        shutil.copytree(ROOT / "src" / "arrange", src / "arrange")
        (src / "old.rs").write_bytes(historical("arrange.rs"))
        if args.baseline == "v0.3.0":
            (src / "old").mkdir()
            (src / "old" / "strategy.rs").write_bytes(historical("arrange/strategy.rs"))
        shutil.copyfile(ROOT / "scripts" / "compare_arrange.rs", src / "main.rs")
        target = args.target_dir.resolve() if args.target_dir else stage / "target"
        subprocess.run(
            [
                "cargo", "run", "--offline", "--locked", "--release",
                "--target-dir", str(target), "--", str(args.hands), str(args.seed), str(args.examples),
            ],
            cwd=stage, check=True,
        )


if __name__ == "__main__":
    main()
