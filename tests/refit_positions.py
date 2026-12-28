"""Freeze two disjoint panels using only the unanswered preflop question API.

  python -B tests/refit_positions.py --binary ./pokerlab --library target/preflop-library --output draw.json
  python -B tests/refit_positions.py --verify docs/examples/refit-positions.json

Pass --binary and --library to --verify to reproduce each *blind* draw.
Consumers can call positions("main") or positions("holdout"). Copy the stored
request with hero for later study. Do not include deal_seed in that request.
"""
import argparse
from collections import Counter
from hashlib import sha256
import json
from pathlib import Path
import re

from library_parity import digest, distinct, encode, manifest, post, read_index
from precision_quality import FROZEN as PRECISION, tasks
from preflop_policy import check


ARCHIVE = Path(__file__).resolve().parents[1] / "docs/examples/refit-positions.json"
FORMAT = "refit_positions_v1"
# Digests from the first unanswered draws. A future front-end version may
# reproduce the hands with a different executable but may not replace them.
DRAW_SHA256 = {
    "main": "0c43c0b3cbfc2a177cb2cfc861dbfc9869bca9492d82e486f77cb163512f7143",
    "holdout": "5dc2e166e0a4450a6ea59410b51c993619ff9ccf54714c17d00fe3e5006b8a21",
}
# Public routes selected before drawing any hero cards. Each line is one
# seat count. No ranking by strategy, answers, EV, hand class or outcome.
TAGS = {
    "main": (
        "p2-limp3-s9", "p2-face5-s7",
        "p3-face-s0", "p3-flat-s4",
        "p4-isolate-s9", "p4-squeeze-s6",
        "p5-cold-s6", "p5-multi-s8",
        "p6-isolate-s10", "p6-limps-s5",
        "p7-flat-s3", "p7-three-s2",
        "p8-face-s0", "p8-multi-s7",
        "p9-flat-s3", "p9-squeeze-s6",
    ),
    "holdout": (
        "p2-isolate-s3", "p2-face13-s6",
        "p3-face22-s10", "p3-squeeze-s5",
        "p4-flat-s3", "p4-four-s8",
        "p5-face-s0", "p5-multi-s7",
        "p6-isolate-s9", "p6-flat-s4",
        "p7-cold-s6", "p7-multi-s8",
        "ante-8-hj-face", "p8-squeeze-s5",
        "p9-flat-s4", "p9-three-s3",
    ),
}
METHOD = [
    "Choose two public spots per seat count in each panel from the standard library before dealing. "
    "Include custom raises, multiway pots, prior actions by the actor, uneven stacks and antes. "
    "Designed coverage, not a traffic-weighted sample.",
    "Exclude both precision panels and three-sb-vs-btn-85. Compare full public paths after dividing "
    "all amounts by their GCD, ignoring alternative menus and card suits.",
    "deal_seed = first six bytes of SHA-256 of ASCII rr.refit.v1/{panel}/{id} as an unsigned "
    "big-endian integer. One joint draw conditional on public preflop history. Keep the actor's "
    "two cards unchanged, including duplicates across different spots. No retries or hand filters.",
    "Only unanswered preflop_drill calls. No policy, EV, opponents' cards, or runout recorded. "
    "At evaluation use request as stored, without adding deal_seed.",
]


def public_plan():
    catalog = {r["id"]: r["request"] for r in manifest.generate("standard")}
    blocked = [r["request"] for panel in PRECISION for r in tasks(panel)]
    blocked.append(catalog["three-sb-vs-btn-85"])
    used = {manifest.public_key(q) for q in blocked}
    check(len(used) == 65, "changed exclusions")
    seeds, plan = set(), {}
    for panel, tags in TAGS.items():
        plan[panel] = []
        for tag in tags:
            q = catalog[tag]
            key = manifest.public_key(q)
            check(key not in used, "duplicate or excluded public spot")
            used.add(key)
            raw = sha256(f"rr.refit.v1/{panel}/{tag}".encode("ascii")).digest()
            seed = int.from_bytes(raw[:6], "big")
            check(seed not in seeds, "reused deal seed")
            seeds.add(seed)
            plan[panel].append(dict(id=tag, request=q, deal_seed=seed))
        check(Counter(catalog[t]["players"] for t in tags) == {n: 2 for n in range(2, 10)},
              "wrong seat coverage")
    return plan


def draw(binary, library):
    meta, rows = read_index(library)
    check(meta["tier"] == "standard", "use the standard library")
    catalog = {r["id"]: r["request"] for r in rows}
    source = dict(binary_sha256=digest(binary.read_bytes()), library=meta,
                  precision_panels=PRECISION)
    panels = public_plan()
    with manifest.local_server(binary, "--preflop-library", str(library.resolve())) as conn:
        for group in panels.values():
            for spot in group:
                q = spot["request"]
                check(encode(catalog[spot["id"]]) == encode(q), "different library request")
                reply, _ = post(conn, "preflop_drill", dict(q, deal_seed=spot["deal_seed"]))
                actors, pos = manifest.replay(q)
                check(set(reply) == {"hero", "actors", "position", "choices"} and
                      reply["actors"] == actors and reply["position"] == pos and
                      reply["choices"] == manifest.expected_menu(q, pos), "invalid blind response")
                spot["request"] = dict(q, hero=reply["hero"])
    check(source["binary_sha256"] == digest(binary.read_bytes()) and read_index(library)[0] == meta,
          "source changed during capture")
    return dict(format=FORMAT, source=source, method=METHOD, **panels)


def summarize(doc):
    check(doc["format"] == FORMAT and doc["method"] == METHOD, "wrong selection protocol")
    src = doc["source"]
    check(src["library"]["tier"] == "standard" and
          src["library"]["public_sha256"] == manifest.PUBLIC_DIGEST["standard"] and
          src["precision_panels"] == PRECISION, "changed public library or exclusion set")
    for h in (src["binary_sha256"], src["library"]["index_sha256"]):
        check(len(h) == 64 and bytes.fromhex(h).hex() == h, "malformed source hash")
    summary = {}
    for panel, plan in public_plan().items():
        ante = unequal = custom = multi = returning = 0
        menus, depths = [], []
        for row, spot in zip(doc[panel], plan, strict=True):
            q = spot["request"]
            hero = row["request"]["hero"]
            check(re.fullmatch(r"([2-9TJQKA][cdhs]){2}", hero) and hero[:2] != hero[2:],
                  "not a real two-card hand")
            check(encode(row) == encode(dict(spot, request=dict(q, hero=hero))), "changed public draw")
            actors, pos = manifest.replay(q)
            menus.append(len(manifest.expected_menu(q, pos)))
            depths.extend(stack/q["bb"] for stack in (q.get("stacks") or [q["buy_in"]]))
            ante += q["ante"] > 0
            unequal += "stacks" in q
            custom += "include_to" in q
            multi += sum(s["state"] == "active" for s in pos["seats"]) >= 3
            returning += pos["actor"] in actors
        summary[panel] = dict(spots=len(plan), two_per_size=list(range(2, 10)), ante=ante,
                              uneven_stacks=unequal, custom_raises=custom, three_plus_active=multi,
                              actor_has_acted=returning, menu_sizes=[min(menus), max(menus)],
                              stack_span_bb=[min(depths), max(depths)],
                              public_plan_sha256=digest(encode(plan)), panel_sha256=digest(encode(doc[panel])))
        check(summary[panel]["panel_sha256"] == DRAW_SHA256[panel], "changed blind hand or position")
    return summary


def verify(path):
    doc = json.loads(path.read_bytes(), object_pairs_hook=distinct)
    check(set(doc) == {"format", "source", "method", "main", "holdout", "summary", "sha256"}
          and encode(summarize(doc)) == encode(doc["summary"])
          and doc["sha256"] == digest(encode({k: v for k, v in doc.items() if k != "sha256"})),
          "changed refit archive")
    return doc


def positions(panel):
    check(panel in TAGS, "select main or holdout")
    return verify(ARCHIVE)[panel]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    action = parser.add_mutually_exclusive_group(required=True)
    action.add_argument("--verify", type=Path)
    action.add_argument("--output", type=Path)
    parser.add_argument("--binary", type=Path)
    parser.add_argument("--library", type=Path)
    args = parser.parse_args()
    if bool(args.binary) != bool(args.library) or args.output and not args.binary:
        parser.error("capture and live verification require --binary and --library")
    if args.verify:
        doc = verify(args.verify)
        if args.binary:
            replay = draw(args.binary, args.library)
            check(all(encode(doc[k]) == encode(replay[k]) for k in TAGS), "different unanswered draw")
    else:
        if args.output.exists():
            parser.error("choose a new output file")
        doc = draw(args.binary, args.library)
        doc["summary"] = summarize(doc)
        doc["sha256"] = digest(encode(doc))
        with args.output.open("x", encoding="utf-8", newline="\n") as dest:
            json.dump(doc, dest, indent=2, allow_nan=False)
            dest.write("\n")
    print(json.dumps(doc["summary"], indent=2))


if __name__ == "__main__":
    main()
