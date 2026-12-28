"""Six-policy opening comparison. See panel() for the fixed cases."""
import argparse
import json
import math
from pathlib import Path
from statistics import mean, median

from refit_quality import (certificate, check, digest, distinct, dot, encode, manifest, near,
                           paired_se, post, probability, pure, representatives, verify_moments)

ROOT = Path(__file__).resolve().parents[1]
QUESTIONS = ROOT / "docs/examples/preflop-explore-multi.json"
HANDS = ("AcQh", "9s9h", "KdQs", "AsKs", "JhJd", "7c6c", "Ad9d")


def panel():
    positions = json.loads(QUESTIONS.read_bytes(), object_pairs_hook=distinct)
    check(len(positions) == 14, "question count")
    cases = []
    for i, base in enumerate(positions):
        pos = dict(base)
        pos["include_to"] = pos.pop("answer")["to"]
        for j, cards in enumerate([pos["hero"], HANDS[i % len(HANDS)]]):
            q = dict(pos, hero=cards, inspect=True, adaptive=True, robust=True, branch_check=True,
                     training_seed=617_004_321 + 247_291*i, seed=961_002_187 + 341_101*(2*i+j))
            # No fitting or strategy selection using any transfer outcome.
            other = dict(q, training_seed=1_889_531_297 + 237_449*i, seed=2_969_031_199 + 514_733*(2*i+j))
            cases.append(dict(id=f"M{i+1:02}-{cards}", source=q, transfer=other))
    return cases


def collect(binary, folder):
    folder.mkdir(parents=True, exist_ok=True)
    exe = digest(binary.read_bytes())
    with manifest.local_server(binary, "--no-preflop-library", timeout=300) as conn:
        for item in panel():
            for kind in ("source","transfer"):
                path = folder / f"{item['id']}-{kind}.json"
                req = item[kind]
                if path.exists():
                    prev = json.loads(path.read_bytes(), object_pairs_hook=distinct)
                    check(prev["binary"] == exe and prev["request"] == req, "stale run")
                    continue
                data, elapsed = post(conn, "preflop_drill", req)
                check(data["inspected"] and data["hero"] == req["hero"] and "branch_check" in data, "bad reply")
                row = dict(request=req, binary=exe, http_ns=elapsed, result=data)
                with path.open("xb") as f:
                    f.write(encode(row))
                print(item["id"], kind, round(elapsed*1e-6), "ms", flush=True)
    check(exe == digest(binary.read_bytes()), "binary changed during run")


FROZEN = "6142d8a8796d34aed7d39ad8f14c61564585bbb7e8716ac0eac8dc8ee7ded1e2"


def worst(rows, key, w):
    return max(0., max(max(r[key])-dot(r[key], w) for r in rows))


def validate(run, req, binary):
    out = run["result"]
    check(binary == run["binary"] and run["request"] == req and run["http_ns"] > 0, "wrong run, config or time")
    check(out["inspected"] is True and out["hero"] == req["hero"] and "answer" not in out,
          "wrong holding or response")
    actions = out["choices"]
    public = dict(req, history=[{"to": 0, **m} for m in req["history"]])
    actors, position = manifest.replay(public)
    check(out["actors"] == actors and out["position"] == position and
          actions == manifest.expected_menu(public, position), "public replay or menu mismatch")
    check({"action":"raise_to", "to":req["include_to"]} in actions and {"action":"all_in","to":0} in actions,
          "missing custom raise or shove")
    reps = representatives(out)
    keep = [i for i, j in enumerate(reps) if i == j]
    old, new = out["robust"], out["branch_check"]
    for p, size, label in [(old,3,"preflop_minimax_regret"), (new,6,"preflop_branch_minimax")]:
        check(p["method"] == label and p["seed"] == req["seed"] and p["training_seed"] == req["training_seed"]
              and p["representative_indices"] == reps and p["selection_samples"] == 32_768
              and p["validation_samples"] == 131_072 and len(p["profiles"]) == size, "unexpected profile layout")
        probability(p["strategy"], reps)
        probability(p["model_weights"], range(size))
        for i, f in enumerate(p["profiles"]):
            original = old["profiles"][i%3]
            check(f["seed"] == (req["seed"] + (i%3)*0x9e3779b9) % 2**53 and
                  f["training_seed"] == (req["training_seed"] + (i%3)*0x3c6ef373) % 2**53, "wrong matched stream")
            if i < 3:
                check(all(f[k] == original[k] for k in original if k not in {"strategy_ev","vs_strategy_se"}),
                      "compared with a different baseline")
            probability(f["frequencies"], reps)
            verify_moments(f["ev"], f["se"], f["difference_se"], p["strategy"], f["strategy_ev"], reps)
            n = len(reps)
            check(all(len(f[k]) == n for k in ["selection_ev","selection_se","vs_strategy_se","response_counts"]),
                  "bad dimensions")
            for a, r in enumerate(reps):
                check(f["selection_ev"][a] == f["selection_ev"][r] and
                      0 <= f["selection_se"][a] == f["selection_se"][r], "invalid selection data")
                if actions[a]["action"] == "fold":
                    check(all(f[k][a] == 0 for k in ("ev","se","selection_ev","selection_se")), "fold payoff")
                check(near(f["vs_strategy_se"][a], paired_se(pure(a,n),p["strategy"],f["difference_se"])),
                      "mixed-strategy paired SE")
                c = f["response_counts"][a]
                check(c == f["response_counts"][r] and all(type(z) is int for z in c.values()) and
                      0 <= c["untrained"] <= c["decisions"], "bad response coverage")
        check(near(worst(p["profiles"],"ev",p["strategy"]), p["validated_max_regret"]), "bad validation gap")
        certificate(p,keep)
    for name,key in [("baseline_max_regret","selection_ev"), ("baseline_validated_max_regret","ev")]:
        check(near(worst(new["profiles"],key,old["strategy"]),new[name]), "wrong reference gap")
    check(new["max_regret"] <= new["baseline_max_regret"] + 1e-7, "worse selection optimum")
    return out


def evaluate(w3,w6,profiles,bb):
    # Compute transfer results for the two ORIGINAL plans. The six new
    # policy fits cannot choose a different menu or optimize either plan.
    before = worst(profiles,"ev",w3) / bb
    after = worst(profiles,"ev",w6) / bb
    gain = [(dot(f["ev"],w6)-dot(f["ev"],w3))/bb for f in profiles]
    errors = [paired_se(w6,w3,f["difference_se"])/bb for f in profiles]
    # Shared validation deals across the two fits in each pair. Use the
    # sum of their SEs as an upper bound on the SE of the sum (Cauchy).
    bound = math.sqrt(math.fsum((errors[i]+errors[i+3])**2 for i in range(3))) / 6
    return dict(original_max_gap=before, joint_max_gap=after, reduction=before-after,
                mean_gain=mean(gain), paired_se_bound=bound, by_profile=gain, errors=errors)


def grade(item, record, binary):
    a,b = [validate(record[k],item[k],binary) for k in ("source","transfer")]
    check(all(a[k] == b[k] for k in ["choices","position","actors","hero"]), "changed public inputs")
    old, joint = a["robust"], a["branch_check"]
    w3,w6 = old["strategy"], joint["strategy"]
    volume = math.fsum(abs(x-y) for x,y in zip(w3,w6,strict=True))/2
    for key in ["seed","training_seed"]:
        s,t = [{f[key] for f in z["branch_check"]["profiles"]} for z in (a,b)]
        check(len(s)==len(t)==3 and not (s & t), "training or sample overlap")
    bb = item["source"]["bb"]
    return dict(id=item["id"],players=item["source"]["players"],distance=volume,
                selection_reduction=(joint["baseline_max_regret"]-joint["max_regret"])/bb,
                validation=evaluate(w3,w6,joint["profiles"],bb),
                transfer=evaluate(w3,w6,b["branch_check"]["profiles"],bb))


def summary(grades):
    n = len(grades)
    result = dict(questions=n,changed=sum(g["distance"] > 1e-8 for g in grades))
    for key in ("validation","transfer"):
        group = [g[key] for g in grades]
        delta = [g["reduction"] for g in group]
        tags = {g["id"][:3] for g in grades}
        loo = [mean(g[key]["reduction"] for g in grades if not g["id"].startswith(tag)) for tag in sorted(tags)]
        result[key] = dict(smaller=sum(v>1e-8 for v in delta),larger=sum(v< -1e-8 for v in delta),
                           original_max_gap=mean(g["original_max_gap"] for g in group),
                           joint_max_gap=mean(g["joint_max_gap"] for g in group),
                           reduction=mean(delta),median_reduction=median(delta),
                           omitted_position=[min(loo),max(loo)],mean_gain=mean(g["mean_gain"] for g in group),
                           conditional_se_bound=math.sqrt(math.fsum(g["paired_se_bound"]**2 for g in group))/n)
    return result


def report(cases):
    tasks = panel()
    check(digest(encode(tasks)) == FROZEN and len(cases) == len(tasks), "changed protocol")
    binary = cases[0]["source"]["binary"]
    check(len(binary)==64 and int(binary,16)>0, "missing binary hash")
    scores = [grade(item,case,binary) for item,case in zip(tasks,cases,strict=True)]
    return dict(format="riverroom-branch-check-1",requests_sha256=FROZEN,binary=binary,cases=cases,
                scores=scores,summary=dict(all=summary(scores),ajo=summary(scores[::2]),cycle=summary(scores[1::2])))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--binary",type=Path)
    parser.add_argument("--raw",type=Path)
    parser.add_argument("--output",type=Path)
    parser.add_argument("--verify",type=Path)
    args = parser.parse_args()
    if args.verify and not (args.binary or args.raw or args.output):
        ref = json.loads(args.verify.read_bytes(),object_pairs_hook=distinct)
        doc = report(ref["cases"])
        check(encode(doc)==encode(ref), "archived comparison changed")
    elif not args.verify and args.raw and args.output:
        if args.binary:
            collect(args.binary,args.raw)
        cases = [{k:json.loads((args.raw / f"{item['id']}-{k}.json").read_bytes(), object_pairs_hook=distinct)
                  for k in ("source","transfer")} for item in panel()]
        doc = report(cases)
        with args.output.open("xb") as f:
            f.write(encode(doc)+b"\n")
    else:
        parser.error("use --verify FILE or [--binary EXE] --raw DIRECTORY --output NEW_REPORT")
    print(json.dumps(doc["summary"],indent=2,allow_nan=False))


if __name__ == "__main__":
    main()
