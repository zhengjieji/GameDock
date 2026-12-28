"""Independent byte decoder and auditing of the compiled flop exercises."""
from collections import Counter
from hashlib import sha256
from math import fsum, isfinite
from struct import unpack_from

from build_preflop_library import require

ASSET_SHA = "c6137a515240399a8cba69d8609dd7f363456b1eaaf7181453dfd5fd57b8e26c"


class Responses:
    def __init__(self, path):
        self.raw = path.read_bytes()
        require(self.raw[:8] == b"RRBR\x01\r\n\x1a" and sha256(self.raw).hexdigest() == ASSET_SHA, "asset hash")
        self.pos = 8
        self.archives = set()

    def take(self, public, result):
        header, initial, archive, length = unpack_from("<32s32s32sI", self.raw, self.pos)
        require(header == sha256(public).digest() and archive not in self.archives and any(initial), "asset binding")
        self.archives.add(archive)
        self.pos += 100
        end = self.pos+length
        response = {}
        for n in result["nodes"]:
            oop, ip = unpack_from("<dd", self.raw, self.pos)
            self.pos += 16
            require(all(isfinite(g) and g >= 0 for g in (oop, ip)), "bad gain")
            if n["id"] == 0:
                require(abs(oop+ip-result["gap"]) < 1e-7, "inconsistent root improvement")
            count = len(n["actions"])+1
            rows = []
            for c in n["combos"]:
                if not c["reach"]:
                    rows.append(None)
                    continue
                vals = unpack_from(f"<{count}d", self.raw, self.pos)
                self.pos += count*8
                require(0 <= vals[0] <= 1 and all(isfinite(v) for v in vals), "invalid row")
                rows.append([c["combo"], *vals])
            response[str(n["id"])] = dict(actor=n["actor"], board=n["board"], source_id=n["source_id"],
                                          rows=rows, oop_gain=oop, ip_gain=ip)
        require(end == self.pos, "invalid lesson length")
        return response

    def done(self):
        require(len(self.archives) == 120 and len(self.raw) == self.pos, "missing or duplicated lesson")


def assess(doc, response):
    q, root = doc["request"], doc["result"]
    limit = .005+1e-12
    counts = Counter()
    routes = {0: (False, {})}
    for n in root["nodes"]:
        rare, path = routes.pop(n["id"])
        side, pot = n["actor"], n["pot"]
        info = response[str(n["id"])]
        local = (info["ip_gain"]+info["oop_gain"])/(2*pot)
        gains, scored = [], 0
        for c, row in zip(n["combos"], info["rows"], strict=True):
            if not c["reach"]:
                require(row is None, "unreachable values")
                continue
            hand, own, *br = row
            ev = c["action_ev"]
            require(hand == c["combo"] and abs(path.get((side, hand), 1)-own) < 1e-11, "wrong own path")
            require(all(x >= y-1e-8 and x <= q["pot"]+q["stack"]+1e-8
                        for x, y in zip(br, ev, strict=True)), "response outside feasible range")
            gains.append(c["reach"]*(max(br)-c["ev"]))
            counts["checked_values"] += len(ev)
            if c["reach"] <= 1e-8:
                continue
            counts["eligible"] += 1
            chips = limit*pot
            flags = []
            if rare or own < 1e-4 or root["gap"] > limit*2*q["pot"]:
                flags.append("prior_or_global")
            if any(p >= .01 and max(ev)-x > chips for p, x in zip(c["strategy"], ev)):
                flags.append("conflict")
            if not flags:
                counts["previously_scoreable"] += 1
            if local > limit:
                flags.append("local")
            intervals = []
            for i in range(len(ev)):
                low = max(0, max(x for j, x in enumerate(ev) if i != j) - br[i])
                high = max(0, max(x for j, x in enumerate(br) if i != j) - ev[i])
                intervals.append((low, high))
            if any(low <= chips < high for low, high in intervals):
                flags.append("boundary")
            winner = ev.index(max(ev))
            if max(br)-br[winner] > 1e-8*pot and max(ev)-ev[br.index(max(br))] > 1e-8*pot:
                counts["flips"] += 1
            changed = any(v-x > chips for v, x in zip(br, ev))
            certified = all(ev[winner] > upper+chips for i, upper in enumerate(br) if i != winner)
            if changed and not certified:
                flags.append("continuation")
            if flags:
                counts.update(flags)
                counts["comparison_only"] += 1
            else:
                counts["scoreable"] += 1
                scored += 1
                counts["clear_despite_shift"] += int(changed)
        require(abs(fsum(gains)-info[side+"_gain"]) < 1e-7, "actor gain mismatch")
        counts["no_scored_hands"] += int(scored == 0)
        for i, a in enumerate(n["actions"]):
            if a["child"] is None:
                continue
            child = path.copy()
            for c in n["combos"]:
                key = (side, c["combo"])
                child[key] = child.get(key, 1)*c["strategy"][i]
            mass = fsum(c["reach"]*c["strategy"][i] for c in n["combos"])
            routes[a["child"]] = rare or mass < 1e-6, child
    require(not routes, "unvisited children")
    return counts
