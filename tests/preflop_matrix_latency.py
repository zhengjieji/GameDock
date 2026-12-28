"""Local holdout latency for the full preflop range. One process per spot."""
import argparse
import hashlib
import json
import os
from pathlib import Path

from preflop_matrix import cases
from preflop_policy import DRILL, check, server


def measure(binary, tag, query, focus):
    q = dict(query)
    q.update(include_to=q.pop("answer")["to"], seed=42, adaptive=True, inspect=True)
    timed = []
    with server(binary) as post:
        first, ms = post(DRILL, dict(q, range_samples=256))
        learned = [r["frequencies"] for r in first["range_eval"]["table"]]
        for samples in (256, 1024, 4096):
            resp, t = post(DRILL, dict(q, range_samples=samples))
            model = resp["range_eval"]
            if samples == 256:
                check(model["table"] == first["range_eval"]["table"], "repeated evaluation changed")
            check(learned == [r["frequencies"] for r in model["table"]], "changed trained policy")
            item = next(r for r in model["table"] if r["class"] == focus)
            print(tag, samples, round(ms), round(t), round(model["mix_ev"] / q["bb"], 4), flush=True)
            timed.append(dict(samples=samples, http_ms=t, range_mix_chips=model["mix_ev"], focus=item))
        # Read the version after measuring, without priming the cold request.
        version = post.version()
    return version, dict(case=tag, input=q, actions=first["choices"], cold_http_ms=ms, repeat=timed)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    binary = Path(os.environ.get("POKERLAB_BIN", "target/release/pokerlab")).resolve()
    output = [measure(binary, tag, q, focus) for tag, q, focus in cases() if tag in ("A02", "A06", "A09", "BTN")]
    versions = {v for v, _ in output}
    check(len(versions) == 1, "server version changed between spots")
    doc = dict(version=versions.pop(), binary=hashlib.sha256(binary.read_bytes()).hexdigest(),
               description="Local loopback, one run each. New service per case. First 256 includes fitting, "
                           "next three reuse the policy and sample again. HTTP response includes all 169 classes.",
               cases=[case for _, case in output])
    args.output.write_text(json.dumps(doc, indent=2, allow_nan=False)+"\n", encoding="utf-8")
