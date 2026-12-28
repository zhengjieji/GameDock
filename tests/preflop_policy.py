"""Check optional preflop policies on fixed, outcome-independent HTTP cases.

  python -B tests/preflop_policy.py --cases H02,H06,P09 --repeat 1
  python -B tests/preflop_policy.py --full --previous PATH --output new-report.json

H01..H12 are held out, P02..P09 are the published drills. All selected
positions get both a plain and an adaptive answer. By default, a fixed panel
also gets repeat and cross-API checks. --full extends that panel to all cases.
No particular action, EV ordering or strategy mix is required for a pass.
"""
import argparse
from contextlib import contextmanager
import hashlib
import http.client
from itertools import product
import json
import math
import os
from pathlib import Path
import subprocess
import tempfile
import threading
from time import perf_counter_ns
from urllib.parse import urlsplit

from preflop_drill import DRILL, check, key, summary


ROOT = Path(__file__).resolve().parents[1]
REVIEW = "study/review"
PANEL = {"H02", "H03", "H06", "H10", "P09"}
RANKS = "AKQJT98765432"
CLASSES = {a + b + suffix for i, a in enumerate(RANKS) for b in RANKS[i:]
           for suffix in ([""] if a == b else ["s", "o"])}

# Calculated directly from the held-out prefixes. Each row is the decision
# seat, live bets (antes excluded), chips to call, and minimum full raise.
# No one skips a turn in these prefixes. H04 and H08 return to seat zero.
EXPECTED = [
    (0, [1, 2], 1, 4),
    (1, [100, 2], 5, None),
    (1, [6, 1, 2], 5, None),
    (0, [6, 9, 9], 3, None),
    (3, [13, 37, 37, 5], 32, 61),
    (3, [31, 11, 2, 5], 26, None),
    (2, [21, 0, 0, 3, 8], 21, 34),
    (0, [8, 8, 0, 37, 1, 3], 29, 66),
    (6, [0, 7, 0, 0, 7, 7, 7], 0, 14),
    (0, [0, 0, 0, 0, 0, 0, 5, 10], 10, 20),
    (4, [0, 10, 0, 0, 0, 0, 0, 2, 4], 10, 16),
    (7, [0, 0, 0, 0, 0, 0, 0, 2, 5], 3, 10),
]


def load_cases(selection):
    cases = {}
    for name, tag, start, count in (("preflop-holdout", "H", 1, len(EXPECTED)),
                                    ("preflop-positions", "P", 2, 8)):
        rows = json.loads((ROOT / "docs/examples" / (name + ".json")).read_text("utf-8-sig"))
        check(len(rows) == count and {r["players"] for r in rows} == set(range(2, 10)),
              f"incomplete {name} fixtures")
        for index, row in enumerate(rows, start):
            cases[f"{tag}{index:02d}"] = row
    if selection:
        if selection.isdigit() and 1 <= int(selection) <= len(cases):
            return dict(list(cases.items())[:int(selection)])
        ids = [s.strip().upper() for s in selection.split(",")]
        check(len(ids) == len(set(ids)) and set(ids) <= cases.keys(),
              f"choose unique case IDs from {', '.join(cases)}")
        return {tag: cases[tag] for tag in ids}
    return cases


@contextmanager
def server(binary):
    with tempfile.TemporaryDirectory() as home, subprocess.Popen(
            [str(binary), "--bind", "127.0.0.1:0"], cwd=home, stdout=subprocess.PIPE, text=True,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
            env={k: v for k, v in os.environ.items() if not k.startswith("POKERLAB_")}) as child:
        guard = threading.Timer(30, child.kill)
        guard.daemon = True
        guard.start()
        try:
            origin = urlsplit(child.stdout.readline().split()[1])
            guard.cancel()
            check(origin.hostname == "127.0.0.1" and origin.port, "invalid local server")

            def post(endpoint, body, status=200):
                payload = json.dumps(body)
                conn = http.client.HTTPConnection("127.0.0.1", origin.port, timeout=30)
                start = perf_counter_ns()
                try:
                    conn.request("POST", "/api/" + endpoint, payload, {"Content-Type": "application/json"})
                    response = conn.getresponse()
                    data = response.read()
                    ms = (perf_counter_ns() - start) / 1e6
                    check(response.status == status, f"{endpoint} HTTP {response.status}: {data[:180]}")
                    if status != 200:
                        check(b'"actions":' not in data and b'"frequencies":' not in data,
                              "invalid request exposed a strategy")
                        return None, ms
                    return json.loads(data), ms
                finally:
                    conn.close()

            def version():
                conn = http.client.HTTPConnection("127.0.0.1", origin.port, timeout=10)
                try:
                    conn.request("GET", "/api/health")
                    response = conn.getresponse()
                    check(response.status == 200, "version unavailable")
                    return json.loads(response.read())["version"]
                finally:
                    conn.close()

            post.version = version
            yield post
        finally:
            guard.cancel()
            child.terminate()


def stacks(q):
    return q["stacks"] if "stacks" in q else [q["buy_in"]] * q["players"]


def verify_position(tag, q, result):
    pos = result["position"]
    check(result["answer"] == q["answer"], "changed answer")
    check(pos["board"] == [] and pos["street"] == "preflop", "wrong street")
    if tag.startswith("P"):
        return
    actor, bets, call, minimum = EXPECTED[int(tag[1:]) - 1]
    check(pos["actor"] == actor and result["actors"] == list(range(len(q["history"]))),
          "wrong seat or prefix order")
    check(pos["pot"] == sum(bets) + q["players"] * q["ante"], "wrong pot")
    for seat, bet, start in zip(pos["seats"], bets, stacks(q), strict=True):
        paid = bet + q["ante"]
        check((seat["bet"], seat["paid"], seat["stack"]) == (bet, paid, start - paid),
              "wrong committed chips")
    legal = pos["legal"]
    check((legal["call_add"], legal["min_raise_to"]) == (call, minimum), "wrong call or reopening")
    menu = [key(m) for m in result["choices"]]
    if tag in {"H02", "H04", "H06"}:
        check(menu == [("fold", 0), ("call", 0)], "short call, closed betting or dry side pot")
    elif tag == "H03":
        check(menu == [("fold", 0), ("call", 0), ("all_in", 0)], "missing short jam")


def review_input(q, drill):
    return dict(stacks=stacks(q), sb=q["sb"], bb=q["bb"], ante=q["ante"], rake_bps=0, rake_cap=0,
                button=max(0, q["players"] - 3), viewer=drill["position"]["actor"], board=[],
                hole=[q["hero"][:2], q["hero"][2:]], seed=q["seed"],
                budget_ms=q["budget_ms"], max_samples=q["max_samples"],
                history=[dict(m, street="preflop", seat=i)
                         for m, i in zip(q["history"], drill["actors"], strict=True)],
                include_to=[m["to"] for m in drill["choices"] if m["action"] == "raise_to"])


def near(a, b):
    return math.isclose(a, b, rel_tol=1e-9, abs_tol=1e-7)


def hero_class(hero):
    a, b = sorted(hero[::2], key=RANKS.index)
    return a + b + ("" if a == b else "s" if hero[1] == hero[3] else "o")


def discrete_oracle(tag, rows, n):
    """Use net chip payouts only, independently of any strategy estimates."""
    if tag not in {"H02", "H06"}:
        return None
    fold, call = rows
    check((key(fold), key(call)) == (("fold", 0), ("call", 0)), "wrong oracle menu")
    if tag == "H02":
        # Opponent shoved 100 but can win only our 7. The excess 93 is
        # returned. We call 5 for a pot of 14. Recover exact outcome counts
        # from the first two moments of (payout - 2)/7 in {-1, 0, 1}.
        net = call["ev"] - 2
        balance = n * net / 7
        decisive = n * ((n - 1) * call["se"] ** 2 + net ** 2) / 49
        counts = [(decisive - balance) / 2, n - decisive, (decisive + balance) / 2]
        check(all(near(c, round(c)) and round(c) >= 0 for c in counts), "impossible HU payout counts")
        outcomes = [v for v, count in zip([-5, 2, 9], counts) if round(count)]
        audit = dict(loss_tie_win=list(map(round, counts)))
    else:
        # After calling 26, the live contributions are 32, 12, 32.
        # The folded SB adds 3. Main pot 39, side pot 40. Hero at seat 3
        # is first clockwise from the button among live seats for odd chips.
        outcomes = set()
        for ranks in product(range(3), repeat=3):
            award = 0
            for pot, eligible in [(39, ranks), (40, ranks[::2])]:
                if ranks[2] == max(eligible):
                    award += math.ceil(pot / eligible.count(ranks[2]))
            outcomes.add(award - 26)
        outcomes = sorted(outcomes)
        audit = dict(legal_net_payouts=outcomes)
    check(min(outcomes) - 1e-8 <= call["ev"] <= max(outcomes) + 1e-8, "EV outside payout support")
    check(near(call["se"], call["difference_se"][0]), "fold was not constant")
    extremes = [n * call["ev"] - (n - 1) * x for x in call["difference_loo"][0]]
    check(all(any(near(x, v) for v in outcomes) for x in extremes), "impossible leave-one-out payout")
    if tag == "H02":
        check(near(max(outcomes), extremes[0]) and near(min(outcomes), extremes[1]), "wrong HU extrema")
    return dict(audit, observed_min_max=list(map(round, reversed(extremes))))


def without_time(result):
    return {k: v for k, v in result.items() if k != "elapsed_ms"}


def check_breakdown(action, samples):
    """Check per-deal counts, chip accounting and the within/between variance bound."""
    trace = action["breakdown"]
    check(set(trace) == {"outcomes", "opponent_jams", "decisions", "untrained"}, "breakdown shape")
    rows = trace["outcomes"]
    check([r["kind"] for r in rows] == ["fold", "uncontested", "runout", "postflop"],
          "wrong stopping categories or order")
    between = 0.
    for r in rows:
        check(set(r) == {"kind", "count", "ev", "contribution"}, "breakdown row keys")
        count, ev, part = r["count"], r["ev"], r["contribution"]
        check(type(count) is int and 0 <= count <= samples, "impossible stopping count")
        check(type(part) in (int, float) and math.isfinite(part), "invalid contribution")
        if not count:
            check(ev is None and part == 0, "empty group must have null EV and zero contribution")
            continue
        check(type(ev) in (int, float) and math.isfinite(ev), "missing conditional EV")
        check(near(part, count * ev / samples), "conditional EV has the wrong denominator")
        # Every deal settles in integer chips, including refunds, splits and rake.
        chips = part * samples
        check(abs(chips - round(chips)) <= max(1e-7, 4 * math.ulp(chips)), "fractional total chips")
        between += count * (ev - action["ev"]) ** 2
    check(sum(r["count"] for r in rows) == samples, "stopping counts do not cover all deals")
    check(near(math.fsum(r["contribution"] for r in rows), action["ev"]), "EV components do not sum")
    variance = samples * (samples - 1) * action["se"] ** 2
    check(between <= variance + 1e-7 * max(1, variance), "conditional means exceed total variance")
    folded, uncontested = (r["count"] for r in rows[:2])
    check(near(uncontested / samples, action["all_fold_frequency"]), "uncontested count mismatch")
    jams, decisions, fallback = (trace[k] for k in ("opponent_jams", "decisions", "untrained"))
    check(all(type(v) is int and v >= 0 for v in (jams, decisions, fallback)), "invalid visit totals")
    check(fallback <= decisions, "more fallback visits than decisions")
    # A player who has jammed cannot later fold. Jams count deals once,
    # while follow-up decisions count every visit, including hero re-entry.
    check(jams + uncontested <= min(samples, decisions), "impossible opponent jam count")
    if action["action"] == "fold":
        check(folded == samples and rows[0]["ev"] == 0 and decisions == 0, "root fold continued")
    if action["action"] == "all_in":
        check(folded == 0, "a player who went all-in later folded")
    if folded:
        check(rows[0]["ev"] <= 0, "preflop fold produced chips")


def check_switches(model):
    """Audit both axes of the sparse, paired stopping-point transitions."""
    rows, n = model["actions"], model["samples"]
    reps = model["representative_indices"]
    check(type(n) is int and n >= 2 and 2 <= len(rows) <= 32, "invalid switch dimensions")
    check(len(reps) == len(rows) and all(type(k) is int and 0 <= k < len(rows)
          and reps[k] == k for k in reps), "invalid representatives")
    for row in rows:
        check_breakdown(row, n)
        check(isinstance(row.get("switch_to"), list) and len(row["switch_to"]) == len(rows),
              "missing or partial switch matrix")
    for i, row in enumerate(rows):
        if reps[i] != i:
            check(row["switch_to"] == rows[reps[i]]["switch_to"], "alias changed paired paths")
        for j, flows in enumerate(row["switch_to"]):
            check(isinstance(flows, list) and 1 <= len(flows) <= 16, "invalid switch list")
            seen = set()
            counts = [[0]*4 for _ in range(2)]
            chips = [[0]*4 for _ in range(2)]
            for cell in flows:
                check(isinstance(cell, list) and len(cell) == 5, "invalid switch tuple")
                x, y, count, a, b = cell
                check(all(type(k) is int and 0 <= k < 4 for k in (x, y))
                      and type(count) is int and 0 < count <= n, "bad switch indices or count")
                check((x, y) not in seen, "duplicate switch cell")
                seen.add((x, y))
                check(all(type(v) in (float, int) and math.isfinite(v) and v == int(v) for v in (a, b)),
                      "non-integral switch chip sum")
                if reps[i] == reps[j]:
                    check(x == y and a == b, "identical decisions changed outcomes")
                for axis, stop, total in ((0, x, a), (1, y, b)):
                    counts[axis][stop] += count
                    chips[axis][stop] += int(total)
            check(sorted([y, x, c, b, a] for x, y, c, a, b in flows)
                  == sorted(rows[j]["switch_to"][i]), "switch transpose mismatch")
            for axis, source in enumerate((row, rows[j])):
                check(sum(counts[axis]) == n, "switch samples missing")
                for k, stop in enumerate(source["breakdown"]["outcomes"]):
                    check(counts[axis][k] == stop["count"] and
                          chips[axis][k] == round(stop["contribution"] * n) and
                          chips[axis][k] == round((stop["ev"] or 0) * stop["count"]),
                          "switch counts or chips differ from the outcome breakdown")
                check(near(sum(chips[axis]) / n, source["ev"]), "switch axis EV mismatch")


def policy_v27(model):
    """Project a validated v0.28 holdout to exactly its v0.27 fields."""
    return dict(without_time(model), actions=[{k: v for k, v in row.items() if k != "switch_to"}
                                              for row in model["actions"]])


def archive_policy(evidence, model, digest):
    """Keep unique v0.28 policies for offline rechecking. Redraws share a table."""
    body = without_time(model)
    full = digest(body)
    table = body.pop("table")
    table_id = digest(table)
    evidence.setdefault("tables", {})[table_id] = table
    evidence.setdefault("models", {})[full] = dict(table_id=table_id, body=body)


def read_policies(evidence, digest):
    tables, models = evidence["tables"], evidence["models"]
    check(tables and models and {v["table_id"] for v in models.values()} == set(tables),
          "missing or unused strategy tables")
    for k, table in tables.items():
        check(digest(table) == k and len(table) == 169 and {r["class"] for r in table} == CLASSES,
              "changed strategy table")
    restored = {}
    for k, saved in models.items():
        model = dict(saved["body"], table=tables[saved["table_id"]])
        check("elapsed_ms" not in model and digest(model) == k, "changed complete policy")
        check(model["method"] == "preflop_mccfr" and model["samples"] == 2000 and
              model["train_samples"] == sum(row["visits"] for row in model["table"]) == 65536
              and model["adjustment_per_class"] == 256, "changed holdout or training budget")
        check_switches(model)
        restored[k] = model
    return restored


def write_report(path, report):
    # Put the human-readable results first. A compact appendix keeps the
    # complete response witnesses out of the timing rows, one object per line.
    metadata = {k: v for k, v in report.items() if k != "evidence"}
    with path.open("x", encoding="utf-8") as dest:
        dest.write(json.dumps(metadata, indent=2, ensure_ascii=False, allow_nan=False)[:-2])
        dest.write(',\n  "evidence": {\n')
        for i, kind in enumerate(("tables", "models")):
            if i:
                dest.write(",\n")
            dest.write(f'    "{kind}": {{\n')
            records = report["evidence"][kind].items()
            dest.write(",\n".join("      " + json.dumps(k) + ": " +
                                  json.dumps(v, separators=(",", ":"), allow_nan=False)
                                  for k, v in records))
            dest.write("\n    }")
        dest.write("\n  }\n}\n")


def verify_policy(tag, q, reply, *, require_breakdown=False, require_switches=False):
    base = reply.get("evaluation", reply)
    check(base["review_ready"] and base["samples"] == q["max_samples"], "incomplete baseline")
    fields = {"adaptive", "adaptive_error"}.intersection(reply)
    check(len(fields) == 1, "expected exactly one policy or failure reason")
    if "adaptive_error" in fields:
        reason = reply["adaptive_error"]
        check(isinstance(reason, str) and reason.strip(), "missing policy failure reason")
        return dict(error=reason)
    model = reply["adaptive"]
    n, rows = model["samples"], model["actions"]
    check(model["method"] == "preflop_mccfr" and n == q["max_samples"] and model["seed"] == q["seed"],
          "wrong policy method, seed or evaluation samples")
    check(model["elapsed_ms"] >= 0 and model["train_samples"] > 0, "missing training counts")
    menu = [key(a) for a in rows]
    check(menu == [key(a) for a in base["actions"]] and len(set(menu)) == len(menu), "policy menu")
    table = {r["class"]: r for r in model["table"]}
    check(len(model["table"]) == 169 and table.keys() == CLASSES, "wrong 169-class grid")
    visits = 0
    for item in table.values():
        count, weights = item["visits"], item["frequencies"]
        check(type(count) is int and count >= 0, "invalid visits")
        visits += count
        if count:
            check(len(weights) == len(rows) and all(0 <= x <= 1 for x in weights)
                  and near(math.fsum(weights), 1), "invalid class weights")
        else:
            check(weights == [], "strategy invented for unvisited class")
    check(visits == model["train_samples"], "training visits do not sum to reported samples")
    hero = table[hero_class(q["hero"])]
    check(hero["visits"] and hero["frequencies"] == [a["frequency"] for a in rows],
          "hand policy not taken from matching class")
    pos = reply["position"]
    stack = pos["seats"][pos["actor"]]["stack"]
    prior_jam = any(seat["state"] == "all_in" for seat in pos["seats"])
    # The reliability comparison also reads historical servers without
    # traces. Never accept partial coverage or skip validation of supplied data.
    traced = require_breakdown or any("breakdown" in a for a in rows)
    for i, a in enumerate(rows):
        ev, se, folds = a["ev"], a["se"], a["all_fold_frequency"]
        check(math.isfinite(ev) and math.isfinite(se) and se >= 0, "invalid estimate")
        check(-stack - 1e-8 <= ev <= sum(stacks(q)) - stack + 1e-8, "impossible chip gain")
        check(0 <= folds <= 1 and near(n * folds, round(n * folds)), "non-discrete all-fold count")
        if prior_jam or a["action"] == "fold":
            check(folds == 0, "impossible uncontested win")
        if a["action"] == "fold":
            check(ev == se == 0, "fold is not worth zero at this decision")
        if traced:
            check("breakdown" in a, "missing breakdown on one or more actions")
            check_breakdown(a, n)
            trace = a["breakdown"]
            for r in trace["outcomes"]:
                if r["count"]:
                    check(-stack <= r["ev"] <= sum(stacks(q)) - stack, "conditional EV outside support")
            if tag in {"H02", "H06"} and a["action"] == "call":
                check(trace["decisions"] == 0 and trace["outcomes"][2]["count"] == n,
                      "calling the last outstanding shove should go straight to showdown")
        if a["action"] in ("all_in", "raise_to") and folds == 1:
            check(near(ev, pos["pot"]) and near(se, 0), "uncontested raise must win the original pot")
        check(len(a["difference_se"]) == len(a["difference_loo"]) == len(rows), "matrix size")
        for j, b in enumerate(rows):
            sigma = a["difference_se"][j]
            lo, hi = a["difference_loo"][j]
            check(sigma == b["difference_se"][i] and [-hi, -lo] == b["difference_loo"][i],
                  "asymmetric paired estimates")
            check(abs(se - b["se"]) - 1e-7 <= sigma <= se + b["se"] + 1e-7, "impossible paired SE")
            check(lo - 1e-7 <= ev - b["ev"] <= hi + 1e-7, "paired mean outside deletion interval")
            if i == j:
                check(sigma == lo == hi == 0, "nonzero diagonal")
    # Historical comparisons also call this helper with pre-v0.28 binaries.
    # Never accept a partial matrix or bypass a supplied field on those.
    if require_switches or any("switch_to" in a for a in rows):
        check_switches(model)
    audit = discrete_oracle(tag, rows, n)
    result = dict(model)
    result["visited_classes"] = sum(t["visits"] > 0 for t in table.values())
    result["hero_visits"] = hero["visits"]
    result["table_sha256"] = hashlib.sha256(json.dumps(model["table"], sort_keys=True).encode()).hexdigest()
    if audit is not None:
        result["payout_check"] = audit
    return result


def negative_cases(post, cfg):
    q = dict(cfg, max_samples=8, budget_ms=2000, seed=42)
    question = {k: v for k, v in q.items() if k != "answer"}
    plain = post(DRILL, question)[0]
    check(post(DRILL, dict(question, adaptive=True))[0] == plain, "policy leaked into drill question")
    rq = review_input(q, plain)
    for path, body in [(DRILL, q), (REVIEW, rq)]:
        for bad in [1, "true", None]:
            post(path, dict(body, adaptive=bad), 422)
        for extra in [dict(adaptive=False), dict(adaptive=True, max_samples=7)]:
            reply = post(path, dict(body, **extra))[0]
            check(reply.get("evaluation", reply)["review_ready"] == (extra["adaptive"] is False),
                  "unexpected readiness")
            check(not {"adaptive", "adaptive_error"}.intersection(reply), "analysis without eligibility")
    flop = dict(stacks=[100, 100], sb=1, bb=2, ante=0, rake_bps=0, rake_cap=0,
                viewer=1, button=0, board=["5h", "Qc", "9d"], hole=["As", "Tc"],
                history=[dict(seat=0, action="call", to=0, street="preflop"),
                         dict(seat=1, action="check", to=0, street="preflop")],
                seed=42, max_samples=8, adaptive=True)
    result = post(REVIEW, flop)[0]
    check(result["review_ready"] and not {"adaptive", "adaptive_error"}.intersection(result),
          "adaptive policy should not run postflop")


def cross_check(post, tag, q, drill):
    extra = dict(explain=True, stress=True, optimize_sizes=True) if tag == "H03" else {}
    review, ms = post(REVIEW, dict(review_input(q, drill), adaptive=True, **extra))
    check(review["position"] == drill["position"], "review reconstructed a different position")
    check({"explanation", "jam_check", "sizing"}.intersection(review)
          == ({"explanation", "jam_check", "sizing"} if extra else set()), "optional analyses collided")
    report = verify_policy(tag, q, review, require_breakdown=True, require_switches=True)
    # The review may have extra raise amounts. Its paired baseline must
    # agree on both projected axes. Adaptive training uses the entire menu.
    index = {key(a): i for i, a in enumerate(review["actions"])}
    ids = [index[key(a)] for a in drill["choices"]]
    for i, action in zip(ids, drill["evaluation"]["actions"], strict=True):
        expected = dict(review["actions"][i])
        for field in ("difference_se", "difference_loo"):
            expected[field] = [expected[field][j] for j in ids]
        check(action == expected, "different paired baseline between review and drill")
    same = ids == list(range(len(index)))
    if same:
        check(without_time(review.get("adaptive", {})) == without_time(drill.get("adaptive", {}))
              and review.get("adaptive_error") == drill.get("adaptive_error"),
              "same-menu policy differs between review and drill")
    report.pop("table", None)
    return dict(same_ordered_menu=same, http_ms=ms, options=extra, policy=report)


def estimates(rows):
    return [{k: a[k] for k in ("action", "to", "ev", "se")} for a in rows]


def compare(base, current):
    before = {key(a): a["ev"] for a in base}
    after = {key(a): a["ev"] for a in current}
    return dict(same_menu=before.keys() == after.keys(),
                previous_highest=key(max(base, key=lambda r: r["ev"])),
                current_highest=key(max(current, key=lambda r: r["ev"])),
                delta_ev=[dict(action=m[0], to=m[1], change=after[m] - before[m])
                          for m in before if m in after])


def plain_answer(post, tag, q):
    reply, ms = post(DRILL, q)
    verify_position(tag, q, reply)
    check(not {"adaptive", "adaptive_error"}.intersection(reply), "policy must be opt-in")
    base = reply["evaluation"]
    check(base["review_ready"] and base["samples"] == q["max_samples"], "unfinished plain answer")
    return reply, ms


def run_case(post, tag, cfg, options):
    q = dict(cfg, seed=42, max_samples=options.samples, budget_ms=2000)
    plain, ms = plain_answer(post, tag, q)
    hands = dict(id=tag, input=q, position=plain["position"], actors=plain["actors"],
                 book=plain["book"]["actions"], plain_http_ms=ms, baseline=plain["evaluation"],
                 trials=[])
    panel = options.full or options.cases or tag in PANEL
    for index in range(options.repeat if panel else 1):
        request = dict(q, adaptive=True, seed=42 + index)
        answer, ms = post(DRILL, request)
        if index == 0:
            for field in ("choices", "answer", "book", "position", "actors"):
                check(plain[field] == answer[field], f"policy altered {field}")
            check(without_time(plain["evaluation"]) == without_time(answer["evaluation"]),
                  "policy altered paired baseline")
        else:
            check(plain["choices"] == answer["choices"] and plain["book"] == answer["book"],
                  "seed altered menu or strategy book")
        model = verify_policy(tag, request, answer, require_breakdown=True, require_switches=True)
        trial = dict(seed=request["seed"], http_ms=ms, policy=model)
        rows = answer["evaluation"]["actions"]
        if index:
            model.pop("table", None)
            trial["baseline_actions"] = estimates(rows)
        if "actions" in model:
            trial["baseline_to_policy"] = compare(rows, model["actions"])
        hands["trials"].append(trial)
        if index == 0 and panel:
            hands["review"] = cross_check(post, tag, request, answer)
            if tag == "H02" and "table" in model:
                # No private holding, submitted answer, or evaluation budget
                # should leak into training at this fixed public decision.
                alternate = dict(request, hero="AhAc", answer=dict(action="fold", to=0),
                                 max_samples=8 if q["max_samples"] != 8 else 16)
                other, duration = post(DRILL, alternate)
                other_model = verify_policy(tag, alternate, other, require_breakdown=True, require_switches=True)
                check(other_model.get("table") == model["table"], "private input influenced training")
                hands["training_invariance"] = dict(hero=alternate["hero"], samples=alternate["max_samples"],
                                                   table_sha256=other_model["table_sha256"], http_ms=duration)
            if options.repeat > 1:
                same, duration = post(DRILL, request)
                repeated = verify_policy(tag, request, same, require_breakdown=True, require_switches=True)
                check(without_time(repeated) == without_time(model),
                      "same-seed policy changed")
                check(without_time(same["evaluation"]) == without_time(answer["evaluation"]),
                      "same-seed baseline changed")
                hands["same_seed_repeat_ms"] = duration
    successful = [trial["policy"]["actions"] for trial in hands["trials"] if "error" not in trial["policy"]]
    if len(successful) > 1:
        hands["seed_spreads"] = [
            dict(action=group[0]["action"], to=group[0]["to"],
                 ev_range=max(a["ev"] for a in group) - min(a["ev"] for a in group),
                 frequency_range=max(a["frequency"] for a in group) - min(a["frequency"] for a in group))
            for group in zip(*successful, strict=True)]
        hands["same_highest"] = len({key(max(rows, key=lambda r: r["ev"])) for rows in successful}) == 1
    return hands


def add_previous(binary, cases):
    with server(binary) as post:
        for case in cases:
            old, ms = plain_answer(post, case["id"], case["input"])
            check(old["position"] == case["position"] and old["actors"] == case["actors"],
                  "previous binary reconstructed a different position")
            old_rows = old["evaluation"]["actions"]
            previous = dict(http_ms=ms, actions=estimates(old_rows), book=old["book"]["actions"],
                            to_plain=compare(old_rows, case["baseline"]["actions"]))
            model = case["trials"][0]["policy"]
            if "actions" in model:
                previous["to_policy"] = compare(old_rows, model["actions"])
            case["previous"] = previous


def stats(cases):
    trials = [t for c in cases for t in c["trials"]]
    reviews = [c["review"] for c in cases if "review" in c]
    changes = [c["trials"][0]["baseline_to_policy"] for c in cases if "baseline_to_policy" in c["trials"][0]]
    times = dict(plain_http_ms=[c["plain_http_ms"] for c in cases],
                 adaptive_http_ms=[t["http_ms"] for t in trials],
                 adaptive_engine_ms=[t["policy"]["elapsed_ms"] for t in trials if "elapsed_ms" in t["policy"]],
                 review_http_ms=[r["http_ms"] for r in reviews])
    return dict(positions=len(cases), trials=len(trials), reviews=len(reviews),
                errors=sum("error" in run["policy"] for run in trials + reviews),
                same_menu_checks=sum(r["same_ordered_menu"] for r in reviews),
                same_seed_checks=sum("same_seed_repeat_ms" in c for c in cases),
                cross_seed_checks=sum("same_highest" in c for c in cases),
                same_highest_across_seeds=sum(c.get("same_highest", False) for c in cases),
                compared_first_seed=len(changes),
                changed_highest=sum(x["previous_highest"] != x["current_highest"] for x in changes),
                plain_highest_jam=sum(x["previous_highest"][0] == "all_in" for x in changes),
                adaptive_highest_jam=sum(x["current_highest"][0] == "all_in" for x in changes),
                **{k: summary(v) for k, v in times.items() if v})


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--full", action="store_true", help="Cross-check both APIs on every selected position")
    parser.add_argument("--samples", type=int, help="Evaluation deals, default 128 or 2000 with --full")
    parser.add_argument("--repeat", type=int, help="Distinct seeds for panel cases, default 2 or 3 with --full. "
                        "Use 1 to skip all repeats. Otherwise also repeat seed 42 once.")
    parser.add_argument("--cases", help="Comma-separated IDs such as H02,H06,P09 or first N cases")
    parser.add_argument("--previous", type=Path, help="Run the same plain answers on a previous drill binary")
    parser.add_argument("--output", type=Path, help="New JSON report path, never overwritten")
    args = parser.parse_args()
    if args.samples is None:
        args.samples = 2000 if args.full else 128
    if args.repeat is None:
        args.repeat = 3 if args.full else 2
    if not 8 <= args.samples <= 10000 or args.repeat < 1:
        parser.error("use 8..10000 samples and at least one seed")
    if args.output and args.output.exists():
        parser.error("select a new --output path")
    binary = Path(os.environ.get("POKERLAB_BIN", ROOT / "target/release" /
                                 ("pokerlab.exe" if os.name == "nt" else "pokerlab"))).resolve()
    selected = load_cases(args.cases)
    cases = []
    with server(binary) as post:
        negative_cases(post, next(iter(selected.values())))
        for tag, cfg in selected.items():
            try:
                case = run_case(post, tag, cfg, args)
            except Exception as err:
                raise RuntimeError(f"failed {tag} ({cfg['players']} players)") from err
            cases.append(case)
            print(f"{tag} {len(case['trials'])} seed(s), {case['trials'][0]['http_ms']:.1f} ms", flush=True)
    report = dict(binary_sha256=hashlib.sha256(binary.read_bytes()).hexdigest(),
                  samples=args.samples, repeat=args.repeat, full=args.full, cases=cases)
    if args.previous:
        add_previous(args.previous.resolve(), cases)
        report["previous_sha256"] = hashlib.sha256(args.previous.read_bytes()).hexdigest()
    report["summary"] = {label: stats(group) for label, prefix in (("holdout", "H"), ("published", "P"))
                         if (group := [c for c in cases if c["id"].startswith(prefix)])}
    if args.output:
        with args.output.open("x", encoding="utf-8") as dest:
            json.dump(report, dest, ensure_ascii=False, allow_nan=False, indent=2)
            dest.write("\n")
    print(json.dumps(report["summary"]))
    check(not any(s["errors"] for s in report["summary"].values()),
          "policy unavailable on at least one case; inspect the recorded reasons")


if __name__ == "__main__":
    main()
