"""Cross-fit an alternative opening rule. Refit and redraw use new deals.
No changes to the player's strategy or to the answer key are made here.
"""
import argparse
import hashlib
import json
import os
from pathlib import Path
from statistics import mean

from preflop_policy import CLASSES, DRILL, ROOT, check, server


def cases():
    def read(tag):
        return json.loads((ROOT / "docs/examples" / ("preflop-" + tag + ".json")).read_text("utf-8"))
    for row in read("all-classes"):
        yield "A%02d" % row["players"], row, "AKo"
    yield "R09", next(r for r in read("robustness") if r["hero"] == "AsAh" and r["players"] == 8), "AA"
    yield "D10", read("depth")[9], "JJ"
    yield "BTN", dict(players=9, sb=3, bb=7, ante=2, stacks=[250]*6+[210,250,250],
                      history=[dict(action="fold") for _ in range(4)] +
                      [dict(action="raise_to", to=18), dict(action="call")],
                      hero="AsQh", answer=dict(action="raise_to", to=61)), "KQs"


def study(post, name, q, focus, samples):
    body = dict(q)
    custom = body.pop("answer")["to"]
    body.update(include_to=custom, inspect=True, adaptive=True, range_samples=samples)
    profile, measured = [], []
    menu = None
    for training, seed in [(42, 42), (42, 720195), (782345, 720195)]:
        r, ms = post(DRILL, dict(body, training_seed=training, seed=seed))
        if menu is None:
            menu = r["choices"]
        check(r["choices"] == menu and q["answer"] in menu, "changed action menu")
        m = r["range_eval"]
        check(m["adjustment_per_class"] == 256, "missing separate opening adjustment")
        check(m["training_seed"] == training and m["seed"] == seed, "changed seed")
        check(m["samples_per_class"] == samples and m["train_samples"] == 65536, "changed budget")
        rows = {row["class"]: row for row in m["table"]}
        check(set(rows) == CLASSES and len(m["table"]) == 169, "missing hands")
        check(abs(sum(row["reach"] for row in rows.values())-1) < 1e-10, "range mass")
        for row in rows.values():
            check(abs(sum(row["frequencies"]) - 1) < 1e-10, "invalid frequencies")
            before = row["before_adjustment"]
            check(len(before) == len(menu) and abs(sum(before) - 1) < 1e-10, "invalid original mix")
            check(all(p*p-1e-12 <= q <= 2*p-p*p+1e-12 for p, q in zip(before, row["frequencies"])),
                  "unbounded frequency change")
            check(len(row["ev"]) == len(menu), "incorrect order")
            check(abs(row["mix_ev"] - sum(p * v for p, v in zip(row["frequencies"], row["ev"]))) < 1e-8,
                  "mixture EV")
        profile.append(rows)
        measured.append(dict(training=training, seed=seed, ms=ms, focus=rows[focus],
                             digest=hashlib.sha256(json.dumps(rows, sort_keys=True).encode()).hexdigest()))
    a, b, c = profile
    size = range(len(menu))
    selected = {k: max(size, key=a[k]["ev"].__getitem__) for k in a}
    check(all(a[k]["frequencies"] == b[k]["frequencies"] and
              a[k]["before_adjustment"] == b[k]["before_adjustment"] and b[k]["reach"] == c[k]["reach"]
              for k in a), "unpaired experiment")

    def compare(rows):
        # Change only the first decision. Evaluations B and C use the same
        # new deals. C also uses a fresh continuation for every player.
        mm = original = changed = repeat = before = 0.
        for k, row in rows.items():
            w = row["reach"]
            original += w * sum(a[k]["frequencies"][i] * row["ev"][i] for i in size)
            before += w * sum(a[k]["before_adjustment"][i] * row["ev"][i] for i in size)
            mm += w * row["mix_ev"]
            changed += w * row["ev"][selected[k]]
            repeat += w * (selected[k] == max(size, key=row["ev"].__getitem__))
        return dict(reference_mix_bb=mm / q["bb"], initial_mix_bb=original / q["bb"],
                    before_bb=before / q["bb"], adjustment_gain_bb=(original-before) / q["bb"],
                    forced_bb=changed / q["bb"], gain_bb=(changed-original) / q["bb"],
                    same_top_mass=repeat)

    return dict(id=name, request=body, choices=menu, focus=focus, measurements=measured,
                in_sample=compare(a), redraw=compare(b), refit=compare(c))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--binary", type=Path, default=os.environ.get("POKERLAB_BIN", "target/release/pokerlab"))
    parser.add_argument("--samples", type=int, choices=(256, 1024, 4096), default=1024)
    parser.add_argument("--output", type=Path)
    args = parser.parse_args()
    binary = args.binary.resolve()
    results = []
    with server(binary) as send:
        for case in cases():
            row = study(send, *case, args.samples)
            results.append(row)
            print(row["id"], *(round(row[s]["gain_bb"], 4) for s in ("in_sample", "redraw", "refit")),
                  *(round(run["ms"]) for run in row["measurements"]), flush=True)
    averages = {s: mean(t[s]["gain_bb"] for t in results[:8]) for s in ("in_sample", "redraw", "refit")}
    gains = {s: mean(t[s]["adjustment_gain_bb"] for t in results[:8]) for s in averages}
    print("A02-A09 greedy", averages, "adjustment", gains)
    if args.output:
        args.output.write_text(json.dumps(dict(binary=hashlib.sha256(binary.read_bytes()).hexdigest(),
            deals=3 * 169 * args.samples * len(results), samples=args.samples, rows=results,
            mean_A02_A09=averages, adjustment_A02_A09=gains,
            adjustment_deals_per_fit=169*256), allow_nan=False, indent=2)+"\n", encoding="utf-8")
