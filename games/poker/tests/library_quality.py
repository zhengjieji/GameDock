"""Independent-deal check of the preflop library's first action.

  python -B tests/library_quality.py --binary ./pokerlab --library target/preflop-library --samples 1024 --output quality.json
  python -B tests/library_quality.py --verify quality.json

每类先用 A 选估值最高的行动，再用 B 的独立发牌和范围占比计算相对库内混合策略
的收益差。只改变当前这一次选择，后续所有人沿用同一套策略。正值表示这张新表在
留出发牌上赚得更多。反向复算共用两批牌，不能把两个方向当成独立重复。此处看的是
给定场景和模型内的偏离收益，无法推断实战胜率、全局最优性或 exploitability。
"""
import argparse
from itertools import combinations
import json
import math
import os
from pathlib import Path

from library_parity import (check_catalog, digest, distinct, encode, manifest, measure,
                            read_index)
from preflop_policy import CLASSES, check, near


# Frozen before measuring. Every size from heads-up through nine seats, including
# a shove, short stacks, unbalanced buy-ins, cold calls and user-specified raises.
PANEL = ("hu-10-first", "three-sb-vs-btn-85", "sdk-4-sb-19", "ante-5-sb-jam",
         "cash-6-btn-hj-100", "uneven-7-bb-face", "uneven-8-sb-flat", "cash-9-btn-flat")
STREAMS = {256: (307_610_141, 413_215_747), 1024: (517_105_017, 691_313_773)}
SHARED = ("class", "frequencies", "before_adjustment")
FORMAT = "preflop_library_quality_v1"


def plan(samples):
    source = {row["id"]: row["request"] for row in manifest.generate("small")}
    for n, tag in enumerate(PANEL, 2):
        q = source[tag]
        check(q["players"] == n, "changed seat sweep")
        yield dict(id=tag, request=dict(q, adaptive=True, inspect=True, hero="AsKh",
                                       training_seed=42, range_samples=samples),
                   choices=manifest.expected_menu(q, manifest.replay(q)[1]),
                   seeds=[base + 131_071*n for base in STREAMS[samples]])


def pack(policy):
    # Preserve the hash of the complete model before removing the shared columns
    # and redundant diagonal/upper triangle. Reconstruct and verify on every read.
    fit, values = [], []
    for item in policy["table"]:
        row = item.copy()
        fit.append({k: row.pop(k) for k in SHARED})
        row["difference_se"] = [line[:i] for i, line in enumerate(row["difference_se"])]
        values.append(row)
    return fit, dict(policy, table=values)


def expand(fit, values):
    rows = []
    for common, item in zip(fit, values["table"], strict=True):
        check(set(common) == set(SHARED) and common.keys().isdisjoint(item), "wrong shared fields")
        lower = item["difference_se"]
        n = len(lower)
        check(all(len(line) == i for i, line in enumerate(lower)), "wrong triangle")
        d = [[0.0 if i == j else lower[max(i, j)][min(i, j)] for j in range(n)] for i in range(n)]
        rows.append({**common, **item, "difference_se": d})
    return dict(values, table=rows)


def collect(binary, library, samples):
    meta, rows = read_index(library)
    exe = digest(binary.read_bytes())
    cases = []
    with manifest.local_server(binary, "--preflop-library", str(library.resolve()), timeout=120) as conn:
        check_catalog(conn, rows)
        for spec in plan(samples):
            case = dict(spec, batches=[])
            for seed in spec["seeds"]:
                info, p = measure(conn, spec["id"], dict(spec["request"], seed=seed), True)
                fit, values = pack(p)
                check(encode(case.setdefault("fit", fit)) == encode(fit), "redraw changed strategies")
                case["batches"].append(dict(info=info, values=values))
            cases.append(case)
            print(spec["id"], "both matrices collected", flush=True)
    check(digest(binary.read_bytes()) == exe and read_index(library)[0] == meta, "inputs changed")
    return dict(format=FORMAT, binary_sha256=exe, library=meta, samples=samples, cases=cases)


def dot(weights, values):
    return math.fsum(w*x for w, x in zip(weights, values, strict=True))


def correction(freq, d):
    return math.fsum(freq[i]*freq[j]*d[i][j]**2 for i, j in combinations(range(len(freq)), 2))


def validate(case, batch, seed):
    info, q = batch["info"], case["request"]
    p = expand(case["fit"], batch["values"])
    check(info["sha256"] == digest(encode(p)) and info["source"] == "library", "model or source drift")
    check(p["method"] == "preflop_range" and p["seed"] == seed and p["training_seed"] == 42
          and p["train_samples"] == 65536 and p["adjustment_per_class"] == 256
          and p["samples_per_class"] == q["range_samples"]
          and p["reach_samples"] == (8192 if q["history"] else 0), "wrong fit or evaluation")
    rows, n = p["table"], len(case["choices"])
    # At five seats 378 covers the only active opponent (327) and hence has
    # the same continuation as shoving. Check both columns, rank only once.
    pos = manifest.replay(q)[1]
    cover = max(s["bet"]+s["stack"] for i, s in enumerate(pos["seats"])
                if i != pos["actor"] and s["state"] == "active")
    jam = case["choices"].index({"action": "all_in", "to": 0})
    reps = [jam if c["action"] == "raise_to" and c["to"] >= cover else i
            for i, c in enumerate(case["choices"])]
    check(p["representative_indices"] == reps, "wrong effective actions")
    check(len(rows) == 169 and {row["class"] for row in rows} == CLASSES, "incomplete matrix")
    reach = [r["reach"] for r in rows]
    check(all(0 <= w <= 1 for w in reach) and near(math.fsum(reach), 1), "wrong class mass")
    for r in rows:
        f, ev, se, d = (r[k] for k in ("frequencies", "ev", "se", "difference_se"))
        for policy in (f, r["before_adjustment"]):
            check(len(policy) == n and all(0 <= x <= 1 for x in policy)
                  and near(math.fsum(policy), 1), "invalid action probabilities")
        check(len(ev) == len(se) == len(d) == n and min(se) >= 0 and r["mix_se"] >= 0,
              "bad moments")
        check(ev[0] == se[0] == 0 and case["choices"][0]["action"] == "fold", "fold baseline drift")
        for i, j in combinations(range(n), 2):
            check(0 <= d[i][j] <= se[i]+se[j]+1e-7 and d[i][j] >= abs(se[i]-se[j])-1e-7,
                  "impossible paired error")
        check(near(dot(f, ev), r["mix_ev"]) and
              near(dot(f, (s*s for s in se))-correction(f, d), r["mix_se"]**2),
              "mixed EV or paired covariance mismatch")
    for field in ("ev", "frequencies"):
        check(len(p[field]) == n and all(near(v, dot(reach, (r[field][j] for r in rows)))
                                        for j, v in enumerate(p[field])), "bad aggregate")
    check(near(dot(reach, (r["mix_ev"] for r in rows)), p["mix_ev"]), "wrong range EV")
    keep = [i for i, j in enumerate(reps) if i == j]
    out = []
    for r in rows:
        for i, j in enumerate(reps):
            if i != j:
                check(r["frequencies"][i] == r["before_adjustment"][i] == 0 and
                      all(r[k][i] == r[k][j] for k in ("ev", "se", "difference_se")),
                      "inconsistent equivalent action")
        out.append(dict(reach=r["reach"], mix_ev=r["mix_ev"], ev=[r["ev"][i] for i in keep],
                        frequencies=[r["frequencies"][i] for i in keep],
                        difference_se=[[r["difference_se"][i][j] for j in keep] for i in keep]))
    return out


def leader(row):
    # Use the first maximum in the original menu, including for exact ties.
    v = row["ev"]
    return max(range(len(v)), key=v.__getitem__)


def separated(row):
    i = leader(row)
    return all(row["ev"][i]-v > 2*row["difference_se"][i][j]
               for j, v in enumerate(row["ev"]) if i != j)


def score(selection, test, bb):
    benefits, variances, reweighted, naive = [], [], [], []
    for a, b in zip(selection, test, strict=True):
        i = leader(a)
        delta = (b["ev"][i] - b["mix_ev"]) / bb
        benefits.append(b["reach"] * delta)
        reweighted.append(a["reach"] * delta)
        naive.append(a["reach"] * (a["ev"][i] - a["mix_ev"]) / bb)
        # Var(X_i - p.X) = sum_j p_j Var(X_i-X_j)
        #                  - sum_{j<k} p_j p_k Var(X_j-X_k).
        # All terms refer to sample means from the same deals within b.
        p, d = b["frequencies"], b["difference_se"]
        var = dot(p, (x*x for x in d[i])) - correction(p, d)
        check(var >= -1e-8, "negative paired contrast variance")
        variances.append((b["reach"]/bb)**2 * max(0., var))
    mix = math.fsum(b["reach"] * b["mix_ev"] for b in test) / bb
    gain = math.fsum(benefits)
    return dict(mix_bb=mix, selected_bb=mix+gain, gain_bb=gain,
                conditional_se_bb=math.sqrt(math.fsum(variances)),
                gain_with_selection_reach_bb=math.fsum(reweighted),
                in_sample_gain_bb=math.fsum(naive))


def rank(a, b):
    # Equal weighting of unordered action pairs within a class. An exact tie
    # with a non-tie counts as disagreement, two exact ties count as agreement.
    def order(row, i, j):
        v = row["ev"]
        return (v[i] > v[j]) - (v[i] < v[j])
    pairs = list(combinations(range(len(a["ev"])), 2))
    return sum(order(a, i, j) == order(b, i, j) for i, j in pairs) / len(pairs)


def metrics(a, b, bb):
    same, clear, pairs, tv = [], [], [], []
    for x, y in zip(a, b, strict=True):
        w = (x["reach"] + y["reach"]) / 2
        tv.append(abs(x["reach"]-y["reach"]) / 2)
        same.append(w * (leader(x) == leader(y)))
        clear.append(w * (separated(x) and separated(y)))
        pairs.append(w * rank(x, y))
    return dict(a_to_b=score(a, b, bb), b_to_a=score(b, a, bb),
                same_top=math.fsum(same), pair_order_agreement=math.fsum(pairs),
                both_separated=math.fsum(clear), reach_tv=math.fsum(tv))


def aggregate(cases):
    n = len(cases)
    result = {k: math.fsum(row[k] for row in cases)/n
              for k in ("same_top", "pair_order_agreement", "both_separated", "reach_tv")}
    for direction in ("a_to_b", "b_to_a"):
        rows = [case[direction] for case in cases]
        m = {k: math.fsum(row[k] for row in rows)/n for k in rows[0] if k != "conditional_se_bb"}
        m["conditional_se_bb"] = math.sqrt(math.fsum(r["conditional_se_bb"]**2 for r in rows))/n
        loo = [(math.fsum(r["gain_bb"] for r in rows) - x["gain_bb"])/(n-1) for x in rows]
        m["leave_one_out_bb"] = [min(loo), max(loo)]
        result[direction] = m
    return result


def summarize(report):
    meta = report["library"]
    check(report["format"] == FORMAT and report["samples"] in STREAMS
          and meta["public_sha256"] == manifest.PUBLIC_DIGEST[meta["tier"]], "wrong protocol")
    for h in (report["binary_sha256"], meta["index_sha256"]):
        check(len(h) == 64 and bytes.fromhex(h).hex() == h, "bad fingerprint")
    cases = {}
    for case, spec in zip(report["cases"], plan(report["samples"]), strict=True):
        check(encode(spec) == encode({k: case[k] for k in spec}), "changed scenario or seeds")
        a, b = [validate(case, batch, seed)
                for batch, seed in zip(case["batches"], spec["seeds"], strict=True)]
        cases[spec["id"]] = metrics(a, b, spec["request"]["bb"])
    return dict(evidence_sha256=digest(encode({k: v for k, v in report.items() if k != "summary"})),
                equal_spot_mean=aggregate(list(cases.values())), by_spot=cases,
                notes=[
                    "A chooses each class's highest EV (first on ties). B measures BB gain over the library "
                    "mix using B reach. B to A reuses both batches and is not an independent replication.",
                    "Paired SE conditions on the chosen actions, estimated reach, fit and fixed continuations. "
                    "It covers only independent evaluation deals by class and spot. No refit or model uncertainty.",
                    "Selection-reach gain varies only weights. In-sample gain reuses selection deals and is optimistic.",
                    "Rank statistics merge equivalent wagers and weight each class by mean reach. Both separated means each leader beats every "
                    "other choice by over two paired SE in its own batch, a descriptive cutoff without multiplicity adjustment.",
                    "Only the immediate decision changes. Eight fixed spots are equally weighted. "
                    "No claims about exploitability or external win rates."])


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--binary", type=Path)
    parser.add_argument("--library", type=Path)
    parser.add_argument("--samples", type=int, choices=tuple(STREAMS))
    parser.add_argument("--output", type=Path)
    parser.add_argument("--verify", type=Path, help="read and verify a saved report offline")
    args = parser.parse_args()
    if args.verify:
        if args.samples or args.output:
            parser.error("--verify only reads an existing report")
        report = json.loads(args.verify.read_bytes(), object_pairs_hook=distinct)
        if args.binary:
            check(digest(args.binary.read_bytes()) == report["binary_sha256"], "wrong executable")
        if args.library:
            check(read_index(args.library)[0] == report["library"], "wrong library")
        check(encode(report["summary"]) == encode(summarize(report)), "changed evidence or summary")
    else:
        binary = args.binary or os.getenv("POKERLAB_BIN")
        if not binary or not args.library or not args.output or args.output.exists():
            parser.error("provide --binary or POKERLAB_BIN, --library and an unused --output")
        report = collect(Path(binary), args.library, args.samples or 256)
        report["summary"] = summarize(report)
        with args.output.open("xb") as f:
            f.write(encode(report) + b"\n")
    print(json.dumps(report["summary"]["equal_spot_mean"], indent=2, allow_nan=False))


if __name__ == "__main__":
    main()
