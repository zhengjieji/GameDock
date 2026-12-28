"""Compare release executables, including resumed strategy and exact checkpoint state."""
import argparse
import hashlib
import itertools
import json
import os
from pathlib import Path
import random
import time
from checkpoints import Checkpoints


def normalized(job):
    return {k: v for k, v in job["result"].items() if k != "gpu"}


def trial(test, args):
    base = dict(board=["Jc", "4h", "8d"], pot=100, stack=40, bets=[50], threads=2,
                iterations=15, root_only=True, algorithm="dcfr", save_checkpoint=True)
    deck = [r+s for r in "23456789TJQKA" for s in "cdhs" if r+s not in base["board"]]
    combos = [x+y for x, y in itertools.combinations(deck, 2)]
    rng = random.Random(42731)

    def request(n, backend):
        return dict(base, oop=rng.sample(combos, n), ip=rng.sample(combos, n), backend=backend)

    backends = ["cpu", "cuda"] if args.cuda else ["cpu"]
    configs = {}
    wider = dict(request(320, "cpu"), bets=[], iterations=2, save_checkpoint=False)
    for backend in backends:
        for n in (4, 32, 96):
            q = request(n, backend)
            if n == 4:
                q.update(stack=100, algorithm="cfr_plus", collect_curve=True)
                q["locks"] = [dict(node=0, combo=q["oop"][1], strategy=[.75, .25])]
                q["oop"][0] = dict(combo=q["oop"][0], weight=.314159265)
            configs[f"{backend}-{n}"] = q
    report = dict(old=hashlib.sha256(args.old.read_bytes()).hexdigest(),
                  new=hashlib.sha256(args.new.read_bytes()).hexdigest(), cases={})
    baseline = {}
    os.environ["POKERLAB_BIN"] = str(args.old)
    with test.server():
        for name, q in configs.items():
            job = test.submit(q)
            state = test.wait(job)
            baseline[name] = (state, test.api(f"/{job}/checkpoint"))
        job = test.submit(wider)
        for _ in range(400):
            state = test.api("/"+job)
            if state["status"] == "error":
                break
            time.sleep(.015)
        test.assertIn("Board cache exceeds budget", state.get("error") or "")
    os.environ["POKERLAB_BIN"] = str(args.new)
    with test.server():
        for name, q in configs.items():
            old, checkpoint = baseline[name]
            job = test.submit(q)
            new = test.wait(job)
            test.assertEqual(normalized(old), normalized(new))
            test.assertEqual(checkpoint, test.api(f"/{job}/checkpoint"))
            resume = test.api("/resume?iterations=26", checkpoint, 202)
            continued = test.wait(resume["id"])
            reference = test.wait(test.submit(dict(q, iterations=26)))
            test.assertEqual(normalized(continued), normalized(reference))
            row = dict(checkpoint_bytes=len(checkpoint), nodes=new["result"]["node_count"],
                       unchanged_state=True, resume_matches=True, previous_ms=old["elapsed_ms"],
                       elapsed_ms=new["elapsed_ms"])
            if q["backend"] == "cuda":
                row.update(previous_bytes=old["result"]["gpu"]["workspace_bytes"],
                           new_bytes=new["result"]["gpu"]["workspace_bytes"])
                test.assertLess(row["new_bytes"], row["previous_bytes"])
                test.assertEqual(continued["result"]["gpu"]["iterations"], 11)
            report["cases"][name] = row
            print(name, row, flush=True)
        reference = test.wait(test.submit(wider))
        report["check_only_320"] = dict(pairs=reference["result"]["pairs"], old_rejected=True,
                                        nodes=reference["result"]["node_count"])
        if args.cuda:
            expanded = test.wait(test.submit(dict(wider, backend="cuda")))
            test.assertAlmostEqual(expanded["result"]["oop_ev"], reference["result"]["oop_ev"])
            report["check_only_320"]["workspace_bytes"] = expanded["result"]["gpu"]["workspace_bytes"]
    args.out.write_text(json.dumps(report, indent=2)+"\n")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(__doc__)
    for arg in ("old", "new", "out"):
        parser.add_argument(arg, type=Path)
    parser.add_argument("--cuda", action="store_true")
    trial(Checkpoints(), parser.parse_args())
