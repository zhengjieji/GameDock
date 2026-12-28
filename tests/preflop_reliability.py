"""Compare preflop strategy variability and the cost of changing the mix.

  python -B tests/preflop_reliability.py --cases AQO,R01,R04 --repeat 2
  python -B tests/preflop_reliability.py --previous OLD --output new-report.json

Each root policy is scored against fixed action values, including values
estimated under both versions' policies on other seeds. Scores describe the
root mix under these models. Equilibrium and actual winnings remain unknown.
"""
import argparse
import hashlib
from itertools import combinations
import json
import math
import os
from pathlib import Path
from statistics import fmean, pstdev

from preflop_policy import CLASSES, DRILL, ROOT, check, hero_class, key, server, verify_policy


FIXTURE = ROOT / "docs/examples/preflop-robustness.json"
COMBOS = {hand: 6 if len(hand) == 2 else 4 if hand.endswith("s") else 12 for hand in sorted(CLASSES)}


def fixtures(selection):
    source = json.loads(FIXTURE.read_text("utf-8-sig"))
    ids = ["AQO"] + [f"R{i:02d}" for i in range(1, 11)]
    check({q["players"] for q in source[1:]} == set(range(2, 10)), "missing table sizes")
    data = dict(zip(ids, source, strict=True))
    if selection:
        if selection.isdigit() and 1 <= int(selection) <= len(ids):
            ids = ids[:int(selection)]
        else:
            ids = [s.strip().upper() for s in selection.split(",")]
            check(len(set(ids)) == len(ids) and set(ids) <= data.keys(), "use AQO or R01 through R10")
    return {tag: data[tag] for tag in ids}


def decision(tag, case, reply):
    pos = reply["position"]
    add = pos["legal"]["call_add"]
    cap = pos["seats"][pos["actor"]]["paid"] + add
    covered = add + sum(min(cap, s["paid"]) for s in pos["seats"])
    expected = {"AQO": (6, 64, 18, 82), "R04": (3, 290, 39, 115), "R10": (8, 87, 59, 146)}
    if tag in expected:
        check((pos["actor"], pos["pot"], add, covered) == expected[tag], f"{tag}: wrong public price")
    if tag in {"R04", "R10"}:
        check([a["action"] for a in reply["choices"]] == ["fold", "call"], "unexpected side-pot raise")
    answer = case["answer"]
    check(answer == reply["answer"] and answer in reply["choices"], "custom size or answer changed")
    custom = answer["action"] == "raise_to" and key(answer) not in map(key, reply["book"]["actions"])
    return dict(position=pos, actors=reply["actors"], contestable_after_call=covered, custom=custom)


def observe(post, tag, case, seed, samples, record):
    q = dict(case, seed=seed, max_samples=samples, budget_ms=2000, adaptive=True)
    if case["answer"]["action"] == "raise_to":
        q["include_to"] = case["answer"]["to"]
    reply, http_ms = post(DRILL, q)
    model = verify_policy(tag, q, reply)
    check("error" not in model, f"{tag}, seed {seed}: {model.get('error')}")
    spot = decision(tag, case, reply)
    check(spot == record.setdefault("spot", spot), f"{tag}: public state changed")
    menu = record.setdefault("menu", reply["choices"])
    index = {key(a): i for i, a in enumerate(model["actions"])}
    check(index.keys() == set(map(key, menu)), f"{tag}: incomparable root actions")
    # Align strategies, estimates and both axes of the paired-error matrix,
    # even if two builds return identical amounts in different orders.
    ids = [index[key(a)] for a in menu]
    rows = [model["actions"][i] for i in ids]
    table = {r["class"]: [r["frequencies"][i] for i in ids] if r["visits"] else []
             for r in model["table"]}
    weights = table[hero_class(q["hero"])]
    check(weights == [r["frequency"] for r in rows], "misaligned hero policy")
    ev = [r["ev"] / q["bb"] for r in rows]
    value = math.fsum(p * v for p, v in zip(weights, ev, strict=True))
    return dict(seed=seed, train_samples=model["train_samples"], http_ms=http_ms,
                hero_visits=model["hero_visits"], weights=weights, ev_bb=ev,
                se_bb=[a["se"] / q["bb"] for a in rows],
                difference_se_bb=[[a["difference_se"][i] / q["bb"] for i in ids] for a in rows],
                custom_frequency=weights[menu.index(q["answer"])] if spot["custom"] else None,
                strategy_ev_bb=value, highest_ev_bb=max(ev), loss_bb=max(ev) - value, table=table)


def tv(left, right):
    return math.fsum(abs(x - y) for x, y in zip(left, right, strict=True)) / 2


def variation(a, b):
    # Unvisited classes have no policy. Keep the missing mass in an
    # explicit [lower, upper] bound instead of filling it with a fake mix.
    distances = {k: tv(a["table"][k], b["table"][k]) for k in COMBOS if a["table"][k] and b["table"][k]}
    count = sum(COMBOS[k] for k in distances)
    weighted = math.fsum(COMBOS[k] * x for k, x in distances.items())
    return dict(seeds=[a["seed"], b["seed"]], hero_tv=tv(a["weights"], b["weights"]),
                shared_classes=len(distances), shared_combos=count, class_tv=fmean(distances.values()),
                combo_tv=weighted / count, combo_tv_bounds=[weighted / 1326, (weighted + (1326 - count)) / 1326])


def average(rows, field):
    values = [r[field] for r in rows if r.get(field) is not None]
    return fmean(values) if values else None


def stability(trials):
    pairs = [variation(a, b) for a, b in combinations(trials, 2)]
    freq = [t["custom_frequency"] for t in trials if t["custom_frequency"] is not None]
    return dict(trials=trials, pairs=pairs, mean_hero_tv=average(pairs, "hero_tv"),
                mean_class_tv=average(pairs, "class_tv"), mean_combo_tv=average(pairs, "combo_tv"),
                min_shared_combos=min(r["shared_combos"] for r in pairs),
                mean_loss_bb=average(trials, "loss_bb"), mean_http_ms=average(trials, "http_ms"),
                custom_mean=fmean(freq) if freq else None, custom_sd=pstdev(freq) if freq else None,
                custom_span=max(freq) - min(freq) if freq else None)


def cross_scores(record):
    """Compare both mixes on one EV vector per row. Hold out the root seed."""
    versions = record["versions"]
    scores = []
    for source, model in versions.items():
        for ref in model["trials"]:
            ev = ref["ev_bb"]
            for i, root in enumerate(versions["current"]["trials"]):
                if root["seed"] == ref["seed"]:
                    continue
                score = dict(reference=source, reference_seed=ref["seed"], strategy_seed=root["seed"])
                for name, version in versions.items():
                    other = version["trials"][i]
                    check(other["seed"] == root["seed"], "unpaired strategy seed")
                    value = math.fsum(p * v for p, v in zip(other["weights"], ev, strict=True))
                    score[name + "_ev_bb"] = value
                    score[name + "_loss_bb"] = max(ev) - value
                if "previous" in versions:
                    score["delta_ev_bb"] = score["current_ev_bb"] - score["previous_ev_bb"]
                    # For d = new - old, sum(d) = 0. Recover the uncertainty
                    # of d·EV from the paired standard errors of EV_i - EV_j.
                    d = [p - q for p, q in zip(root["weights"], versions["previous"]["trials"][i]["weights"],
                                               strict=True)]
                    var = -math.fsum(d[j] * d[k] * ref["difference_se_bb"][j][k] ** 2
                                     for j, k in combinations(range(len(d)), 2))
                    check(var >= -1e-8, "inconsistent paired standard errors")
                    score["conditional_delta_se_bb"] = math.sqrt(max(0, var))
                scores.append(score)
    return dict(scores=scores, by_reference={name: score_means([s for s in scores if s["reference"] == name])
                                             for name in versions}, pooled=score_means(scores))


def score_means(scores):
    return {k: average(scores, k) for k in ("previous_loss_bb", "current_loss_bb", "delta_ev_bb")}


def summarize(group, names):
    fields = ("mean_hero_tv", "mean_class_tv", "mean_combo_tv", "mean_loss_bb", "custom_sd",
              "custom_span", "mean_http_ms")
    versions = {name: {k: average([c["versions"][name] for c in group], k) for k in fields} for name in names}
    references = {name: score_means([c["cross"]["by_reference"][name] for c in group]) for name in names}
    result = dict(positions=len(group), custom_positions=sum(c["spot"]["custom"] for c in group),
                  versions=versions, cross_by_reference=references,
                  cross=score_means([c["cross"]["pooled"] for c in group]))
    if "previous" in versions:
        result["lower_cross_ev"] = [c["id"] for c in group if c["cross"]["pooled"]["delta_ev_bb"] < 0]
        result["steadier_hero_but_lower_cross_ev"] = [
            c["id"] for c in group if c["id"] in result["lower_cross_ev"]
            and c["versions"]["current"]["mean_hero_tv"] < c["versions"]["previous"]["mean_hero_tv"]]
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--previous", type=Path, help="Earlier preflop_drill server")
    parser.add_argument("--output", type=Path, help="New JSON report, never overwritten")
    parser.add_argument("--repeat", type=int, default=3, help="Independent seeds per position and version")
    parser.add_argument("--samples", type=int, default=2000)
    parser.add_argument("--cases", help="Comma-separated IDs AQO,R01,...,R10 or the first N positions")
    args = parser.parse_args()
    if args.repeat < 2 or not 8 <= args.samples <= 10000:
        parser.error("pairwise comparisons require at least 2 seeds and 8..10000 samples")
    if args.output and args.output.exists():
        parser.error("select an unused --output path")
    binaries = {"current": Path(os.environ.get("POKERLAB_BIN", ROOT / "target/release" /
                                              ("pokerlab.exe" if os.name == "nt" else "pokerlab"))).resolve()}
    if args.previous:
        binaries["previous"] = args.previous.resolve()
    seeds = [103 + 1009 * i for i in range(args.repeat)]
    cases = [dict(id=tag, input=q, versions={}) for tag, q in fixtures(args.cases).items()]
    report = dict(samples=args.samples, seeds=seeds, cases=cases,
                  fixture_sha256=hashlib.sha256(FIXTURE.read_bytes()).hexdigest(),
                  binary_sha256={k: hashlib.sha256(p.read_bytes()).hexdigest() for k, p in binaries.items()},
                  interpretation=[
                      "TV 为策略向量绝对差之和的一半。整表按共同访问的牌类计算，组合权重为对子 6、同花 4、非同花 12。",
                      "损失等于固定对手模型的最高行动估值减去根策略加权估值。交叉评估只用其他种子的行动 EV。",
                      "交叉收益差为当前版减旧版，单位 BB。各题等权，旧版与当前版参考模型等权。",
                      "单行标准误只描述固定策略在参考发牌上的抽样误差。交叉行共享种子，不能视为独立样本。",
                      "最高估值含选择偏差。此比较不能证明均衡，也不能预测真实对局盈利。"])
    for name, binary in binaries.items():
        with server(binary) as post:
            for case in cases:
                tag = case["id"]
                trials = [observe(post, tag, case["input"], seed, args.samples, case) for seed in seeds]
                metrics = case["versions"][name] = stability(trials)
                print(f"{tag} {name}  hero TV {metrics['mean_hero_tv']:.4f}  "
                      f"combo TV {metrics['mean_combo_tv']:.4f}  loss {metrics['mean_loss_bb']:.4f} BB",
                      flush=True)
    for case in cases:
        case["cross"] = cross_scores(case)
    report["summary"] = {}
    for label, known in [("known_aqo", True), ("holdout", False)]:
        group = [c for c in cases if (c["id"] == "AQO") == known]
        if group:
            report["summary"][label] = summarize(group, binaries)
    if args.output:
        with args.output.open("x", encoding="utf-8") as dst:
            json.dump(report, dst, allow_nan=False, ensure_ascii=False, separators=(",", ":"))
            dst.write("\n")
    print(json.dumps(report["summary"], allow_nan=False))


if __name__ == "__main__":
    main()
