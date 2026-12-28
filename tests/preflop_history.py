"""Independently rescore the public-history flop call/fold calibration.

POKERLAB_HISTORY_ROWS=1 cargo test -p arena-bots --release --lib history_calibration -- --ignored --nocapture > .build-tools/history26.log
python tests/preflop_history.py [--oracle dist/preflop-history-0250.csv]
python tests/preflop_history.py --verify

The archive includes the exact model prices and decision counts. Rechecking the
statistics needs neither Cargo nor dist. To rerun the hand evaluator and policy,
regenerate the log with the ignored Rust test above.
"""
import argparse
import csv
import hashlib
from itertools import combinations
import json
from math import fsum, isclose, isfinite, sqrt
from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]
ARCHIVE = ROOT / "docs/benchmarks/preflop-history-0260.json"
HOLES = list(combinations([c for c in range(52) if c not in (45, 23, 0)], 2))
EIGHTS = HOLES.index((24, 26))
MODELS = ("old_bettor", "ranged_bettor")
MASKS = [0, 1, 3]
N, EXTRA, SEED = 32, 2048, 26015719
# Numeric fingerprint of all 3,528 v0.25.0 prices. The original CSV had
# 12 decimal places; round both sources once to avoid binary tie differences.
LEGACY_7DP = "2fa04a4b921abc360e3329c35208e634a8c7e2baebd4673400621a76f070cd73"


def require(condition, label):
    if not condition:
        raise ValueError(label)


def compare(got, want, label):
    """Exact structure and counts. Allow only accumulation noise for floats."""
    if isinstance(want, dict):
        require(isinstance(got, dict) and got.keys() == want.keys(), label + " fields")
        for key in want:
            compare(got[key], want[key], f"{label}.{key}")
    elif isinstance(want, list):
        require(isinstance(got, list) and len(got) == len(want), label + " length")
        for i, x in enumerate(want):
            compare(got[i], x, f"{label}[{i}]")
    elif isinstance(want, float):
        require(type(got) in (int, float) and isclose(got, want, abs_tol=1e-10, rel_tol=1e-11),
                f"{label}: {got} != {want}")
    else:
        require(type(got) is type(want) and got == want, f"{label}: {got} != {want}")


def unique(pairs):
    result = dict(pairs)
    require(len(result) == len(pairs), "duplicate JSON field")
    return result


def load_log(path):
    blob = path.read_bytes()
    encoding = "utf-16" if blob[:2] in (b"\xff\xfe", b"\xfe\xff") else "utf-8-sig"
    raw = {"hands": {"A": [], "B": []}, "policy": {}}
    for line in blob.decode(encoding).splitlines():
        marker, _, data = line.strip().partition(" ")
        if not marker.startswith("HISTORY_"):
            continue
        row = json.loads(data, object_pairs_hook=unique)
        if marker == "HISTORY_HAND":
            raw["hands"][row["line"]].append(row)
        elif marker == "HISTORY_POLICY":
            require(row["line"] not in raw["policy"], "duplicate HISTORY_POLICY")
            raw["policy"][row["line"]] = row
        else:
            require(marker == "HISTORY_BASE" and "base" not in raw, "unexpected " + marker)
            raw["base"] = row
    return raw


def bounded(x, low, high, label):
    require(type(x) in (float, int) and isfinite(x) and low <= x <= high, label)


def counts(values, size, n, label):
    require(isinstance(values, list) and len(values) == size
            and all(type(x) is int and 0 <= x <= n for x in values), label)


def compatible(mass):
    """Remove both blocked-card totals and add back the double subtraction."""
    blocked = [0.] * 52
    for (a, b), w in zip(HOLES, mass):
        blocked[a] += w
        blocked[b] += w
    total = fsum(mass)
    return [total - blocked[a] - blocked[b] + w for (a, b), w in zip(HOLES, mass)]


def validate_inputs(tag, rows):
    require(len(rows) == len(HOLES), f"{tag}: missing holdings, set POKERLAB_HISTORY_ROWS=1")
    classes = {}
    for i, ((a, b), row) in enumerate(zip(HOLES, rows)):
        label = f"{tag} {a},{b}"
        compare(row["line"], tag, label)
        compare(row["hole"], [a, b], label)
        priors = [row["sb_prior"], row["bb_prior"]]
        for w in priors:
            bounded(w, .002, 1., label + " prior")
        k = a // 4, b // 4, a % 4 == b % 4
        compare(priors, classes.setdefault(k, priors), label + " within-class prior")
        bounded(row["uniform_call_bb"], -10.65, 26.65, label + " uniform EV")
        require(len(row["jam_if_bettor"]) == 2, label + " jam models")
        for p in row["jam_if_bettor"]:
            bounded(p, .045 - 1e-12, .045 + .955 * .68 + 1e-12, label + " jam")
        n = EXTRA if i == EIGHTS else N
        compare(row["samples"], n, label + " repeats")
        calls, changed = row["calls"], row["changed_vs_old"]
        counts(calls, 3, n, label + " calls")
        counts(changed, 3, n, label + " mismatches")
        require(changed[0] == 0, label + " old self-comparison")
        for c, d in zip(calls, changed):
            require(abs(c - calls[0]) <= d <= min(c + calls[0], 2*n - c - calls[0])
                    and (d + c - calls[0]) % 2 == 0, label + " impossible pairing")
    require(len(classes) == 169, tag + " classes")
    for key in ("sb_prior", "bb_prior"):
        compare(max(r[key] for r in rows), 1., f"{tag} {key} peak")


def betting(tag, rows, check):
    """Independent BB policy stream, sampled separately from the SB calls."""
    jams = check["jams"]
    require(len(jams) == len(rows), tag + " BB holdings")
    for pair in jams:
        counts(pair, 2, N, tag + " BB counts")
    sb_mass = compatible([r["sb_prior"] for r in rows])
    weights = [r["bb_prior"] * m for r, m in zip(rows, sb_mass)]
    total = fsum(weights)
    result = {"expected": [], "observed": [], "se": []}
    z = []
    for j in range(2):
        probs = [r["jam_if_bettor"][j] for r in rows]
        mean = fsum(w*p for w, p in zip(weights, probs)) / total
        observed = fsum(w*c[j] for w, c in zip(weights, jams)) / (N * total)
        se = sqrt(fsum(w*w*p*(1-p) for w, p in zip(weights, probs)) / N) / total
        z.append((observed - mean) / se)
        require(abs(z[-1]) <= 6, tag + " BB jam diagnostic > 6 SE")
        result["expected"].append(mean)
        result["observed"].append(observed)
        result["se"].append(se)
    compare(check, dict(result, masks=[0, 3], samples_per_bettor=N, jams=jams), tag + " BB")
    return dict(result, masks=[0, 3], samples_per_bettor=N, z=z)


def score(row, ev):
    """Call/fold decisions share seeds across policies within a holding."""
    n = row["samples"]
    p = [c/n for c in row["calls"]]
    decision_ev = [q * ev for q in p]
    call_loss = [q * max(-ev, 0.) for q in p]
    fold_loss = [(1-q) * max(ev, 0.) for q in p]
    # For paired indicators D = I_new - I_old, E[D^2] is the mismatch rate.
    pair_se = [abs(ev) * sqrt(max(0., d/n - (q-p[0])**2) / (n-1))
               for q, d in zip(p, row["changed_vs_old"])]
    return {
        "call_rate": p, "decision_ev_bb": decision_ev,
        "bad_call_loss_bb": call_loss, "bad_fold_loss_bb": fold_loss,
        "loss_bb": [x+y for x, y in zip(call_loss, fold_loss)],
        "gain_vs_old_bb": [v-decision_ev[0] for v in decision_ev],
        "loss_se_bb": [abs(ev) * sqrt(q*(1-q)/(n-1)) for q in p],
        "paired_se_bb": pair_se,
    }


def aggregate(rows, prices, prior):
    # Each combo is one stratum. More trials for 8c8h only affect precision.
    total = fsum(w * a for w, (a, _, _, _) in zip(prior, prices))
    jam = fsum(w * m for w, (_, m, _, _) in zip(prior, prices))
    weights = [w * m / jam for w, (_, m, _, _) in zip(prior, prices)]
    result = {
        "jam_rate": jam / total,
        "always_call_bb": fsum(w*ev for w, (_, _, ev, _) in zip(weights, prices)),
        "optimal_bb": fsum(w*max(ev, 0.) for w, (_, _, ev, _) in zip(weights, prices)),
        "uniform_oracle_loss_bb": fsum(
            w*abs(ev) for w, (_, _, ev, _), row in zip(weights, prices, rows)
            if (ev > 0.) != (row["uniform_call_bb"] > 0.)),
    }
    for key in prices[0][3]:
        result[key] = []
        for j in range(3):
            values = (w*s[key][j] for w, (_, _, _, s) in zip(weights, prices))
            result[key].append(sqrt(fsum(x*x for x in values)) if key.endswith("_se_bb")
                               else fsum(values))
    compare(result["loss_bb"], [result["optimal_bb"]-v for v in result["decision_ev_bb"]],
            "loss identity")
    return result


def line_summary(tag, rows, policy):
    validate_inputs(tag, rows)
    for key, want in dict(line=tag, holdings=len(HOLES), seed=SEED, repeats=N,
                          eights_repeats=EXTRA, caller_masks=MASKS).items():
        compare(policy[key], want, f"{tag} {key}")
    bb = [r["bb_prior"] for r in rows]
    available = compatible(bb)
    example = {k: rows[EIGHTS][k] for k in ("calls", "samples", "changed_vs_old", "uniform_call_bb")}
    result = {"betting_check": betting(tag, rows, policy["betting_check"]), "8c8h": example}
    rust_fields = ("jam_rate", "always_call_bb", "optimal_bb", "loss_bb", "call_rate",
                   "gain_vs_old_bb", "paired_se_bb")
    for j, model in enumerate(MODELS):
        masses = compatible([w*r["jam_if_bettor"][j] for w, r in zip(bb, rows)])
        prices = []
        for row, a, m in zip(rows, available, masses):
            label = f"{tag} {model} {row['hole']}"
            ev = row[model]["call_bb"]
            bounded(ev, -10.65, 26.65, label + " EV")
            s = score(row, ev)
            compare(row[model], dict(available=a, jam_mass=m, jam_rate=m/a, call_bb=ev,
                    loss_bb=s["loss_bb"], paired_se_bb=s["paired_se_bb"]), label)
            prices.append((a, m, ev, s))
        a, m, ev, s = prices[EIGHTS]
        example[model] = dict(s, call_bb=ev, jam_rate=m/a)
        result[model] = {}
        for name, prior in (("uniform_sb", [1.]*len(rows)),
                            ("history_sb", [r["sb_prior"] for r in rows])):
            totals = aggregate(rows, prices, prior)
            compare(policy[model][name], {k: totals[k] for k in rust_fields}, f"{tag} {model} {name}")
            result[model][name] = totals
        compare(result[model]["history_sb"]["jam_rate"], result["betting_check"]["expected"][j],
                f"{tag} {model} SB vs BB normalization")
    return result


def baseline(raw, lines, oracle):
    a, b = raw["hands"]["A"], raw["hands"]["B"]
    controls = []
    for x, y in zip(a, b):
        compare(x["uniform_call_bb"], y["uniform_call_bb"], "uniform EV across lines")
        compare(x["jam_if_bettor"][0], y["jam_if_bettor"][0], "uniform betting across lines")
        compare(x["calls"][0], y["calls"][0], "old SB matched decisions")
        controls.append([x["uniform_call_bb"], x["old_bettor"]["call_bb"], y["old_bettor"]["call_bb"]])
    data = "".join("%d,%d,%.7f,%.7f,%.7f\n" % (*h, *c) for h, c in zip(HOLES, controls))
    require(hashlib.sha256(data.encode()).hexdigest() == LEGACY_7DP, "0.25.0 control fingerprint")
    if oracle:
        with oracle.open(encoding="utf-8-sig", newline="") as f:
            reader = csv.reader(f)
            compare(next(reader), "hole_low,hole_high,uniform_call_bb,limp_call_bb,raise_call_bb".split(","),
                    "CSV header")
            records = list(reader)
        require(len(records) == len(HOLES), "CSV length")
        for row, hole, control in zip(records, HOLES, controls):
            require(len(row) == 5 and tuple(map(int, row[:2])) == hole and
                    all(abs(float(x)-y) < 1e-10 for x, y in zip(row[2:], control)), f"CSV {hole}")
    flips = {m: sum(x[m]["call_bb"] * y[m]["call_bb"] < 0 for x, y in zip(a, b)) for m in MODELS}
    require(flips["old_bettor"] == 72, "historical sign reversals")
    checked = raw["base"]["checked_csv_values"]
    require(type(checked) is int and checked in (0, 3*len(HOLES)), "partial Rust control check")
    old_loss = [lines[t]["old_bettor"]["uniform_sb"]["uniform_oracle_loss_bb"] for t in "AB"]
    compare(raw["base"], dict(board="Kd7s2c", holdings=len(HOLES), hole="8c8h",
            call_bb_uniform_limp_raise=controls[EIGHTS], sign_changes=flips["old_bettor"],
            uniform_oracle_loss_bb_limp_raise=old_loss, checked_csv_values=checked), "control")
    return dict(raw["base"], legacy_numeric_sha256_7dp=LEGACY_7DP, sign_changes_by_model=flips)


def summarize(raw, oracle):
    require(set(raw["hands"]) == set(raw["policy"]) == {"A", "B"}, "missing history")
    lines = {t: line_summary(t, raw["hands"][t], raw["policy"][t]) for t in "AB"}
    return {
        "setup": {
            "board": "Kd7s2c", "sb": 10, "bb": 20, "stacks": [373, 373], "rake": 0,
            "A": "SB limp, BB raise to 160, SB call", "B": "SB raise to 40, BB raise to 160, SB call",
            "pot_before_bb_jam": 320, "call_chips": 213, "final_pot": 746,
            "holdings_per_line": len(HOLES), "compatible_bettors": 1081, "runouts_per_pair": 990,
            "seed": SEED, "repeats": N, "8c8h_repeats": EXTRA,
            "caller_masks": MASKS, "caller_columns": ["old", "caller_only", "both"],
            "betting_columns": list(MODELS),
        },
        "interpretation": [
            "BB units at the SB decision after a BB shove. Fold EV is zero. Loss is max(call EV, 0) minus policy EV.",
            "Hold BB fixed within each comparison. Its holdings always use BB history. Old bettor prices against uniform SB, ranged bettor against history SB.",
            "SB masks use uniform priors, BB history only, or both histories. uniform_sb and history_sb reweight the SB population by prior times compatible BB shove mass.",
            "uniform_oracle uses deterministic signs from all-uniform prices. It differs from the sampled old policy.",
            "SE covers sampled decisions only. A zero estimated SE can reflect no variation in 32 trials. Paired SE compares only against old.",
            "Lines and models reuse seeds. No independent comparisons across lines or direct paired SE for caller_only vs both.",
            "BB jam calibration uses a separate stream, not the realized actions for scoring. The six-SE diagnostic is a sanity check.",
            "Exact runouts and model prices come from Rust. Shared public likelihoods are assumptions. This one flop cannot establish whole-game strength or equilibrium.",
        ],
        "control": baseline(raw, lines, oracle),
        "lines": lines,
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--log", type=Path, default=ROOT / ".build-tools/history26.log")
    parser.add_argument("--output", type=Path, default=ARCHIVE)
    parser.add_argument("--verify", nargs="?", const=ARCHIVE, type=Path, help="rescore archived rows only")
    parser.add_argument("--oracle", type=Path, help="optional v0.25.0 CSV cross-check")
    args = parser.parse_args()
    if args.verify:
        saved = json.loads(args.verify.read_text(encoding="utf-8"), object_pairs_hook=unique)
        raw = saved["raw"]
    else:
        raw = load_log(args.log)
    compact = json.dumps(raw, sort_keys=True, separators=(",", ":"), allow_nan=False)
    report = summarize(raw, args.oracle)
    report["raw_sha256"] = hashlib.sha256(compact.encode()).hexdigest()
    if args.verify:
        compare({k: v for k, v in saved.items() if k != "raw"}, report, "archived summary")
        print("Verified", args.verify)
    else:
        # Keep summaries human-readable without expanding 2,352 records to tens of thousands of lines.
        header = json.dumps(report, ensure_ascii=False, allow_nan=False, indent=2)
        args.output.write_text(header[:-2] + ',\n  "raw": ' + compact + "\n}\n", encoding="utf-8")
        print("Wrote", args.output)
    for tag, line in report["lines"].items():
        for model in MODELS:
            history = line[model]["history_sb"]
            print(tag, model, "loss BB", [round(x, 6) for x in history["loss_bb"]],
                  "paired SE vs old", [round(x, 6) for x in history["paired_se_bb"]])


if __name__ == "__main__":
    main()
