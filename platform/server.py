"""Same-site sign-in, invitation handling and authenticated forwarding to the games."""
import argparse
import asyncio
from collections import defaultdict, deque
from contextlib import suppress
import json
import logging
from pathlib import Path
import re
import secrets
import time
from urllib.parse import quote

from aiohttp import web, ClientSession, ClientTimeout, ClientError, DummyCookieJar, WSMsgType

from auth_store import Store, Problem, now, digest, text, nickname, user_info, TICKET
from catalog import Catalog, DEFAULT
from operations import Operations

WEB = Path(__file__).resolve().parent / "web"
SESSION = "__Secure-games"
DEVICE = "__Secure-guest"
CSP = ("default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; "
       "frame-ancestors 'none'; base-uri 'none'; object-src 'none'; form-action 'self'")
ROOM = re.compile("[A-Z0-9]{6}")


def error(message, status, code="invalid"):
    return web.json_response({"error": message, "code": code}, status=status)


def require(when, message="当前账户没有此权限", status=403):
    if not when:
        raise Problem(message, status)


def device_user(request):
    device = request.cookies.get(DEVICE, "")
    if not TICKET.fullmatch(device):
        device = secrets.token_urlsafe(32)
    return device, "g" + digest(device)[:20]


def auth_cookie(response, domain, key, value, age):
    response.set_cookie(key, value, domain=domain.split(":")[0], path="/", secure=True,
                        httponly=True, samesite="Lax", max_age=age)


class Hub:
    def __init__(self, store, secret, domain, gd=None, poker=None, catalog=DEFAULT):
        if not re.fullmatch(r"[a-z0-9.-]+(?::[0-9]{1,5})?",domain):
            raise ValueError("Invalid hub domain")
        self.store = store
        self.secret = secret
        self.domain = domain
        self.catalog = Catalog(domain, {"gd":gd,"poker":poker}, catalog)
        self.games, self.hosts = self.catalog.backends, self.catalog.hosts
        self.ops = Operations(self)
        self.routes = {domain:"", **{h:g for g,h in self.hosts.items()}}
        self.assets = {f.name:f.read_bytes() for f in WEB.iterdir()
                       if f.suffix in {".css",".js"} or f.name=="index.html"}
        self.attempts = defaultdict(deque)
        self.sockets = defaultdict(set)
        self.client = None

    def rate(self, key, burst, window=60):
        moment = time.monotonic()
        q = self.attempts[key]
        while q and q[0] <= moment-window:
            q.popleft()
        if len(q) >= burst:
            raise Problem("请求过于频繁，请稍后再试", 429, "rate_limit")
        q.append(moment)

    @staticmethod
    def address(request):
        return request.headers.get("CF-Connecting-IP") or request.remote or "unknown"

    def headers(self, game, uid, name="", room=""):
        h = {"Host": self.hosts[game], "Origin": "https://"+self.hosts[game],
             "X-Platform-User":uid, "X-Platform-Key":self.secret,
             "X-Platform-Role":"member" if uid=="owner" else "player",
             "X-Platform-Name":quote(name, safe=""), "Accept-Encoding":"identity"}
        if room:
            h["X-Platform-Room"] = room
        return h

    def still_active(self, row):
        return bool(row and row["expires"] > now() and
                    self.store.one("SELECT 1 FROM sessions WHERE token=?", row["token"]))

    async def invalidate(self):
        for token in list(self.sockets):
            if self.store.one("SELECT 1 FROM sessions WHERE token=? AND expires>?", token, now()):
                continue
            sockets = self.sockets.pop(token, set())
            for ws in sockets:
                asyncio.create_task(ws.close(code=4001, message=b"Signed out"))

    async def maintain(self):
        while True:
            await asyncio.sleep(5)
            await self.invalidate()
            self.store.cleanup()
            for key, series in list(self.attempts.items()):
                if not series or series[-1] < time.monotonic()-3600:
                    self.attempts.pop(key, None)

    async def running(self, app):
        self.client = ClientSession(cookie_jar=DummyCookieJar(), trust_env=False,
                                    timeout=ClientTimeout(total=180, connect=5))
        task = asyncio.create_task(self.maintain())
        collector = asyncio.create_task(self.ops.maintain())
        try:
            yield
        finally:
            task.cancel()
            collector.cancel()
            await asyncio.gather(collector,return_exceptions=True)
            with suppress(asyncio.CancelledError):
                await task
            await self.client.close()
            self.store.db.close()

    async def stop(self, app):
        await asyncio.gather(*(ws.close(code=1001) for pool in self.sockets.values() for ws in pool),
                             return_exceptions=True)

    async def resume(self, game, uid):
        async with self.client.get(self.games[game]+"/api/platform/resume",
                                   headers=self.headers(game,uid), allow_redirects=False) as response:
            if response.status != 200:
                raise Problem("暂时无法连接牌桌，请稍后重试", 503)
            return await response.json()

    @staticmethod
    def check_room(state, room):
        if not (state.get("active") and state.get("code",state.get("room")) == room
                and not state.get("solo") and state.get("can_join")):
            raise Problem("房间已满、已开局或已关闭，请向好友确认", 410, "room_unavailable")

    def auth_reply(self, token):
        row = self.store.session(token)
        response = web.json_response({"user": user_info(row), "revision":row["token"][:16]})
        auth_cookie(response, self.domain, SESSION, token, row["expires"]-now())
        return response

    async def api(self, request, game, session, cookie, route):
        db = self.store.db
        ip = self.address(request)
        if request.method == "GET" and route == "me":
            return web.json_response(dict(user=user_info(session) if session else None, game=game,
                         home=self.catalog.home,games=self.catalog.public,
                         revision=session["token"][:16] if session else "",
                         reason="" if session else self.store.reason(cookie)))
        if route in {"lobby","admin","history","find"} or route.startswith("replay/"):
            require(session,"请重新登录",401)
            if route == "admin":
                require(session["uid"]=="owner")
            if request.method=="GET" and route!="find":
                if route=="admin":
                    result = await self.ops.admin()
                elif route=="lobby":
                    result = await self.ops.lobby(session)
                elif route=="history":
                    self.rate(("history",session["uid"]),45)
                    await self.ops.sync()
                    result = self.ops.history.personal(session,request.query)
                else:
                    self.rate(("review",session["uid"]),60)
                    result = self.ops.history.replay(session,game,route[7:])
                require(self.still_active(session),"请重新登录",401)
                return web.json_response(result)
        if route in {"codes","revoke"}:
            require(session and session["uid"] == "owner")
            if request.method == "GET" and route == "codes":
                return web.json_response({"codes":[dict(r) for r in db.execute(
                    "SELECT * FROM codes WHERE expires>? ORDER BY rowid DESC", (now(),))]})
        require(request.method == "POST", "请求方式错误", 405)
        require(request.content_type == "application/json", "需要 JSON 数据", 415)
        require(request.content_length is None or request.content_length <= 8192, "请求过大", 413)
        self.rate(("form",ip), 150)
        try:
            await request.content.readexactly(8193)
            raise Problem("请求过大", 413)
        except asyncio.IncompleteReadError as ex:
            raw = ex.partial
        try:
            body = json.loads(raw)
        except (ValueError, UnicodeError, RecursionError):
            raise Problem("输入格式错误")
        require(isinstance(body, dict), "输入格式错误", 400)
        if session and not self.still_active(session):
            raise Problem("请重新登录", 401, "expired")
        if route == "login":
            self.rate(("login",ip), 24)
            self.rate(("login-name",ip,text(body,"username").casefold()), 10)
            token = await self.store.login(body, cookie)
            await self.invalidate()
            return self.auth_reply(token)
        if route == "register":
            self.rate(("register",ip), 16)
            token = await self.store.register(body, cookie)
            await self.invalidate()
            return self.auth_reply(token)
        if route == "logout":
            if session:
                self.store._remove(session["token"], "logout")
                await self.invalidate()
            response = web.json_response({})
            auth_cookie(response, self.domain, SESSION, "", 0)
            return response
        if route in {"inspect","guest"}:
            require(game, "请打开对应游戏的邀请链接", 400)
            self.rate(("invite-read",ip), 45)
            ticket = text(body,"ticket")
            invitation = self.store.lookup(ticket, game)
            room = invitation["room"]
            device, uid = device_user(request)
            same = session and session["game"] == game and session["room"] == room
            if session and not session["game"] and route == "inspect":
                seat = await self.resume(game, session["uid"])
                same = seat.get("active") and seat.get("code",seat.get("room")) == room
            if not same:
                status = await self.resume(game, invitation["uid"])
                self.check_room(status,room)
                self.store.lookup(ticket,game)
            if route == "inspect":
                label = self.store.names(game, room, uid)[1]
                return web.json_response(dict(game=game, room=room, buyin=invitation["buyin"],
                                             name=label, expires=invitation["expires"]))
            require(not session or same, "请先退出当前账号")
            self.rate(("guest",ip), 16)
            token = self.store.guest(ticket, game, body, uid, cookie)
            response = self.auth_reply(token)
            auth_cookie(response,self.domain,DEVICE,device,30*86400)
            await self.invalidate()
            return response
        if not session:
            raise Problem("请重新登录",401,self.store.reason(cookie))
        require(not session["game"], "请使用正式账号")
        uid = session["uid"]
        if route == "admin":
            return web.json_response(await self.ops.update(session,body))
        if route == "find":
            self.rate(("find",uid),15)
            return web.json_response(await self.ops.find(body))
        if route == "password":
            self.rate(("password",uid), 6)
            token = await self.store.change_password(session,body)
            await self.invalidate()
            return self.auth_reply(token)
        if route == "profile":
            name = nickname(body)
            db.execute("UPDATE accounts SET name=? WHERE uid=?", (name,uid))
            return web.json_response(dict(user=user_info(self.store.session(cookie))))
        if route == "codes":
            self.rate(("codes",uid), 30)
            return web.json_response(self.store.issue_code())
        if route == "revoke":
            db.execute("DELETE FROM codes WHERE id=?", (text(body,"id"),))
            return web.json_response({})
        if route == "invite":
            require(game, "请在牌桌中邀请好友", 400)
            self.rate(("issue",uid), 30)
            room = text(body,"room")
            require(ROOM.fullmatch(room), "请确认房间号", 400)
            state = await self.resume(game,uid)
            require(self.still_active(session), "请重新登录",401)
            self.check_room(state,room)
            buyin = state.get("buy_in")
            ticket,expires = self.store.invite(uid,game,room,buyin)
            return web.json_response(dict(url="https://"+self.hosts[game]+"/invite#invite="+ticket,
                                          expires=expires))
        raise Problem("页面不存在", 404)

    async def websocket(self, request, game, row, headers):
        # Ping/pong must cross the proxy. A live upstream alone cannot prove the
        # browser is still connected. Closing either side releases both sockets.
        self.rate(("websocket",row["uid"]), 60)
        require(len(self.sockets[row["token"]]) < 12, "打开的牌桌过多",429)
        endpoint = self.games[game]+request.path
        try:
            backend = await self.client.ws_connect(endpoint,headers=headers,autoping=False,
                                                   max_msg_size=16*1024*1024)
        except ClientError:
            return error("连接已断开",503)
        async with backend:
            if not self.still_active(row):
                return error("请重新登录",401)
            ws=web.WebSocketResponse(autoping=False, max_msg_size=4096, timeout=2)
            await ws.prepare(request)
            self.sockets[row["token"]].add(ws)
            async def relay(src, dest):
                async for msg in src:
                    if not self.still_active(row):
                        break
                    if msg.type == WSMsgType.TEXT:
                        await dest.send_str(msg.data)
                    elif msg.type == WSMsgType.PING:
                        await dest.ping(msg.data)
                    elif msg.type == WSMsgType.PONG:
                        await dest.pong(msg.data)
                    elif msg.type == WSMsgType.BINARY:
                        await dest.send_bytes(msg.data)
                    else:
                        break
            tasks=[asyncio.create_task(relay(ws,backend)),asyncio.create_task(relay(backend,ws))]
            try:
                await asyncio.wait(tasks,return_when=asyncio.FIRST_COMPLETED)
            finally:
                for task in tasks:
                    task.cancel()
                await asyncio.gather(*tasks,return_exceptions=True)
                pool=self.sockets.get(row["token"])
                if pool:
                    pool.discard(ws)
                    if not pool:
                        self.sockets.pop(row["token"],None)
                # Preserve application close codes (e.g. an idle lobby). A
                # browser must not keep retrying a room that has been closed.
                code = backend.close_code or 1000
                await ws.close(code=code if 3000 <= code < 5000 else 1000)
            return ws

    async def forward(self, request, game, row):
        method, path = request.method, request.path
        require(method in {"GET","POST","DELETE","HEAD"}, "不支持此操作", 405)
        require(not row["game"] or row["game"]==game)
        if path.startswith("/api/platform/") and path!="/api/platform/resume":
            return error("此接口仅供服务内部使用",403)
        if path == "/api/auth/session" and method not in {"GET","HEAD"}:
            return error("请通过统一账号入口操作", 403)
        headers = self.headers(game,row["uid"],row["name"],row["room"])
        for name in ("X-Token","X-Room","Content-Type","Accept"):
            if name in request.headers:
                headers[name]=request.headers[name]
        if path == self.catalog.specs[game]["socket"]:
            return await self.websocket(request,game,row,headers)
        target=self.games[game]+request.raw_path
        raw=await request.read() if request.can_read_body else None
        if not self.still_active(row):
            return error("请重新登录",401,"expired")
        if row["game"] and path in {"/api/create","/api/jobs","/api/solve"}:
            return error("访客仅能加入受邀房间",403)
        if path in {"/api/create","/api/join"} and method=="POST":
            self.rate(("seat",row["uid"]),30)
        async with self.ops.admission(row,game,method,path,headers,raw), self.client.request(method,target,headers=headers,data=raw,
                                       allow_redirects=False) as upstream:
            out={k:v for k,v in upstream.headers.items() if k.lower() in {
                "content-type","content-security-policy","content-disposition","retry-after",
                "content-language","vary","allow","cross-origin-resource-policy"}}
            body=await upstream.read()
            if not self.still_active(row):
                return error("请重新登录",401,"expired")
            if upstream.status==200 and upstream.content_type=="text/html" and b'<head>' in body:
                body=body.replace(b'<head>',b'<head><script src="/_hub/client.js"></script>',1)
            if upstream.status==200 and path in {"/api/command","/api/kick"} and raw:
                data=json.loads(body)
                if isinstance(data,dict) and "removed_user" in data:
                    target_user=data.pop("removed_user")
                    room=headers.get("X-Room") or data.get("code","")
                    require(ROOM.fullmatch(room.upper()), "房间号错误",400)
                    self.store.kick(game, room.upper(),target_user)
                    await self.invalidate()
                    body=json.dumps(data,ensure_ascii=False).encode()
            return web.Response(body=body, status=upstream.status, headers=out)

    async def dispatch(self, request):
        host=request.headers.get("Host","").lower()
        require(host in self.routes, "页面不存在",404)
        raw_path=request.raw_path.partition("?")[0]
        require(raw_path.startswith("/") and "//" not in raw_path and "%" not in raw_path
                and "\\" not in raw_path and not {".",".."}.intersection(raw_path.split("/")),
                "地址错误",400)
        origin="https://"+host
        if (request.method not in {"GET","HEAD"} or request.headers.get("Upgrade")
                or request.path in {"/ws","/api/ws"} or "Origin" in request.headers):
            require(request.headers.getall("Origin",[])==[origin], "请从游戏页面发起此操作")
        cookie=request.cookies.get(SESSION,"")
        row=self.store.session(cookie)
        if row:
            self.ops.seen(row)
        revision=request.headers.get("X-Page-Session")
        if revision and revision != (row["token"][:16] if row else "anonymous"):
            return error("账号已切换，请重新登录",401,"replaced")
        game=self.routes[host]
        path=request.path
        if path.startswith("/_hub/") and path[6:] in self.assets and path!="/_hub/client.js" and path.endswith((".js",".css")):
            asset=path[6:]
            return web.Response(body=self.assets[asset],
                                content_type="text/css" if asset.endswith(".css") else "text/javascript",
                                charset="utf-8")
        if path=="/_hub/client.js":
            profile=user_info(row) if row else None
            if profile:
                profile.update(game=game, revision=row["token"][:16], homeUrl=self.catalog.home,
                               storagePrefixes=self.catalog.specs.get(game,{}).get("storagePrefixes",[]))
            source=self.assets["client.js"].decode("utf-8")
            return web.Response(text=source.replace("/*SESSION*/null",json.dumps(profile),1),
                                content_type="text/javascript")
        if path.startswith("/_hub/"):
            return await self.api(request, game, row,cookie,path[6:])
        api=path.startswith("/api/") or (game and path==self.catalog.specs[game]["socket"])
        if api and not row:
            return error("请重新登录",401,self.store.reason(cookie))
        if api and game:
            return await self.forward(request,game,row)
        require(request.method in {"GET","HEAD"}, "页面不存在",404)
        if (not game or not row or path in ("/account","/invite","/history","/admin")
                or row["game"] and row["game"]!=game):
            require(path in {"/","/invite","/account","/admin","/history"} or game and "." not in path, "页面不存在",404)
            return web.Response(body=self.assets["index.html"],content_type="text/html",
                                charset="utf-8", headers={"Content-Security-Policy":CSP})
        return await self.forward(request,game,row)

    async def handle(self, request):
        try:
            response=await self.dispatch(request)
        except Problem as ex:
            response=web.json_response(ex.data,status=ex.status)
        except web.HTTPException as ex:
            response=error("请求无法处理", ex.status)
        except (ClientError, asyncio.TimeoutError, OSError):
            response=error("游戏连接中断，请稍后重试",503)
        except Exception as ex:
            logging.error("Hub error %s",type(ex).__name__)
            response=error("服务暂时不可用",500)
        if not response.prepared:
            response.headers.update({"Cache-Control":"private, no-store",
                "Referrer-Policy":"same-origin","X-Content-Type-Options":"nosniff","X-Frame-Options":"DENY",
                "Cross-Origin-Resource-Policy":"same-origin"})
        return response

    def app(self):
        app=web.Application(client_max_size=64*1024*1024)
        app.cleanup_ctx.append(self.running)
        app.on_shutdown.append(self.stop)
        app.router.add_route("*","/{path:.*}",self.handle)
        return app


def main():
    p=argparse.ArgumentParser()
    p.add_argument("--private",type=Path,required=True)
    p.add_argument("--domain",required=True)
    p.add_argument("--port",type=int,default=8894)
    p.add_argument("--poker",type=int)
    p.add_argument("--gd",type=int)
    p.add_argument("--catalog",type=Path,default=DEFAULT)
    p.add_argument("--import-players",type=Path)
    args=p.parse_args()
    secret=(args.private/"gateway.key").read_text().strip()
    if not re.fullmatch("[a-f0-9]{64}",secret):
        raise SystemExit("Invalid internal key")
    store=Store(args.private/"accounts.db")
    if args.import_players:
        store.bootstrap(args.import_players)
    if not store.one("SELECT 1 FROM accounts WHERE uid='owner'"):
        raise SystemExit("Owner must be initialized before opening the gateway.")
    hub=Hub(store,secret,args.domain,args.gd,args.poker,args.catalog)
    web.run_app(hub.app(),host="127.0.0.1",port=args.port,access_log=None,print=None)


if __name__=="__main__":
    main()
