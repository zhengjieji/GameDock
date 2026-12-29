"""Admission, operations and live room discovery for a single GameDock hub."""
import asyncio
from contextlib import asynccontextmanager
import json
import logging
from pathlib import Path
import re
import shutil
import time

from aiohttp import ClientError, ClientTimeout
import psutil

from auth_store import now, Problem, text
from catalog import CODE
from history import History, pack

BASE = dict(humans=32,rooms=8,bots=16,solves=1,maintenance=False,pause_solves=False)
RANGES = dict(humans=(1,128),rooms=(1,64),bots=(0,64),solves=(1,1))
SCHEMA = """
CREATE TABLE IF NOT EXISTS configuration(id INTEGER PRIMARY KEY CHECK(id=1), settings TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS activity(uid TEXT PRIMARY KEY, seen INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS audit(at INTEGER NOT NULL, actor TEXT NOT NULL, action TEXT NOT NULL,
                                  target TEXT NOT NULL, reason TEXT NOT NULL);
"""
HEAVY = re.compile(r"/api/(?:jobs(?:/(?:[^/]+/)?(?:estimate|resume|sweep|view|checkpoint-[a-z]+))?|solve(?:/.*)?|study/.*|decisions/studies)")
INTERNAL = {"close","rooms","results","ack"}


class Resources:
    def __init__(self, db_path):
        self.path = Path(db_path or ".").resolve().parent
        self.busy = None
        self.last = 0
        self.reading = {}
        self.sample()

    def sample(self):
        tick = time.monotonic()
        if self.reading and tick-self.last < 2:
            return self.reading
        vm = psutil.virtual_memory()
        space = shutil.disk_usage(self.path)
        cpu = psutil.cpu_percent()
        self.busy = (self.busy or tick) if cpu > 75 else None
        low = vm.available < min(8*1024**3, vm.total*.15) or space.free < min(8*1024**3, space.total*.04)
        self.last = tick
        self.reading = dict(cpu=cpu,free_memory=round(vm.available/1024**3,1),
                            free_disk=round(space.free/1024**3,1),
                            pressure=low or (self.busy is not None and tick-self.busy >= 30))
        return self.reading


def checked_limits(body, current):
    values = body.get("limits",body)
    if not isinstance(values,dict):
        raise Problem("请输入有效配额")
    limits = dict(current)
    for field, value in values.items():
        if field in {"action","reason"}:
            continue
        if field in RANGES:
            lo,hi = RANGES[field]
            if type(value) is not int or not lo<=value<=hi:
                raise Problem("配额超出可用范围")
        elif field not in {"maintenance","pause_solves"} or type(value) is not bool:
            raise Problem("设置项无效")
        limits[field] = value
    return limits


def expand(game, source):
    players = [{k:p[k] for k in ("name","uid","seat","online","bot","host","autoplay","team") if k in p}
               for p in source["players"]]
    if not CODE.fullmatch(source["code"]) or not source["id"]:
        raise ValueError("invalid room")
    row = {k:source[k] for k in ("id","code","phase","capacity","solo","can_join","buy_in") if k in source}
    return dict(row,game=game,players=players,humans=sum(not p["bot"] for p in players),
                bots=sum(bool(p["bot"]) for p in players),
                delegated=sum(bool(not p["bot"] and p.get("autoplay")) for p in players))


def seats(rooms):
    return dict(humans=sum(r["humans"] for r in rooms),rooms=len(rooms),
                bots=sum(r["bots"]+r.get("delegated",0) for r in rooms))


def check_admission(change, game, uid, rooms, limits, pressure):
    table = next((r for r in rooms if r["game"]==game and r["code"]==change.code),None)
    own = next((p for p in table["players"] if p.get("uid")==uid),None) if table else None
    if own and (change.join or (change.takeover and own.get("autoplay"))):
        return
    occupied = seats(rooms)
    if change.create:
        if limits["maintenance"] or pressure:
            raise Problem("暂时停止开新房，已有牌局可以继续",503,"maintenance")
        if any(p["host"] and p.get("uid")==uid for r in rooms for p in r["players"]):
            raise Problem("你已经有一间房，请先返回原房间或移交房主",409,"already_host")
        if occupied["rooms"] >= limits["rooms"]:
            raise Problem("房间已满，请稍后再开房",429,"rooms_full")
    if (change.create or change.join) and occupied["humans"] >= limits["humans"]:
        raise Problem("在线座位已满，请稍后再试",429,"seats_full")
    extra = change.bots
    if change.fill and table:
        extra = max(0, table["capacity"]-len(table["players"]))
    if extra and (occupied["bots"]+extra>limits["bots"] or pressure):
        raise Problem("电脑席位已满，请减少电脑人数或稍后再试",429,"bots_full")


class Operations:
    def __init__(self, hub):
        self.hub = hub
        self.catalog = hub.catalog
        self.store = hub.store
        self.db = hub.store.db
        self.db.executescript(SCHEMA)
        self.history = History(self.store,self.catalog)
        self.resources = Resources(self.db.execute("PRAGMA database_list").fetchone()[2])
        self.gate = asyncio.Lock()
        self.flushing = asyncio.Lock()
        self.active = {}
        config = self.store.one("SELECT settings FROM configuration WHERE id=1")
        self.limits = checked_limits(json.loads(config["settings"]),BASE) if config else dict(BASE)

    def seen(self, row):
        t, uid = now(), row["uid"]
        if t - self.active.get(uid,0) >= 10:
            self.active[uid] = t
            self.db.execute("INSERT OR REPLACE INTO activity VALUES(?,?)",(uid,t))

    async def call(self, game, operation, data=None):
        if game not in self.catalog.backends or operation not in INTERNAL:
            raise Problem("无效的房间操作")
        headers = self.hub.headers(game,"dock_service")
        headers["X-Platform-Role"]="member"
        async with self.hub.client.request("GET" if data is None else "POST",
                self.catalog.backends[game]+"/api/platform/"+operation,headers=headers,
                json=data,timeout=ClientTimeout(total=4),allow_redirects=False) as response:
            if response.status!=200:
                raise Problem("房间状态已变化，请刷新后重试",409 if response.status in (404,409) else 503)
            return await response.json()

    async def directory(self):
        async def read(game):
            try:
                report = await self.call(game,"rooms")
                return [expand(game,r) for r in report["rooms"]],int(report.get("solves",0))
            except (Problem,KeyError,ValueError,TypeError,ClientError,OSError,asyncio.TimeoutError):
                return None
        games = [k for k,spec in self.catalog.specs.items() if "rooms" in spec["capabilities"]]
        reports = await asyncio.gather(*(read(k) for k in games))
        rooms, unavailable, solves = [], [], 0
        for key,report in zip(games,reports):
            if report is None:
                unavailable.append(key)
            else:
                rooms.extend(report[0])
                solves += report[1]
        return rooms, unavailable, solves

    async def sync(self):
        async def poll(game):
            try:
                data = await self.call(game,"results")
                if data["results"]:
                    batch = await asyncio.to_thread(lambda:[pack(game,r) for r in data["results"]])
                    self.history.accept(batch)
                    await self.call(game,"ack",dict(ids=[r[0][1] for r in batch]))
            except (ClientError,Problem,asyncio.TimeoutError,OSError):
                return
            except Exception as err:
                logging.error("Result import %s: %s",game,type(err).__name__)
        async with self.flushing:
            await asyncio.gather(*(poll(k) for k,t in self.catalog.specs.items() if "history" in t["capabilities"]))

    async def maintain(self):
        while True:
            await asyncio.sleep(3)
            self.resources.sample()
            self.active = {k:t for k,t in self.active.items() if t>now()-120}
            await self.sync()

    @asynccontextmanager
    async def admission(self, session, game, method, path, headers, raw):
        if method != "POST":
            yield
            return
        if HEAVY.fullmatch(path) and (self.limits["pause_solves"] or self.resources.sample()["pressure"]):
            raise Problem("当前暂停新的计算任务",503,"solves_paused")
        change = self.catalog.admission(game,path,headers,raw)
        if change is None:
            yield
            return
        # Keep the lock until the game has accepted or rejected the mutation.
        # A concurrent create in a different game must see this allocation.
        async with self.gate:
            rooms, unavailable, _ = await self.directory()
            if unavailable:
                raise Problem("正在恢复房间服务，请稍后重试",503,"directory_unavailable")
            check_admission(change,game,session["uid"],rooms,self.limits,self.resources.sample()["pressure"])
            if not self.hub.still_active(session):
                raise Problem("请重新登录",401,"expired")
            yield

    async def lobby(self, user):
        rooms, unavailable, _ = await self.directory()
        mine = []
        for room in rooms:
            player = next((p for p in room["players"] if p.get("uid")==user["uid"]),None)
            if player and (not user["game"] or (room["game"],room["code"])==(user["game"],user["room"])):
                room.pop("players")
                mine.append(dict(room,host=player["host"],url=self.catalog.room_link(room)))
        return dict(games=self.catalog.public,rooms=mine,maintenance=self.limits["maintenance"],unavailable=unavailable)

    async def find(self, body):
        code = text(body,"code").strip().upper()
        if not CODE.fullmatch(code):
            raise Problem("请输入六位房间号")
        rooms, unavailable, _ = await self.directory()
        return dict(matches=[dict(game=r["game"],url=self.catalog.room_link(r)) for r in rooms
                             if r["code"]==code and r["can_join"]],unavailable=unavailable)

    def members(self, rooms):
        online = {p["uid"] for r in rooms for p in r["players"] if p.get("uid") and p["online"]}
        sql = """SELECT a.uid id,username,name,0 guest,coalesce(t.seen,0) last_seen,
                     d.uid IS NOT NULL disabled,s.uid IS NOT NULL live
              FROM accounts a LEFT JOIN activity t USING(uid) LEFT JOIN disabled d USING(uid)
              LEFT JOIN sessions s ON a.uid=s.uid AND s.expires>?
              UNION ALL SELECT s.uid,'',s.guest_name,1,coalesce(t.seen,0),0,1
              FROM sessions s LEFT JOIN activity t USING(uid) WHERE game<>'' AND expires>?
              ORDER BY last_seen DESC"""
        users = []
        for row in self.db.execute(sql,(now(),now())):
            u = dict(row)
            u["online"] = bool(u.pop("live") and (u["last_seen"]>now()-45 or u["id"] in online))
            u.update(guest=bool(row["guest"]),disabled=bool(row["disabled"]))
            users.append(u)
        return users

    async def admin(self):
        rooms, unavailable, solves = await self.directory()
        members = self.members(rooms)
        usage = dict(seats(rooms),online=sum(m["online"] for m in members),solves=solves,
                     **self.resources.sample())
        audit = [dict(r) for r in self.db.execute("SELECT * FROM audit ORDER BY rowid DESC LIMIT 50")]
        return dict(rooms=rooms,unavailable=unavailable,usage=usage,users=members,limits=self.limits,audit=audit)

    async def update(self, user, body):
        op = text(body,"action")
        reason = text(body,"reason").strip()
        if op!="limits" and (not reason or len(reason)>160):
            raise Problem("请输入不超过 160 字的操作原因")
        async with self.gate:
            if not self.hub.still_active(user):
                raise Problem("请重新登录",401)
            if op=="limits":
                limits = checked_limits(body,self.limits)
                target = "全站"
                reason = encode_limits(limits)
                self.db.execute("INSERT OR REPLACE INTO configuration VALUES(1,?)",(json.dumps(limits),))
                self.limits = limits
            elif op in ("close","revoke"):
                key,code,rid = text(body,"game"),text(body,"code"),text(body,"id")
                rooms, _, _ = await self.directory()
                if not any((r["game"],r["id"],r["code"])==(key,rid,code) for r in rooms):
                    raise Problem("房间已关闭或已更新",409)
                if not self.hub.still_active(user):
                    raise Problem("请重新登录",401)
                if op=="close":
                    await self.call(key,"close",dict(id=rid,code=code))
                self.db.execute("DELETE FROM invites WHERE game=? AND room=?",(key,code))
                target = f"{key} · {code}"
            elif op in ("enable","disable","logout"):
                uid = text(body,"uid")
                if uid=="owner":
                    raise Problem("当前管理员不能对自己执行此操作",403)
                member = self.store.one("SELECT username FROM accounts WHERE uid=?",uid)
                session = self.store.one("SELECT token,guest_name FROM sessions WHERE uid=?",uid)
                if not member and not (session and op=="logout"):
                    raise Problem("未找到该账号",404)
                target = member["username"] if member else session["guest_name"]
                with self.store.transaction():
                    if op=="disable":
                        self.db.execute("INSERT OR IGNORE INTO disabled VALUES(?)",(uid,))
                        self.db.execute("DELETE FROM invites WHERE uid=?",(uid,))
                    if op=="enable":
                        self.db.execute("DELETE FROM disabled WHERE uid=?",(uid,))
                    elif session:
                        self.store._remove(session["token"],"logout")
                await self.hub.invalidate()
            else:
                raise Problem("操作不存在",404)
            self.db.execute("INSERT INTO audit VALUES(?,?,?,?,?)",(now(),user["uid"],op,target,reason))
        return {"ok":True}


def encode_limits(limits):
    label = f'{limits["rooms"]} 间房 · {limits["humans"]} 人 · {limits["bots"]} 个电脑席位'
    return label + (" · 暂停开房" if limits["maintenance"] else "") + (" · 暂停计算" if limits["pause_solves"] else "")
