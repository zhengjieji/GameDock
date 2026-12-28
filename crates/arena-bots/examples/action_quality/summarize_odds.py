"""Post-hoc sensitivity of the external price audit to contestable call odds.

Run python -B crates/arena-bots/examples/action_quality/summarize_odds.py [report_directory] [--version 0151]
to write JSON to stdout. This analysis reads both archived price runs and
their paired replays. No fitting, search or deal generation takes place.
"""

import argparse
import hashlib
import json
import math
from pathlib import Path

if __package__:
    from . import summarize_prices as prices
else:
    import summarize_prices as prices


ARMS = prices.ARMS
PAIRS = prices.PAIRS
NAMES = prices.NAMES
check = prices.check
near = prices.near


def finite(x):
    return type(x) in (int, float) and math.isfinite(x)


def verify_deal(r, seats):
    label = r["id"]
    for field in ("amounts", "effective_to", "affected", "original", "contestable"):
        xs = r[field]
        check(isinstance(xs, list) and len(xs) == len(ARMS), f"{label}/{field}")
        if field in ("original", "contestable"):
            check(all(finite(x) for x in xs), label)
        else:
            check(all(type(x) is int and x >= int(field != "affected") for x in xs), label)
    check(finite(r["predicted"]) and type(r["off_menu"]) is bool, label)
    check(type(r["responders"]) is int and type(r["opponents"]) is int and
          1 <= r["responders"] <= r["opponents"] < seats, f"{label}/opponents")
    amounts = r["amounts"]
    check(r["off_menu"] == (amounts[2] != amounts[1]), f"{label}/menu")
    check(amounts[3] in (amounts[0], amounts[1]) and amounts[4] in (amounts[0], amounts[2]),
          f"{label}/guard")
    if amounts[1] == amounts[2]:
        check(amounts[3] == amounts[4] and r["predicted"] == 0, f"{label}/matched choices")
    cap = max(r["effective_to"])
    check(r["effective_to"] == [min(x, cap) for x in amounts], f"{label}/effective exposure")
    previous = {}
    for i, price in enumerate(amounts):
        result = tuple(r[k][i] for k in ("original", "contestable", "affected"))
        check(previous.setdefault(price, result) == result, f"{label}/same price diverged")
        check(result[2] or result[0] == result[1], f"{label}/changed without clipping")


def check_block(rows, source, label, cell=False):
    """Reconstruct pre-correction returns and contrasts directly from deals."""
    n = len(rows)
    check(n == source["n"] and sum(r["off_menu"] for r in rows) == source["off_menu"], label)
    for i in range(len(ARMS)):
        total = math.fsum(r["original"][i] for r in rows)
        target = source["profit_sum_bb"][i] if cell else source["profit_bb"][i] * n
        near(total, target, f"{label}/{ARMS[i]}")
        if not cell:
            excess = sum(r["effective_to"][i] < r["amounts"][i] for r in rows)
            check(excess == source[prices.ABOVE][i], f"{label}/excess")
    if not cell:
        near(math.fsum(r["predicted"] for r in rows) / n, source[prices.MODEL], f"{label}/model")
    for j, (key, a, b) in enumerate(PAIRS):
        gaps = [r["original"][a] - r["original"][b] for r in rows]
        if cell:
            total, squares = source["delta_sum_bb"][j], source["delta_sum_squares_bb2"][j]
        else:
            total, squares = prices.moments(source, j)
            for field, count in (("changed", sum(r["amounts"][a] != r["amounts"][b] for r in rows)),
                                 ("effective_changed", sum(r["effective_to"][a] != r["effective_to"][b]
                                                            for r in rows)),
                                 ("improved", sum(x > 0 for x in gaps)),
                                 ("worsened", sum(x < 0 for x in gaps))):
                check(count == source[key][field], f"{label}/{key}/{field}")
        near(math.fsum(gaps), total, f"{label}/{key}/sum")
        near(math.fsum(x*x for x in gaps), squares, f"{label}/{key}/squares")


def groups(rows):
    """Subgroups defined by the original deal and the frozen choices."""
    filters = {
        "multiway": lambda r: r["opponents"] >= 2,
        "one_opponent": lambda r: r["opponents"] == 1,
        "multiple_can_act": lambda r: r["responders"] >= 2,
        "one_can_act": lambda r: r["responders"] == 1,
        "off_menu": lambda r: r["off_menu"],
        "off_menu_multiway": lambda r: r["off_menu"] and r["opponents"] >= 2,
        "all_coverable": lambda r: r["amounts"] == r["effective_to"],
        "any_above_cover": lambda r: r["amounts"] != r["effective_to"],
        "candidate_above_cover": lambda r: r["amounts"][2] != r["effective_to"][2],
        "candidate_coverable": lambda r: r["amounts"][2] == r["effective_to"][2],
        "guarded_strategies_differ": lambda r: r["amounts"][3] != r["amounts"][4],
    }
    for name, predicate in filters.items():
        yield name, [r for r in rows if predicate(r)]
    for name, (field, val) in prices.CELL_TAGS.items():
        yield name, [r for r in rows if r["cell"][field] == val]


def load(folder, phase, seen, version="0150"):
    def read(prefix):
        path = folder / f"{prefix}-{phase}-{version}.json"
        text = path.read_text(encoding="utf-8-sig")
        return json.loads(text), hashlib.sha256(text.encode()).hexdigest()

    archive, original_hash = read("price")
    replay, replay_hash = read("odds")
    prices.verify(archive, phase, seen)
    for key, value in archive.items():
        if key != "model_us":
            check(replay[key] == value, f"{phase}/{key} differs from archived price audit")

    # Match by exact decimal ID, independently of the file order. The old
    # audit commits a seed range per cell, not individual realized returns.
    records = replay["odds_rows"]
    by_id = {r["id"]: r for r in records}
    check(len(records) == len(by_id) == archive["overall"]["n"], f"{phase}/duplicate ID")
    rows = []
    for cell in archive["cells"]:
        start = int(cell["first_id"])
        block = []
        for number in range(start, start + cell["n"]):
            key = str(number)
            check(key in by_id, f"{phase}/missing ID {key}")
            r = by_id.pop(key)
            verify_deal(r, cell["seats"])
            block.append(dict(r, cell=cell))
        check_block(block, cell, f"{phase}/{start}", cell=True)
        rows.extend(block)
    check(not by_id, f"{phase}/extra IDs")
    check_block(rows, archive["overall"], phase)
    for name, subset in groups(rows):
        check_block(subset, archive["diagnostics"][name], f"{phase}/{name}")
    return rows, dict(price_sha256_utf8_lf=original_hash, odds_sha256_utf8_lf=replay_hash,
                      deals=archive["deals"], matched_historical_fields=len(archive) - 1)


def estimate(values, size):
    """Centered variance from individual paired values, including interactions."""
    check(len(values) % size == 0, "unequal cell sizes")
    n_cells = len(values) // size
    means, variances = [], []
    for i in range(0, len(values), size):
        cell = values[i:i+size]
        mean = math.fsum(cell) / size
        means.append(mean)
        if size > 1:
            variances.append(math.fsum((x - mean)**2 for x in cell) / (size * (size - 1)))
    se = math.sqrt(math.fsum(variances)) / n_cells if size > 1 else None
    return dict(mean=math.fsum(means) / n_cells, se=se)


def effects(before, after, size):
    # The pre/post covariance matters. Subtract within each original deal
    # before computing any standard error, even if the result is usually zero.
    change = [y - x for x, y in zip(before, after)]
    return dict(original=estimate(before, size), contestable=estimate(after, size),
                change=estimate(change, size), changed_count=sum(d != 0 for d in change))


def frequencies(rows):
    def count(pairs):
        n, clips, affected, changed = 0, 0, 0, 0
        for r, i in pairs:
            n += 1
            clips += r["affected"][i]
            affected += r["affected"][i] > 0
            changed += r["original"][i] != r["contestable"][i]
        return dict(branches=n, clipping_events=clips, clipped_branches=affected,
                    payoff_changed_branches=changed, fraction_clipped=affected / n,
                    fraction_payoff_changed=changed / n)

    unique = ((r, i) for r in rows for i, amount in enumerate(r["amounts"])
              if amount not in r["amounts"][:i])
    clipped = sum(any(r["affected"]) for r in rows)
    changed = sum(r["contestable"] != r["original"] for r in rows)
    return dict(decisions_with_clipping=clipped, decisions_with_payoff_change=changed,
                fraction_decisions_clipped=clipped / len(rows),
                fraction_decisions_payoff_changed=changed / len(rows),
                unique_decision_amount=count(unique),
                by_arm={name: count((r, i) for r in rows) for i, name in enumerate(ARMS)})


def summarize(rows, stratified):
    n = len(rows)
    size = prices.N if stratified else n
    result = dict(n=n, se_method="stratified" if stratified else "unstratified",
                  off_menu=sum(r["off_menu"] for r in rows), frequency=frequencies(rows),
                  predicted_vs_fixed_bb=math.fsum(r["predicted"] for r in rows) / n)
    if stratified:
        cells = [r["cell"] for r in rows[::size]]
        result["cells"] = n // size
        result["profit_bb"] = {
            name: effects([r["original"][i] for r in rows], [r["contestable"][i] for r in rows], size)
            for i, name in enumerate(ARMS)
        }
        result["contestable_joint_ci95_bb"] = {}
    result["paired_bb"] = {}
    for j, (_, a, b) in enumerate(PAIRS):
        if not stratified and j not in (0, 1, 3, 5):
            continue
        before = [r["original"][a] - r["original"][b] for r in rows]
        after = [r["contestable"][a] - r["contestable"][b] for r in rows]
        pair = effects(before, after, size)
        result["paired_bb"][NAMES[j]] = pair
        if stratified:
            # The archived raw moments and the new centered deal-level
            # calculation should give the same estimates before clipping.
            mean, se = prices.stratified(cells, j)
            near(pair["original"]["mean"], mean, NAMES[j])
            near(pair["original"]["se"], se, NAMES[j])
        if stratified and j < 2:
            corrected = pair["contestable"]
            result["contestable_joint_ci95_bb"][NAMES[j]] = prices.interval(corrected["mean"], corrected["se"])
    return result


def collect(folder, version="0150"):
    phases, seen, all_rows = {}, set(), []
    for phase in prices.PHASES:
        rows, info = load(folder, phase, seen, version)
        all_rows.extend(rows)
        phases[phase] = dict(**info, **summarize(rows, True))
    check(len(all_rows) == len(seen) == 240 * prices.N, "combined ID coverage")
    return dict(
        analysis="post_hoc_contestable_call_odds", units="BB per eligible decision",
        notes=[
            "All historical fields except model_us must match the corresponding archived price report. Individual original payoffs are checked against archived cell sums and paired moments.",
            "Only the simulated external callers' odds after the isolated wager change. The hand selection, amounts, prior betting and hero policy remain fixed.",
            "Each phase, table size, street and external family defines one independent cell of 16 paired decisions. Round and combined errors use equally weighted cell means.",
            "Paired change is the within-deal difference of candidate-minus-control gains under contestable versus original odds. Joint normal intervals use Bonferroni for two contestable contrasts in each summary.",
            "Clipping events count opponent decisions. Branch and deal counts record any clipping or change. Unique branches count each amount once per deal.",
            "Subgroups overlap and use unstratified paired errors. Multiway includes all-in opponents. The replay reuses the original deals and is a sensitivity check with simulated policies.",
        ],
        phases=phases, combined=summarize(all_rows, True),
        subgroups={name: summarize(rows, False) for name, rows in groups(all_rows)})


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("directory", type=Path, nargs="?", default=prices.BENCHMARKS)
    parser.add_argument("--version", choices=prices.VERSIONS, default="0150")
    args = parser.parse_args()
    print(json.dumps(collect(args.directory, args.version), indent=2, allow_nan=False))
