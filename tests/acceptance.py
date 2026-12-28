"""Product-level release gates. Run beside rooms.py, optionally against loopback Docker."""
import collections
import concurrent.futures
import itertools
import json
import math
import os
import random
import time
import unittest
import urllib.error
import urllib.request

import rooms

RIVER = dict(board="2c 5d 8s Jh Kc".split(), oop=["AsAd", "7h6h", {"combo":"KdQd","weight":0.4}],
             ip=["QcQd","8h8d","AhTs"], pot=100, stack=450,
             bets=[50,100], raises=[70,100], max_raises=2, iterations=300)
FLOP = dict(board="As Kd 2h".split(), oop=["AhAc","3c4c"], ip=["KsKh"], pot=100,
            stack=50, bets=[50], iterations=60)
TURN = dict(FLOP, board=FLOP["board"]+["7s"], ip=["KsKh","QdQh"], stack=100, raises=[100], max_raises=1, iterations=250)


def rank5(cards):
    ranks = sorted(("..23456789TJQKA".index(c[0]) for c in cards), reverse=True)
    groups = sorted(((n,r) for r,n in collections.Counter(ranks).items()), reverse=True)
    mult, order = zip(*groups)
    flush = len({c[1] for c in cards}) == 1
    straight = len(order)==5 and (ranks[0]-ranks[-1]==4 or ranks==[14,5,4,3,2])
    if straight:
        return (8 if flush else 4, 5 if ranks[-2]==3 and ranks[0]==14 else ranks[0])
    if flush:
        return (5,*ranks)
    return ({(4,1):7,(3,2):6,(3,1,1):3,(2,2,1):2,(2,1,1,1):1}.get(mult,0),*order)


def check_river(config, result):
    """Slow independent best-response evaluator over compatible private deals."""
    tree = {n["id"]:n for n in result["nodes"]}
    pot=config["pot"]
    def hands(rows):
        return {x:1 if isinstance(x,str) else 0 for x in rows if isinstance(x,str)} | {
            x["combo"]:x["weight"] for x in rows if not isinstance(x,str)}
    ranges=[hands(config[k]) for k in ("oop","ip")]
    cards=lambda c: [c[:2],c[2:]]
    ranks={c:max(rank5(f) for f in itertools.combinations(cards(c)+config["board"],5))
           for r in ranges for c in r}
    probs = {n:{c["combo"]:c["strategy"] for c in node["combos"]} for n,node in tree.items()}
    rows = {n:{c["combo"]:c for c in node["combos"]} for n,node in tree.items()}
    weights = {n:{} for n in tree}
    def utility(me, optimize):
        total=mass=0.
        for mine,w in ranges[me].items():
            opp={c:v for c,v in ranges[1-me].items() if set(cards(mine)).isdisjoint(cards(c))}
            mass+=w*sum(opp.values())
            def walk(idx, reach, paid, mine_reach):
                node=tree[idx]
                actor=int(node["actor"]=="ip")
                scores=[]
                for k,action in enumerate(node["actions"]):
                    after=reach if actor==me else {c:v*probs[idx][c][k] for c,v in reach.items()}
                    put=paid.copy()
                    if action["to"]>0: put[actor]=action["to"]
                    if action["child"] is not None:
                        frequency = probs[idx][mine][k] if actor==me else 1.
                        u=walk(action["child"],after,put,mine_reach*frequency)
                    elif action["label"]=="Fold":
                        u=sum(after.values())*(-put[me] if actor==me else pot+put[actor])
                    else:
                        assert put[0]==put[1]
                        u=sum(v*(pot+put[me] if ranks[mine]>ranks[c] else -put[me]
                                 if ranks[mine]<ranks[c] else pot/2) for c,v in after.items())
                    scores.append(u)
                if actor!=me: return sum(scores)
                if optimize: return max(scores)
                # Given our actual cards and all previous actions, compare the
                # answer for *each* move, including moves with zero frequency.
                mass_here = sum(reach.values())
                weights[idx][mine] = mine_reach * mass_here
                actual = rows[idx][mine]["action_ev"]
                if not weights[idx][mine]:
                    if actual != [None] * len(scores):
                        raise AssertionError((idx, mine, "unreachable", actual))
                else:
                    for value, score in zip(actual, scores, strict=True):
                        if value is None or abs(score / mass_here - value) > 1e-7:
                            raise AssertionError((idx, mine, score / mass_here, value))
                return sum(p*v for p,v in zip(probs[idx][mine],scores))
            total+=w*walk(0,opp,[0,0],w)
        return total/mass
    oop,ip=utility(0,False),utility(1,False)
    if abs(oop+ip-pot)>1e-7:
        raise AssertionError((oop,ip,pot))
    for node, combos in weights.items():
        total=sum(combos.values())
        for hand, row in rows[node].items():
            expected=combos[hand]/total if total else 0.
            if abs(expected-row["reach"])>1e-8:
                raise AssertionError((node,hand,expected,row["reach"]))
    return oop,utility(0,True)+utility(1,True)-pot


class Acceptance(rooms.Rooms):
    # The inherited tests are run once by rooms.py.
    test_room=test_bot=test_river=None

    def submit(self,cfg):
        return "jobs/"+self.api("jobs",cfg,status=202)["id"]

    def solve(self,cfg):
        job=self.submit(cfg)
        deadline=time.monotonic()+20
        while time.monotonic()<deadline:
            x=self.api(job)
            if x["status"] in ("done","error","cancelled"):
                return job,x
            time.sleep(.02)
        self.fail("job did not complete")

    def test_full_tree_against_independent_reference(self):
        rng=random.Random(471)
        for k in range(12):
            cfg=dict(RIVER, pot=rng.randrange(20,301), stack=rng.randrange(50,551), iterations=10+20*k,
                     allow_all_in=k%2==0,max_raises=k%3)
            job,done=self.solve(cfg)
            self.assertEqual(done["status"],"done",done["error"])
            result=done["result"]
            value,gap=check_river(cfg,result)
            self.assertAlmostEqual(value,result["oop_ev"],places=7)
            self.assertAlmostEqual(gap,result["gap"],places=7)
            self.assertAlmostEqual(result["oop_ev"]+result["ip_ev"],cfg["pot"])
            self.assertEqual(self.api(job+"/nodes/0"),result["nodes"][0])
            reply=self.api(job+"/strategy",dict(combo="AsAd",node=0,board=cfg["board"]))
            self.assertEqual(reply["row"],result["nodes"][0]["combos"][0])
            self.api(job+"/strategy",dict(combo="AsAd",node=0,board=[]),status=409)

    def test_precise_wagers_against_independent_reference(self):
        cfg=dict(RIVER,pot=258,stack=610,bets=[50],raises=[],max_raises=0,iterations=50,
                 exact_actions=[dict(path=[0],to=[97]),dict(path=[0,97],to=[211]),
                                dict(path=[0,97,211],to=[325,610])])
        plan=self.api("jobs/estimate",cfg)
        self.assertTrue(plan["complete"] and plan["fits"])
        _,done=self.solve(cfg)
        self.assertEqual(done["status"],"done",done["error"])
        result=done["result"]
        for k in ("node_count","strategy_cells"):
            self.assertEqual(result[k],plan[k])
        nodes={n["id"]:n for n in result["nodes"]}
        node=nodes[0]
        for amount in (0,97,211):
            match=[a for a in node["actions"] if a["to"]==amount and a["child"] is not None]
            self.assertEqual(len(match),1)
            node=nodes[match[0]["child"]]
        self.assertEqual([a["to"] for a in node["actions"] if a["to"]>211],[325,610])
        value,gap=check_river(cfg,result)
        self.assertAlmostEqual(result["oop_ev"],value,places=7)
        self.assertAlmostEqual(result["gap"],gap,places=7)

    def test_flop_turn_and_normalization(self):
        plan=self.api("jobs/estimate",FLOP)
        self.assertEqual(plan["reasons"],["export_bytes"])
        self.assertEqual((plan["exported_nodes"],plan["export_bytes"]),(8808,61015770))
        _,oversized=self.solve(FLOP)
        self.assertIn("output exceeds",oversized["error"])
        for cfg in (dict(FLOP,export_runout=["7s","9d"]),TURN):
            job,out=self.solve(cfg)
            self.assertEqual(out["status"],"done",out["error"])
            result=out["result"]
            self.check_normalization(cfg,result)
            self.assertEqual(set(result["turn_quality"]),
                             {str(n["id"]) for n in result["nodes"] if len(n["board"]) == 4})
            root={k:v for k,v in cfg.items() if k!="export_runout"}
            _,summary=self.solve(dict(root,root_only=True))
            self.assertEqual(len(summary["result"]["nodes"]),1)
            self.assertAlmostEqual(result["oop_ev"],summary["result"]["oop_ev"])
            self.assertEqual(self.api(job+"?summary=true")["result"]["nodes"],len(result["nodes"]))
            if cfg["board"]==FLOP["board"]:
                self.assertEqual(result["node_count"],8808)
                self.assertTrue(result["river_quality"])
                if not os.environ.get("POKERLAB_URL"):
                    # Also inspect the original unprojected 8,808 nodes on
                    # the identical binary in the larger loopback profile.
                    from workstation import run_server, wait
                    c=run_server(self)
                    full=wait(self,c,c.submit(dict(FLOP,large_tree=True)))["result"]
                    self.assertEqual(len(full["nodes"]),8808)
                    self.check_normalization(FLOP,full)
                    for n in result["nodes"]:
                        original=n["source_id"]
                        self.assertEqual(n["combos"],full["nodes"][original]["combos"])
                        key={3:"flop_quality", 4:"turn_quality", 5:"river_quality"}[len(n["board"])]
                        self.assertEqual(result[key][str(n["id"])],full[key][str(original)])

    def check_normalization(self,cfg,result):
        print("Tree",len(cfg["board"]),result["node_count"],"gap",result["gap"])
        self.assertAlmostEqual(result["oop_ev"]+result["ip_ev"],cfg["pot"])
        for i,n in enumerate(result["nodes"]):
            self.assertEqual(i,n["id"])
            self.assertEqual(len(set(n["board"])),len(n["board"]))
            for c in n["combos"]:
                self.assertAlmostEqual(sum(c["strategy"]),1.)
                if c["reach"]>0:
                    self.assertAlmostEqual(sum(p*e for p,e in zip(c["strategy"],c["action_ev"])),c["ev"])

    def test_cache_permutation_and_dead_cards(self):
        _,a=self.solve(RIVER)
        perm=str.maketrans("cdhs","shdc")
        changed=dict(RIVER,board=[x.translate(perm) for x in RIVER["board"]],
                     oop=["AsAd".translate(perm),"7h6h".translate(perm),dict(combo="KdQd".translate(perm),weight=.4)],
                     ip=[x.translate(perm) for x in RIVER["ip"]])
        _,b=self.solve(changed)
        self.assertEqual(b["source"],"memory")
        self.assertEqual(a["result"]["gap"],b["result"]["gap"])
        self.assertEqual(b["result"]["nodes"][0]["board"],changed["board"])
        self.assertEqual(b["result"]["nodes"][0]["combos"][0]["combo"],changed["oop"][0])
        _,bad=self.solve(dict(RIVER,oop=["2cAh"]))
        self.assertEqual(bad["status"],"error")
        _,bad=self.solve(dict(FLOP,iterations=20000))
        self.assertEqual(bad["status"],"error")

    def test_cancel_and_pause(self):
        job=self.submit(dict(FLOP,iterations=1301,root_only=True))
        state=self.api(job,dict(pause=True),method="PATCH")
        self.assertEqual(state["status"],"paused",state)
        time.sleep(.08)
        first=self.api(job)
        time.sleep(.08)
        self.assertEqual(self.api(job)["current"],first["current"])
        self.api(job,dict(pause=False),method="PATCH")
        self.api(job,method="DELETE")
        self.assertEqual(self.api(job)["status"],"cancelled")

    def test_paused_workers_yield_to_other_clients(self):
        paused=[]
        try:
            for count in (1241,1242):
                path=self.submit(dict(FLOP,iterations=count,root_only=True))
                paused.append(path)
                self.assertEqual(self.api(path,dict(pause=True),method="PATCH")["status"],"paused")
            third=self.submit(dict(RIVER,iterations=311))
            for _ in range(100):
                if self.api(third+"?summary=true")["status"]=="done":break
                time.sleep(.02)
            self.assertEqual(self.api(third)["status"],"done")
        finally:
            for p in paused:self.api(p,method="DELETE")

    def test_full_range_request(self):
        deck=[r+s for r in "23456789TJQKA" for s in "cdhs" if r+s not in RIVER["board"]]
        combos=[a+b for a,b in itertools.combinations(deck,2)]
        _,out=self.solve(dict(RIVER,oop=combos,ip=combos,iterations=3,root_only=True))
        self.assertEqual(out["status"],"done",out["error"])
        self.assertEqual(out["result"]["pairs"],math.comb(47,2)*math.comb(45,2))
        self.assertAlmostEqual(out["result"]["oop_ev"]+out["result"]["ip_ev"],100,places=6)

    def test_concurrent_command_and_origin(self):
        host=self.host()
        self.api("join",dict(room=host["room"],name="Guest",buy_in=200))
        v=self.send(host,"start")
        def call(_):
            try:
                return self.send(host,"call",seq=v["seq"])["seq"]
            except AssertionError as e:
                if "409" not in str(e):raise
                return None
        with concurrent.futures.ThreadPoolExecutor(8) as pool:
            results=list(pool.map(call,range(16)))
        self.assertEqual(results.count(v["seq"]+1),1)
        self.assertEqual(self.state(host)["hand"]["pot"],10)
        with self.assertRaises(urllib.error.HTTPError) as ex:
            self.transport.open(urllib.request.Request(self.url+"/api/state",
                headers={"Origin":"https://cross-origin.invalid","X-Room":host["room"],"X-Token":host["token"]}))
        self.assertEqual(ex.exception.code,403)
        ex.exception.close()

    def test_tournament_and_partial_visibility(self):
        a=self.api("create",dict(name="A",capacity=2,bots=0,sb=1,bb=2,ante=1,
            min_buy_in=100,buy_in=100,max_buy_in=100,mode="tournament",
            levels=[dict(sb=1,bb=2,ante=1,hands=1),dict(sb=2,bb=4,ante=2,hands=2)]))
        b=self.api("join",dict(name="B",room=a["room"],buy_in=100))
        state=self.send(a,"start")
        self.assertEqual(state["hand"]["pot"],5)
        self.assertEqual(state["replay"],[])
        self.send(a,"call")
        for i in range(7):
            v=self.send(b if i==0 or i%2 else a,"check")
        for session in [a,b]:
            v=self.state(session)
            sequence=v["replay"]
            self.assertEqual(sequence[-1]["street"],"finished")
            self.assertEqual(sum((f["log"] for f in sequence),[]),v["hand"]["log"])
            for f in sequence[:-1]:
                self.assertFalse(f["seats"][1-v["me"]]["cards"])
                self.assertFalse(any(f["payouts"]))
                self.assertEqual(sum(s["stack"] for s in f["seats"])+f["pot"],200)
        self.send(b,"rebuy",409,buy_in=100)
        v=self.send(a,"start")
        self.assertEqual((v["level"],v["sb"],v["bb"],v["ante"]),(2,2,4,2))

    def test_tools(self):
        self.assertEqual(self.api("study/icm",dict(stacks=[1,1,1],payouts=[60,30]))["ev"],[30.]*3)
        self.api("study/equity",dict(hero="AsAs",board=[],players=3,samples=100,seed=3),status=422)
        a=self.api("study/match",dict(players=9,rounds=3,kind="loose",baseline="loose",seed=4,sb=1,bb=3,buy_in=600))
        self.assertAlmostEqual(a["bb100"],0)


if __name__=="__main__":
    unittest.main(verbosity=2)
