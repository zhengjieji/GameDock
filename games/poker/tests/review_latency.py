"""Local release comparison. Run sequentially without other benchmarks or builds."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import statistics
import subprocess
import time
from urllib.parse import urlsplit

from review_explanation import ARCHIVE, post, comparison, check


def table(binary):
    env = dict(os.environ, POKERLAB_BIN=str(binary))
    proc = subprocess.run(["node", "tests/active.cjs", "1600"], env=env, check=True,
                          capture_output=True, text=True, timeout=60)
    data = json.loads(proc.stdout)
    check(data["applied"] == 1600 and not (data["failures"] or data["timeouts"]), "active table failure")
    return {key: data[key] for key in ("version", "requests", "hands", "elapsed_s", "max_samples",
                                        "applied", "timeouts", "failures")} | {"overall": data["groups"]["overall"]}


def compare_review(binary):
    q = dict(json.loads(ARCHIVE.read_bytes())["example"]["q"], budget_ms=2000)
    server = subprocess.Popen([str(binary), "--bind", "127.0.0.1:0"], stdout=subprocess.PIPE, text=True,
                              creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
                              env={k:v for k,v in os.environ.items() if not k.startswith("POKERLAB_")})
    results = []
    try:
        url = urlsplit(server.stdout.readline().split()[1])
        check(url.hostname == "127.0.0.1" and url.port, "loopback required")
        modes = ("plain", "explained", "optimized")
        post(url.port, q, explain=False)
        post(url.port, q)
        post(url.port, dict(q, optimize_sizes=True))
        for i in range(12):
            request = dict(q, seed=q["seed"] + i * 19001)
            order = modes[i%3:] + modes[:i%3]
            if i % 2:
                order = order[::-1]
            record = dict(seed=request["seed"], order=order)
            answers = {}
            for mode in order:
                start = time.perf_counter()
                answer = post(url.port, dict(request, optimize_sizes=mode=="optimized"),
                              explain=mode!="plain")
                duration = 1000 * (time.perf_counter() - start)
                record[mode] = dict(
                    compute_ms=answer["elapsed_ms"], through_json_decode_ms=duration,
                    compact_json_bytes=len(json.dumps(answer, separators=(',', ':')).encode()))
                answers[mode] = answer
            check(answers["optimized"]["sizing"]["status"] == "validated", "incomplete discovery")
            for mode in modes[1:]:
                check(comparison(answers["plain"], answers[mode])["exact"], "changed sample outcomes")
            results.append(record)
    finally:
        server.terminate()
        server.wait(timeout=5)
        server.stdout.close()
    return dict(samples=q["max_samples"], trials=results, medians={
        m:{k:statistics.median(r[m][k] for r in results) for k in results[0][m]}
        for m in modes})


def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument("reference",type=Path)
    parser.add_argument("--output",type=Path,required=True)
    args=parser.parse_args()
    binaries = dict(previous=args.reference.resolve(), current=Path(os.environ["POKERLAB_BIN"]).resolve())
    # Alternate order in blocks. Each invocation uses a new table server.
    trials = []
    for i in range(4):
        for k in (("previous","current") if i%2==0 else ("current","previous")):
            trials.append(dict(build=k, **table(binaries[k])))
    summary = {k:{v:statistics.median(t["overall"]["search"][v] for t in trials if t["build"]==k)
                  for v in ("p50_ms", "p95_ms", "p99_ms")} for k in binaries}
    report=dict(sha256={k:hashlib.sha256(b.read_bytes()).hexdigest() for k,b in binaries.items()},
                table_trials=trials, median_of_table_quantiles=summary, review=compare_review(binaries["current"]))
    args.output.write_text(json.dumps(report, indent=2, allow_nan=False)+"\n", encoding="utf-8")
    print(summary,report["review"]["medians"])


if __name__ == "__main__":
    main()
