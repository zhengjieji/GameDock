"""Exercise completed local hands against the drill, book and review HTTP APIs."""
import argparse
import hashlib
import http.client
import json
import math
import os
from pathlib import Path
import subprocess
from time import perf_counter_ns
from urllib.parse import urlsplit


DRILL = "study/preflop_drill"
SEEDS = (42, 42, 43, 44)


def check(ok, message):
    if not ok:
        raise AssertionError(message)


class Api:
    def __init__(self, port):
        self.port = port

    def request(self, path, body=None, ticket=None, status=200):
        headers = {"Content-Type": "application/json"}
        if ticket:
            headers.update({"X-Room": ticket["room"], "X-Token": ticket["token"]})
        payload = json.dumps(body) if body is not None else None
        start = perf_counter_ns()
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=8)
        try:
            conn.request("POST" if body is not None else "GET", "/api/" + path, payload, headers)
            response = conn.getresponse()
            result = json.load(response)
            check(response.status == status, f"{path}: expected HTTP {status}, got {response.status}")
            return result, (perf_counter_ns() - start) / 1e6
        finally:
            conn.close()

    def call(self, *args, **kwargs):
        return self.request(*args, **kwargs)[0]


def move(action, to=0):
    return dict(action=action, to=to)


def key(row):
    return row["action"], row["to"]


def live_hand(api, n):
    """Play a real local hand to completion. Retain only a decision prefix."""
    sb, bb, ante = 2 + n % 3, 5 + 2 * (n % 4), (n + 1) % 3
    chips = [bb * (52 + 3 * i) + ante for i in range(n)]
    host = api.call("create", dict(name="Host", capacity=n, sb=sb, bb=bb, ante=ante,
        bots=0, min_buy_in=bb + ante + 1, max_buy_in=10000, buy_in=chips[0]))
    users = [host] + [api.call("join", dict(room=host["room"], name=f"P{i}", buy_in=chips[i]))
                      for i in range(1, n)]
    seq = api.call("state", ticket=host)["seq"]
    state = api.call("command", dict(seq=seq, action="start"), host)
    # The room button can be anywhere. The study API puts the first player
    # preflop at index 0, with the button at max(0, n - 3).
    offset = state["hand"]["button"] - max(0, n - 3)
    order = [(i + offset) % n for i in range(n)]
    history = [move("call")] if n == 2 else [move("raise_to", 3 * bb + 1)]
    if n >= 4:
        history = [move("fold"), *history] + [move("call")] * (n - 4)
    actors = []
    for action in history:
        seat = state["hand"]["actor"]
        actors.append(order.index(seat))
        state = api.call("command", dict(action, seq=state["seq"]), users[seat])
    actor = state["hand"]["actor"]
    frame = api.call("state", ticket=users[actor])["hand"]
    legal = frame["legal"]
    check(frame["street"] == "preflop" and legal["min_raise_to"], "missing raise option")
    answer = move("raise_to", legal["min_raise_to"] + 1)
    state = api.call("command", dict(answer, seq=state["seq"]), users[actor])
    check(state["hand"]["seats"][actor]["bet"] == answer["to"], "table changed the submitted size")
    for _ in range(n):
        h = state["hand"]
        if h["street"] == "finished":
            break
        state = api.call("command", dict(seq=state["seq"], action="fold"), users[h["actor"]])
    check(state["hand"]["street"] == "finished", "hand did not settle")
    seats = [{k: frame["seats"][i][k] for k in ("stack", "bet", "paid", "state")} for i in order]
    spot = dict(actor=order.index(actor), seats=seats, legal=legal, pot=frame["pot"],
                street="preflop", board=[])
    q = dict(players=n, sb=sb, bb=bb, ante=ante, stacks=[chips[i] for i in order],
             hero="".join(frame["seats"][actor]["cards"]), history=history)
    return q, actors, spot, answer


def verify_review(api, q, actors, reported):
    """Compare exact actions and both axes after dropping review-only sizes."""
    actions = reported["choices"]
    evals = reported["evaluation"]
    position = reported["position"]
    review = api.call("study/review", dict(
        stacks=q["stacks"], sb=q["sb"], bb=q["bb"], ante=q["ante"], rake_bps=0, rake_cap=0,
        viewer=position["actor"], button=max(0, q["players"] - 3), board=[],
        hole=[q["hero"][:2], q["hero"][2:]], seed=q["seed"], budget_ms=q["budget_ms"],
        explain=q["seed"] == SEEDS[0],
        history=[dict(m, seat=i, street="preflop") for m, i in zip(q["history"], actors, strict=True)],
        max_samples=q["max_samples"], include_to=[r["to"] for r in actions if r["action"] == "raise_to"]))
    check(review["position"] == position, "review reconstructed a different decision")
    for field in ("method", "range_model", "range_basis", "seed", "samples", "stop_reason",
                  "review_status", "review_ready"):
        check(review[field] == evals[field], f"review disagrees about {field}")
    ids = {key(r): i for i, r in enumerate(review["actions"])}
    indices = [ids[key(a)] for a in actions]
    for i, item in zip(indices, evals["actions"], strict=True):
        expected = dict(review["actions"][i])
        for field in ("difference_se", "difference_loo"):
            expected[field] = [expected[field][j] for j in indices]
        check(item == expected, f"paired estimates disagree for {key(item)}")
    # Track the assumption responsible for high shove EV separately. The
    # strategy table and the rollout opponents use different policies.
    if "explanation" in review:
        jam = ids[("all_in", 0)]
        branches = review["explanation"]["responses"][jam]["branches"]
        mean = math.fsum(b["count"] * b["mean_ev"] for b in branches if b["count"]) / review["samples"]
        check(math.isclose(mean, review["actions"][jam]["ev"], abs_tol=1e-8), "shove branch sum")
        frequency = next(a["frequency"] for a in reported["book"]["actions"] if a["action"] == "all_in")
        return dict(book_frequency=frequency, branches=branches)


def exercise(api, case, samples):
    query, actors, spot, answer = case
    n = query["players"]
    question_ms, answers = [], []
    book = api.call("study/book", dict(query, table=True))
    check(len(book["table"]) == 169, "incomplete book table")
    menu = [move(*key(r)) for r in book["actions"]]
    check(answer not in menu, "live custom total unexpectedly on book menu")
    check(len({key(m) for m in menu}) == len(menu), "menu duplicate")
    requested = dict(query, answer=answer, table=True, seed=SEEDS[0], max_samples=samples, budget_ms=2000)
    for seed in SEEDS:
        question, ms = api.request(DRILL, dict(query, table=True, seed=seed))
        question_ms.append(ms)
        if spot is None:
            # Input-only fixtures lack a table snapshot. The separate review
            # endpoint reconstructs this spot from its own copy of the prefix.
            spot = question["position"]
            actors = book["actors"]
        expected = dict(position=spot, actors=actors, hero=query["hero"], choices=menu)
        check(question == expected, f"{n} seats: question differs from table or leaked analysis")
        q = dict(requested, seed=seed)
        result, ms = api.request(DRILL, q)
        check("jam_check" not in result, "sensitivity analysis must be opt-in")
        evaluation = result["evaluation"]
        answered = dict(expected, answer=answer, book=book, choices=menu + [answer])
        check(all(result[k] == v for k, v in answered.items()), "answer changed position, menu, or book")
        check(evaluation["review_ready"] and evaluation["samples"] == samples and
              evaluation["seed"] == seed and evaluation["stop_reason"] == "samples",
              f"{n} seats: incomplete evaluation at seed {seed}")
        rows = evaluation["actions"]
        check([key(row) for row in rows] == [key(row) for row in result["choices"]], "action order")
        branch_check = verify_review(api, q, actors, result)
        best = max(rows, key=lambda row: row["ev"])
        answers.append(dict(seed=seed, http_ms=ms, engine_ms=evaluation["elapsed_ms"],
                            highest=move(*key(best)), submitted_ev=rows[-1]["ev"]))
        if len(answers) == 1:
            first = evaluation
            first_jam = branch_check
        elif seed == SEEDS[0]:
            check(branch_check == first_jam, f"{n} seats: inconsistent shove responses")
            for field in first.keys() | evaluation.keys():
                if field != "elapsed_ms":
                    check(first[field] == evaluation[field], f"{n} seats: changed {field} on repeat")
    return dict(input=requested, actors=actors, position=spot, question_ms=question_ms, trials=answers,
                evaluation=first, all_in=first_jam,
                same_highest=len({key(t["highest"]) for t in answers}) == 1)


def boundaries(api):
    q = dict(players=3, sb=1, bb=2, stacks=[100, 9, 100], hero="QcQh",
             history=[move("raise_to", 6)], max_samples=32)
    short = api.call(DRILL, dict(q, answer=move("raise_to", 9)))
    check(short["answer"] == move("all_in") and short["position"]["legal"]["min_raise_to"] is None,
          "short all-in was not normalized")
    closed = dict(q, history=q["history"] + [move("all_in"), move("call")])
    check(api.call(DRILL, closed)["choices"] == [move("fold"), move("call")], "betting reopened")
    call = dict(q, players=2, stacks=[100, 9], history=[move("all_in")])
    passive = api.call(DRILL, dict(call, answer=move("all_in")))["answer"]
    check(passive == move("call"), "short call")
    small = dict(q, answer=move("call"), max_samples=1)
    partial = api.call(DRILL, small)["evaluation"]
    check(not partial["review_ready"] and not partial["actions"], "unsafe low-sample evaluation")
    retry = api.call(DRILL, dict(small, max_samples=32))["evaluation"]
    check(retry["review_ready"], "retry failed")
    uniform = dict(players=2, sb=1, bb=2, buy_in=200, hero="2c7d")
    menu = api.call(DRILL, uniform)["choices"]
    check(api.call(DRILL, dict(uniform, hero="AsAd"))["choices"] == menu, "menu reveals strength")
    invalid = [dict(closed, answer=move("all_in")), dict(call, answer=move("raise_to", 9)),
               dict(q, answer=move("raise_to", 8)), dict(q, answer=move("call", 1)),
               dict(q, answer=move("check")), dict(q, answer=None), dict(q, hero="AsAs"),
               dict(q, history=[move("check")]), dict(q, buy_in=100), dict(q, board=["As"]),
               dict(q, max_samples=0), dict(q, seed=2**53), dict(q, budget_ms=2001)]
    for payload in invalid:
        api.call(DRILL, payload, status=422)
    return dict(invalid_rejected=len(invalid), short_raise=short["answer"], short_call=passive,
                insufficient=partial["review_status"], retry=retry["review_status"])


def verify_jam(q, result):
    j = result["jam_check"]
    position = result["position"]
    actor, seats = position["actor"], position["seats"]
    total = seats[actor]["bet"] + seats[actor]["stack"]
    check(j["method"] == "prefix_jam_self_play" and j["to"] == total, "wrong all-in total")
    check(j["seed"] == q["seed"] and j["samples"] == q["max_samples"], "wrong jam sample")
    check(all(type(j[k]) is int for k in ("train_samples", "train_iterations")), "training counts")
    if q["players"] == 2:
        check(j["training"] == "full_hu_cfr_plus" and j["train_samples"] == 0 and
              j["train_iterations"] == 1500, "wrong heads-up training")
    else:
        check(j["training"] == "sampled" and j["train_samples"] > 0 and
              j["train_iterations"] == 0, "wrong multiway training")
    if position["legal"]["check"]:
        check("fold_ev" not in j and math.isfinite(j["check_ev"]), "missing free check alternative")
    else:
        check("check_ev" not in j and j["fold_ev"] == 0, "missing fold alternative")
    check(math.isfinite(j["se"]) and j["se"] >= 0, "invalid jam estimate")
    for field in ("hero_frequency", "base_all_fold_frequency", "all_fold_frequency",
                  "uncontested_frequency", "showdown_frequency"):
        check(0 <= j[field] <= 1, f"invalid {field}")
    uncontested = j["uncontested_frequency"]
    check(math.isclose(uncontested + j["showdown_frequency"], 1), "incomplete jam outcomes")
    if any(s["state"] == "all_in" for s in seats):
        check(uncontested == 0, "another all-in prevents an uncontested win")
    else:
        check(uncontested == j["all_fold_frequency"], "all-fold outcome did not win the pot")
    order = [(actor + d) % len(seats) for d in range(1, len(seats))]
    opponents = [i for i in order if seats[i]["state"] == "active"]
    check([r["seat"] for r in j["responses"]] == opponents, "wrong jam response order")
    potential = position["pot"]
    for row in j["responses"]:
        seat = seats[row["seat"]]
        call = min(seat["stack"], total - seat["bet"])
        check(row["call_add"] == call, "response price ignores the stack cap")
        check(0 <= row["call_frequency"] <= 1 and math.isfinite(row["call_se"])
              and row["call_se"] >= 0, "invalid jam response rate")
        potential += call
    check(-seats[actor]["stack"] <= j["ev"] <= potential, "out-of-bounds chip EV")
    return j


def verify_base_folds(jam, branches, samples):
    # All active responders can fold even when someone was already all-in.
    # Only completed baseline batches belong in this denominator.
    check(sum(b["count"] for b in branches) == samples, "wrong number of baseline branches")
    count = next(b["count"] for b in branches if b["response"] == "fold")
    check(jam["base_all_fold_frequency"] == count / samples,
          "baseline fold rate disagrees with the paired review")


def check_hu_opening(api):
    """With no public prefix, the two shove/fold training games coincide."""
    stakes = dict(sb=1, bb=2, buy_in=20)
    table = api.call("study/hu_jam", dict(stakes, iterations=1500))
    target = {row["class"]: row["frequency"] for row in table["shove"]}
    hands = {"AA": "AsAh", "72o": "7c2d", "K5o": "Ks5h"}
    # Include the most mixed class to exercise the continuous policy too.
    name = min(target, key=lambda k: abs(target[k] - .5))
    hands.setdefault(name, name[0] + "s" + name[1] + ("s" if name.endswith("s") else "h"))
    rows = []
    for label, holding in hands.items():
        q = dict(stakes, players=2, hero=holding, seed=42, max_samples=32, stress=True,
                 answer=move("all_in"))
        j = verify_jam(q, api.call(DRILL, q))
        actual = j["hero_frequency"]
        check(math.isclose(actual, target[label], abs_tol=1e-5, rel_tol=0),
              f"{label}: HU opening strategy disagrees with hu_jam")
        rows.append(dict(hero=holding, expected=target[label], actual=actual))
        if label == name:
            changed = dict(q, seed=43, max_samples=64)
            repeat = verify_jam(changed, api.call(DRILL, changed))
            check(repeat["hero_frequency"] == actual, "HU training depends on evaluation deals")
    return rows


def stress_check(api, hands):
    # Keep this separate from the ordinary HTTP latency measurements. A
    # previous binary need only support the original drill endpoint.
    q = dict(players=2, stacks=[100, 9], sb=1, bb=2, hero="Jd7s", seed=42, max_samples=32, stress=True)
    no_choice = dict(q, history=[move("all_in")], answer=move("call"))
    for config in [q, no_choice, dict(q, answer=move("call"), max_samples=1)]:
        check("jam_check" not in api.call(DRILL, config), "analysis leaked into an ineligible spot")
    for bad in (None, 1, "yes"):
        api.call(DRILL, dict(q, stress=bad), status=422)
    side = dict(q, players=3, stacks=[100, 9, 125], history=[move("raise_to", 6), move("all_in")],
                answer=move("call"), ante=0, budget_ms=2000)
    side_result = api.call(DRILL, side)
    committed = verify_jam(side, side_result)
    side_review = verify_review(api, side, side_result["actors"], side_result)
    verify_base_folds(committed, side_review["branches"], side_result["evaluation"]["samples"])
    # A folded third seat still removes unknown cards from the deck.
    folded = dict(side, history=[move("fold")])
    remaining = verify_jam(folded, api.call(DRILL, folded))
    check(len(remaining["responses"]) == 1, "expected one responder on a three-seat table")
    openings = check_hu_opening(api)
    rows = []
    for hand in hands:
        request = dict(hand["input"], stress=True)
        book = api.call("study/book", {k: request[k] for k in
                        ("players", "sb", "bb", "ante", "stacks", "hero", "history", "table")})
        times = []
        for _ in range(2):
            result, ms = api.request(DRILL, request)
            baseline = result["evaluation"]
            check(result["position"] == hand["position"] and result["book"] == book,
                  "jam model altered table or book")
            check(baseline["samples"] == request["max_samples"] and baseline["review_ready"],
                  "incomplete baseline in stress run")
            check(baseline["actions"] == hand["evaluation"]["actions"], "stress changed baseline EV")
            report = verify_jam(request, result)
            verify_base_folds(report, hand["all_in"]["branches"], baseline["samples"])
            if times:
                check(first == report, "jam self-play was not reproducible")
            else:
                first = report
            times.append(ms)
        ordinary = next(a["ev"] for a in baseline["actions"] if a["action"] == "all_in")
        rows.append(dict(players=request["players"], baseline_ev=ordinary, jam_check=first,
                         delta_ev=first["ev"] - ordinary, http_ms=times))
    return dict(cases=rows, already_all_in=committed, third_folded=remaining, hu_openings=openings,
                http_ms=summary(t for row in rows for t in row["http_ms"]))


def summary(values):
    ordered = sorted(values)
    return dict(count=len(ordered), p50=ordered[math.ceil(.5 * len(ordered)) - 1],
                p95=ordered[math.ceil(.95 * len(ordered)) - 1], maximum=ordered[-1])


def archived_cases(report):
    """Reuse only the public exercise inputs. Never trust recorded estimates."""
    cases = []
    hands = [dict(input=q) for q in report] if isinstance(report, list) else report["hands"]
    for n, hand in enumerate(hands, start=2):
        q = hand["input"]
        check(q["players"] == n, "expected one archived hand per table size in order")
        query = {field: q[field] for field in ("players", "sb", "bb", "ante", "stacks", "hero")}
        query["history"] = [move(*key(m)) for m in q["history"]]
        cases.append((query, hand.get("actors"), hand.get("position"), move(*key(q["answer"]))))
    check(len(cases) == 8, "incomplete archive")
    return cases


def compare_versions(current, previous):
    output = []
    for new, old in zip(current["hands"], previous["hands"], strict=True):
        for field in ("input", "position", "actors"):
            check(new[field] == old[field], f"incomparable inputs: {field}")
        old_ev = {key(r): r["ev"] for r in old["evaluation"]["actions"]}
        new_ev = {key(r): r["ev"] for r in new["evaluation"]["actions"]}
        shared = sorted(old_ev.keys() & new_ev.keys())
        output.append(dict(players=new["input"]["players"],
            previous_highest=old["trials"][0]["highest"], current_highest=new["trials"][0]["highest"],
            same_menu=old_ev.keys() == new_ev.keys(),
            delta_ev=[dict(move(*m), current_minus_previous=new_ev[m] - old_ev[m]) for m in shared]))
    return output


def run(binary, samples, cases=None, stress=False):
    with subprocess.Popen([str(binary), "--bind", "127.0.0.1:0"], stdout=subprocess.PIPE, text=True,
                          creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
                          env={k: v for k, v in os.environ.items() if not k.startswith("POKERLAB_")}) as child:
        try:
            origin = urlsplit(child.stdout.readline().split()[1])
            check(origin.hostname == "127.0.0.1" and origin.port, "invalid local server")
            api = Api(origin.port)
            limits = boundaries(api)
            sources = cases if cases is not None else (live_hand(api, n) for n in range(2, 10))
            hands = [exercise(api, case, samples) for case in sources]
            sensitivity = stress_check(api, hands) if stress else None
        finally:
            child.terminate()
    report = dict(binary_sha256=hashlib.sha256(binary.read_bytes()).hexdigest(),
                source="archive" if cases is not None else "live",
                samples=samples, seeds=SEEDS, boundaries=limits, hands=hands,
                same_highest_across_seeds=sum(h["same_highest"] for h in hands),
                highest_all_in_first_seed=sum(h["trials"][0]["highest"]["action"] == "all_in" for h in hands),
                latency_ms=dict(question=summary(ms for h in hands for ms in h["question_ms"]),
                                answer=summary(t["http_ms"] for h in hands for t in h["trials"]),
                                engine=summary(t["engine_ms"] for h in hands for t in h["trials"])))
    if stress:
        report["stress"] = sensitivity
    return report


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--samples", type=int, default=128)
    parser.add_argument("--output", type=Path)
    parser.add_argument("--replay", type=Path, help="Reuse the eight decision prefixes in a report or input array")
    parser.add_argument("--previous", type=Path, help="Also test an earlier binary with the same drill API")
    parser.add_argument("--stress", action="store_true", help="Repeat the current binary's jam sensitivity check")
    options = parser.parse_args()
    if not 8 <= options.samples <= 10000:
        parser.error("--samples must be between 8 and 10000")
    if options.output and options.output.exists():
        parser.error("Select a new --output path to preserve earlier evidence")
    binary = Path(os.environ.get("POKERLAB_BIN", "target/release/pokerlab" +
                                 (".exe" if os.name == "nt" else ""))).resolve()
    cases = archived_cases(json.loads(options.replay.read_text("utf-8-sig"))) if options.replay else None
    report = run(binary, options.samples, cases, options.stress)
    if options.previous:
        previous = run(options.previous.resolve(), options.samples, archived_cases(report))
        report["comparison"] = compare_versions(report, previous)
        report["previous"] = previous
    if options.output:
        with options.output.open("x", encoding="utf-8") as dest:
            json.dump(report, dest, allow_nan=False, indent=2)
            dest.write("\n")
    print(json.dumps(dict(hands=len(report["hands"]), samples=options.samples,
                          same_highest_across_seeds=report["same_highest_across_seeds"],
                          latency_ms=report["latency_ms"])))


if __name__ == "__main__":
    main()
