"""Multi-job CUDA, wide ranges, fallbacks and all-in runouts."""
import json
from itertools import combinations
from pathlib import Path
import random
import sys

from checkpoints import Checkpoints


def check(case, output):
    with case.server():
        records = []
        rng = random.Random(649245)
        for street, hands, count in [(3, 32, 24), (4, 128, 30), (5, 480, 60)]:
            board = ["Qs", "Jd", "2h", "4d", "3s"][:street]
            deck = [r+s for r in "23456789TJQKA" for s in "cdhs" if r+s not in board]
            combos = [x+y for x, y in combinations(deck, 2)]
            q = dict(board=board, oop=rng.sample(combos, hands), ip=rng.sample(combos, hands),
                     threads=4, bets=[50] if street == 3 else [40, 85],
                     stack=40 if street == 3 else 120, pot=101, root_only=True,
                     iterations=count, algorithm="dcfr", allow_all_in=True)
            cfgs = [dict(q, backend=b) for b in ["cpu", "cuda", "cuda", "auto"]]
            jobs = [case.submit(x) for x in cfgs]
            cpu, gpu, duplicate, auto = (case.wait(j) for j in jobs)
            case.assertEqual(gpu["source"], "cuda")
            case.assertEqual(auto["source"], "cpu" if street == 5 else "cuda")
            for x in ("nodes", "gap", "oop_ev"):
                case.assertEqual(gpu["result"][x], duplicate["result"][x])
            left, right = cpu["result"], gpu["result"]
            delta = max(abs(x-y) for row, other in zip(left["nodes"][0]["combos"], right["nodes"][0]["combos"])
                        for x, y in zip(row["strategy"], other["strategy"]))
            result = dict(street=street, range_size=hands, pairs=left["pairs"], nodes=left["node_count"],
                          max_frequency_delta=delta, ev_delta=abs(left["oop_ev"]-right["oop_ev"]),
                          gap_delta=abs(left["gap"]-right["gap"]), automatic=auto["source"],
                          bytes=right["gpu"]["workspace_bytes"])
            print(result, flush=True)
            case.assertLess(delta, .005)
            case.assertLess(result["ev_delta"], .001)
            case.assertLess(result["gap_delta"], .01)
            records.append(result)
        output.write_text(json.dumps(records, indent=2)+"\n")


if __name__ == "__main__":
    check(Checkpoints(), Path(sys.argv[1]))
