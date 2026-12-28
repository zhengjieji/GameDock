"""Compare jam versus the passive alternative within each model over five seeds.

Run after the regular drill test. This is a diagnostic for model sensitivity,
not a statistical test or a requirement that a particular action must win.
"""
import argparse
import hashlib
import json
import os
from pathlib import Path
from statistics import mean, stdev
import subprocess
from urllib.parse import urlsplit

from preflop_drill import Api, DRILL, check, verify_jam


def measure(api, query):
    trials = []
    for seed in range(42, 47):
        req = dict(query, seed=seed, stress=True)
        result = api.call(DRILL, req)
        tested = verify_jam(req, result)
        check(result["evaluation"]["samples"] == req["max_samples"], "partial baseline")
        rows = {r["action"]: r for r in result["evaluation"]["actions"]}
        alt = "check" if "check" in rows else "fold"
        base_delta = rows["all_in"]["ev"] - rows[alt]["ev"]
        stress_delta = tested["ev"] - tested[alt + "_ev"]
        trials.append(dict(seed=seed, baseline=base_delta, alternative=stress_delta,
                           base_all_fold=tested["base_all_fold_frequency"],
                           alternative_all_fold=tested["all_fold_frequency"],
                           reversal=(base_delta > 0) != (stress_delta > 0)))
    return dict(players=query["players"], hero=query["hero"], compared_with=alt, trials=trials,
                reversals=sum(t["reversal"] for t in trials),
                statistics={k: dict(mean=mean(t[k] for t in trials), sd=stdev(t[k] for t in trials))
                            for k in ("baseline", "alternative", "base_all_fold", "alternative_all_fold")})


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path)
    args = parser.parse_args()
    source = Path(__file__).resolve().parents[1] / "docs/examples/preflop-positions.json"
    positions = json.loads(source.read_text(encoding="utf-8"))
    binary = Path(os.environ["POKERLAB_BIN"]).resolve(strict=True)
    with subprocess.Popen([binary, "--bind", "127.0.0.1:0"], stdout=subprocess.PIPE, text=True,
                          env={k: v for k, v in os.environ.items() if not k.startswith("POKERLAB_")},
                          creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0)) as server:
        try:
            addr = urlsplit(server.stdout.readline().split()[1])
            check(addr.hostname == "127.0.0.1" and addr.port, "not a loopback server")
            api = Api(addr.port)
            rows = [measure(api, q) for q in positions]
        finally:
            server.terminate()
    report = dict(binary_sha256=hashlib.sha256(binary.read_bytes()).hexdigest(),
                  positions_sha256=hashlib.sha256(source.read_bytes()).hexdigest(),
                  reversals=sum(r["reversals"] for r in rows), cases=rows)
    if args.output:
        with args.output.open("x", encoding="utf-8") as stream:
            json.dump(report, stream, indent=2, allow_nan=False)
            stream.write("\n")
    print("Within-model jam ranking reversals", report["reversals"], "of", 5 * len(rows))
    for row in rows:
        print(row["players"], row["hero"], row["reversals"], "of 5")


if __name__ == "__main__":
    main()
