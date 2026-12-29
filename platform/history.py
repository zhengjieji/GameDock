"""Idempotent per-player results. Replay material never enters the leaderboard rows."""
import json
import re
import zlib

from auth_store import Problem, now, DAY

SCHEMA = """
CREATE TABLE IF NOT EXISTS results(
 game TEXT NOT NULL, match TEXT NOT NULL, room TEXT NOT NULL, ended INTEGER NOT NULL,
 mode TEXT NOT NULL, lineup TEXT NOT NULL, PRIMARY KEY(game,match)
);
CREATE TABLE IF NOT EXISTS scores(
 game TEXT NOT NULL, match TEXT NOT NULL, uid TEXT NOT NULL, seat INTEGER NOT NULL,
 win INTEGER NOT NULL, place INTEGER, delta INTEGER NOT NULL, bb INTEGER,
 PRIMARY KEY(game,match,uid), FOREIGN KEY(game,match) REFERENCES results(game,match)
);
CREATE INDEX IF NOT EXISTS scores_player ON scores(uid,game);
CREATE INDEX IF NOT EXISTS results_time ON results(ended);
CREATE TABLE IF NOT EXISTS films(
 game TEXT NOT NULL, match TEXT NOT NULL, uid TEXT NOT NULL, expires INTEGER NOT NULL,
 body BLOB NOT NULL, PRIMARY KEY(game,match,uid),
 FOREIGN KEY(game,match,uid) REFERENCES scores(game,match,uid)
);
CREATE INDEX IF NOT EXISTS expiry ON films(expires);
"""
KEY = re.compile("[a-zA-Z0-9_-]{1,96}")
MAX_FILMS = 2 * 1024**3
SAFE = ("name","bot","seat","rank","win","team","delta","bb","left")


def encode(data):
    return json.dumps(data, ensure_ascii=False, allow_nan=False, separators=(",",":"))


def pack(game, result):
    players = result["players"]
    if not KEY.fullmatch(result["id"]) or not 1 <= len(players) <= 64:
        raise ValueError("invalid result")
    humans = sum(not p["bot"] for p in players)
    mode = "solo" if humans == 1 else "human" if humans == len(players) else "mixed"
    lineup = [{k:p[k] for k in SAFE if k in p} for p in players]
    match = result["id"]
    meta = (game, match, result["room"], int(result["ended"]), mode, encode(lineup))
    scores, movies = [], []
    for player in players:
        uid, seat = player.get("uid"), player["seat"]
        if not uid or player["bot"]:
            continue
        scores.append((game,match,uid,seat,int(player["win"]),player.get("rank"),
                       int(player["delta"]),player.get("bb")))
        # The producer either provides private exports keyed by participant ID
        # or a public, completed deal plus views indexed by original seat.
        view = result.get("replays",{}).get(uid)
        if view is None and result.get("replay"):
            source = result["replay"]
            view = {k:v for k,v in source.items() if k != "views"}
            view.update(source["views"][seat], me=seat)
        if view is not None:
            movies.append((game,match,uid,meta[3]+30*DAY,zlib.compress(encode(view).encode(),3)))
    return meta, scores, movies


class History:
    def __init__(self, store, catalog):
        self.store, self.catalog = store, catalog
        self.db = store.db
        self.db.executescript(SCHEMA)
        self.cleanup()

    def accept(self, batch):
        with self.store.transaction():
            for meta, scores, movies in batch:
                created = self.db.execute("INSERT OR IGNORE INTO results VALUES(?,?,?,?,?,?)",meta)
                if not created.rowcount:
                    continue
                self.db.executemany("INSERT INTO scores VALUES(?,?,?,?,?,?,?,?)",scores)
                self.db.executemany("INSERT INTO films VALUES(?,?,?,?,?)",movies)
            self.cleanup()

    def cleanup(self):
        self.db.execute("DELETE FROM films WHERE expires<=?",(now(),))
        size = self.store.one("SELECT coalesce(sum(length(body)),0) n FROM films")["n"]
        if size > MAX_FILMS:
            for r in self.db.execute("SELECT rowid,length(body) n FROM films ORDER BY expires,rowid").fetchall():
                self.db.execute("DELETE FROM films WHERE rowid=?", (r["rowid"],))
                size -= r["n"]
                if size <= MAX_FILMS:
                    break

    def personal(self, user, query):
        try:
            limit = max(1, min(50, int(query.get("limit",20))))
            offset = max(0, min(10000000, int(query.get("offset",0))))
        except ValueError:
            raise Problem("页码不正确")
        args, where = [user["uid"]], "s.uid=?"
        for name in ("game","mode"):
            selected = query.get(name)
            if selected and selected != "all":
                args.append(selected)
                where += f" AND r.{name}=?"
        if user["game"]:
            where += " AND r.game=? AND r.room=?"
            args.extend([user["game"],user["room"]])
        source = " FROM scores s JOIN results r USING(game,match) WHERE " + where
        summary = [dict(r) for r in self.db.execute("""
            SELECT s.game,count(*) played,sum(win) wins, sum(coalesce(place=1,0)) first,
                   sum(CASE WHEN bb>0 THEN delta ELSE 0 END) net,
                   round(sum(CASE WHEN bb>0 THEN delta*1.0/bb ELSE 0 END),3) bb,
                   sum(CASE WHEN bb IS NULL THEN delta ELSE 0 END) upgrades
            """ + source + " GROUP BY s.game",args)]
        rows = self.db.execute("""SELECT s.game,s.match id,s.seat,s.win,s.place rank,s.delta,s.bb,
            r.room,r.ended,r.mode,r.lineup,EXISTS(SELECT 1 FROM films f
                WHERE f.game=s.game AND f.match=s.match AND f.uid=s.uid AND f.expires>?) movie
            """ + source + " ORDER BY r.ended DESC,r.rowid DESC LIMIT ? OFFSET ?",[now(),*args,limit,offset])
        items = []
        for row in rows:
            item = dict(row)
            item["players"] = [dict(p,me=p["seat"]==row["seat"]) for p in json.loads(item.pop("lineup"))]
            item["win"] = bool(row["win"])
            if item.pop("movie") and row["game"] in self.catalog.hosts:
                item["replay_url"] = self.catalog.url(row["game"])+"#replay="+row["id"]
            items.append(item)
        return dict(items=items,summary=summary,total=sum(s["played"] for s in summary))

    def replay(self, user, game, match):
        row = self.store.one("""SELECT f.body,r.room FROM films f JOIN results r USING(game,match)
                   WHERE f.uid=? AND f.game=? AND f.match=? AND f.expires>?""",
                   user["uid"],game,match,now())
        if not row or (user["game"] and (user["game"] != game or user["room"] != row["room"])):
            raise Problem("复盘已过期或不存在",404)
        return {"replay":json.loads(zlib.decompress(row["body"]))}
