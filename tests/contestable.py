"""Compare postflop prices and range inference through the real HTTP endpoint."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import subprocess
from urllib.parse import urlsplit

from review_explanation import check, check_ranges, post
from review_prices import query


def position(deep, response, amount):
    def step(seat, action, to=0, street="flop"):
        return dict(seat=seat, action=action, to=to, street=street)

    return query([1000, 30, 500 if deep else 30], sb=2, bb=5, viewer=2,
                 board=["2c", "3d", "4h"], hole=["Ac", "Ad"], max_samples=256,
                 history=[step(0, "call", street="preflop"), step(1, "call", street="preflop"),
                          step(2, "check", street="preflop"), step(1, "raise_to", 12),
                          step(2, "call"), step(0, "raise_to", amount), step(1, response)])


def compare(port, deep, response):
    reports = []
    for amount in (25, 400):
        q = position(deep, response, amount)
        r = post(port, q)
        check_ranges(q, r)
        check(r["position"]["seats"][0]["bet"] == amount, "lost original wager")
        reports.append(r)
    a, b = reports
    def ranges(r):
        return {s["seat"]: dict(s["combos"]) for s in r["explanation"]["ranges"]}
    left, right = map(ranges, reports)
    distance = {str(i):sum(abs(x - right[i][name]) for name, x in row.items()) / 2
                for i, row in left.items()}
    def actions(r):
        return [(row["action"], row["to"], row["ev"], row["se"])
                for row in r["actions"]]
    return dict(deep=deep, response=response, range_total_variation=distance,
                short_call_remaining=[r["position"]["legal"]["call_add"] for r in reports],
                actions=[actions(r) for r in reports], identical=actions(a)==actions(b))


def locked_river(port):
    history = [dict(seat=i, street="preflop", action="call" if i < 2 else "check", to=0)
               for i in (0, 1, 2)]
    for street in ("flop", "turn", "river"):
        history.extend(dict(seat=i, street=street, action="check", to=0)
                       for i in ((1, 2, 0) if street != "river" else (1, 2)))
    q = query([1000, 30, 30], sb=2, bb=5, viewer=0, rake_bps=0, rake_cap=0,
              hole=["2c","2d"], board=["As","Ks","Qs","Js","Ts"], seed=519,
              history=history, include_to=[25,400], max_samples=64)
    r = post(port,q)
    check_ranges(q,r)
    return [[a["action"],a["to"],a["ev"],a["se"]] for a in r["actions"]
            if a["to"] in (25,400) or a["action"]=="all_in"]


def replay(exe):
    with subprocess.Popen([str(exe),"--bind","127.0.0.1:0"],stdout=subprocess.PIPE,text=True,
                          creationflags=getattr(subprocess,"CREATE_NO_WINDOW",0),
                          env={k:v for k,v in os.environ.items() if not k.startswith("POKERLAB_")}) as p:
        try:
            server=urlsplit(p.stdout.readline().split()[1])
            check(server.hostname=="127.0.0.1" and server.port,"invalid test server")
            cases=[compare(server.port,deep,response) for deep in (False,True)
                   for response in ("call","fold")]
            river=locked_river(server.port)
        finally:
            p.terminate()
    return dict(binary_sha256=hashlib.sha256(exe.read_bytes()).hexdigest(),cases=cases,river=river)


def main():
    parser=argparse.ArgumentParser()
    parser.add_argument("--output",type=Path)
    parser.add_argument("--previous",type=Path)
    args=parser.parse_args()
    report=replay(Path(os.environ["POKERLAB_BIN"]).resolve())
    if args.previous:
        report["previous"]=replay(args.previous.resolve())
    if args.output:
        args.output.write_text(json.dumps(report,indent=2,allow_nan=False)+"\n",encoding="utf-8")
    for item in report["cases"]:
        tv=item["range_total_variation"]
        if item["deep"]:
            check(tv["0"]>0 and item["short_call_remaining"]==[13,388],"lost real deep bet")
        else:
            check(tv["0"]==0 and item["short_call_remaining"]==[13,13],"unmatched bet leaked")
            check(item["identical"],"uncallable amount changed realized values")
        # Marginals in the response already condition on disjoint cards. A
        # deeper third player alters the raiser's range, which in turn changes
        # blockers for the caller. The independent pre-blocker weights are
        # checked directly in search/posterior/prices.rs for both stack sizes.
        if not item["deep"] and item["response"]=="call":
            check(tv["1"]==0,"short caller priced against an ineligible pot")
    check(len(report["river"])==3 and all(row[2:]==[5,0] for row in report["river"]),
          "The three remaining players must split 90 equally, netting 5 each from this decision")
    print("4 price pairs and a three-way all-in split passed.")


if __name__=="__main__":
    main()
