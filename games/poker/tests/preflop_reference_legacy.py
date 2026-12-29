"""Instrument only the original 0.18.0 sources to run the new HU best-response check."""
import argparse
import hashlib
from pathlib import Path
import zipfile

ROOT = Path(__file__).resolve().parents[1]
STRATEGY = Path("crates/strategy-engine/src")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("archive", type=Path)
    parser.add_argument("dest", type=Path)
    parser.add_argument("--trace", action="store_true", help="Also instrument independent evaluations")
    args = parser.parse_args()
    release = "26f29f078914a99857ad10359916a399ede99293de108d8167299f66af173128"
    if hashlib.sha256(args.archive.read_bytes()).hexdigest() != release:
        parser.error("Expected original PokerLab-v0.18.0-source.zip")
    args.dest.mkdir(exist_ok=False)
    with zipfile.ZipFile(args.archive) as archive:
        root, = [n.removesuffix("Cargo.lock") for n in archive.namelist()
                 if n.endswith("Cargo.lock") and n.count("/") <= 1]
        for member in archive.namelist():
            name = member.removeprefix(root)
            if (name.startswith(("apps/", "crates/")) or name in ("Cargo.toml", "Cargo.lock")) and not name.endswith("/"):
                target = (args.dest/name).resolve()
                if not target.is_relative_to(args.dest.resolve()):
                    raise ValueError("Unexpected path in release")
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_bytes(archive.read(member))

    oracle = STRATEGY/"hu_jam.rs"
    src = (ROOT/oracle).read_text(encoding="utf-8")
    checks = src[src.index("/// Gains in BB"):src.index("#[derive(Deserialize)]")]
    cases = STRATEGY/"book/response/adaptive/tests.rs"
    src = (ROOT/cases).read_text(encoding="utf-8")
    test = src[src.index('#[test]\n#[ignore = "release only: independent'):].replace(
        "Line::root(1).path, i as u8", "Line::root(1).path, g.bucket(1, i)")
    if not checks or "g.bucket(1, i)" not in test:
        raise ValueError("Verify the benchmark and mapping to the legacy response classes")
    for path, addition in [(oracle, checks), (cases, test)]:
        with (args.dest/path).open("a", encoding="utf-8") as dst:
            dst.write("\n"+addition+"\n")

    if args.trace:
        # Keep the old rollout and old cold and fitted policy lookups. Only
        # count branches and cash flow on the original evaluation deals.
        path = STRATEGY/"book/response/adaptive/evaluate.rs"
        evaluator = (ROOT/path).read_text(encoding="utf-8")
        for current, original in [
            ("PostflopRollout::conditioned", "PostflopRollout::new"),
            ("self.prior(&h, line, k, &moves[..n])", "prior(&h, i, d, self.starting_equity(i, k), n)"),
            (".get(&(line.path, k as u8))", ".get(&(line.path, self.bucket(i, k)))"),
        ]:
            if evaluator.count(current) != 1:
                raise ValueError("Review changes to evaluator before using the instrumented version")
            evaluator = evaluator.replace(current, original)
        (args.dest/path).write_text(evaluator, encoding="utf-8", newline="\n")


if __name__ == "__main__":
    main()
