"""Local hub integration tests with real Argon2, temporary SQLite and a loopback game."""
import asyncio
from pathlib import Path
import tempfile
import unittest
from urllib.parse import urlsplit

from aiohttp import DummyCookieJar, WSMsgType, web
from aiohttp.test_utils import TestClient, TestServer

from auth_store import Store, now
from server import DEVICE, SESSION, Hub


DOMAIN = "games.test"
ROOM = "TEST42"
OLD_KEY = "fake-poker-key-only"
OLD_PASSWORD = "fake-guandan-password"
NEW_PASSWORD = "test-new-password"
GATEWAY_KEY = "test-only-internal-key"


def host(game):
    return f"{game}.{DOMAIN}" if game else DOMAIN


def account(code, username):
    return {"code": code, "username": username, "password": NEW_PASSWORD, "name": "青禾"}


class HubTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        # Account bootstrapping deliberately runs the production password hasher.
        asyncio.get_running_loop().slow_callback_duration = 2
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        (self.root / "owner.txt").write_text(
            f"Username: owner\nKey: {OLD_KEY}\nPassword: {OLD_PASSWORD}\n", encoding="utf-8"
        )
        self.store = Store(self.root / "accounts.db")
        self.addCleanup(self.store.db.close)
        self.store.bootstrap(self.root)
        self.rooms = {
            "gd": dict(active=True, code=ROOM, can_join=True),
            "poker": dict(active=True, room=ROOM, can_join=True, buy_in=2400),
        }
        self.removed = None
        self.tables = {"gd":[], "poker":[]}
        self.forwarded = []
        game = web.Application()
        game.router.add_route("*", "/{path:.*}", self.game_handler)
        backend = TestServer(game, host="127.0.0.1")
        self.addAsyncCleanup(backend.close)
        await backend.start_server()
        self.hub = Hub(self.store, GATEWAY_KEY, DOMAIN, backend.port, backend.port)
        self.client = TestClient(TestServer(self.hub.app(), host="127.0.0.1"),
                                 cookie_jar=DummyCookieJar(), trust_env=False)
        self.addAsyncCleanup(self.client.close)
        await self.client.start_server()
        self.owner = {}

    async def game_handler(self, request):
        if request.headers.get("X-Platform-Key") != GATEWAY_KEY:
            raise web.HTTPForbidden()
        game = request.host.split(".")[0]
        self.forwarded.append((game, request.path, request.headers))
        if request.path == "/api/platform/rooms":
            return web.json_response({"rooms":self.tables[game]})
        if request.path == "/api/platform/results":
            return web.json_response({"results":[]})
        if request.path == "/api/create":
            await asyncio.sleep(.05)
            self.tables[game].append(dict(id="room-"+game,code=ROOM,phase="waiting",
                capacity=4,can_join=True,solo=False,players=[dict(uid=request.headers["X-Platform-User"],
                bot=False,host=True,seat=0,online=True,name="Test")]))
            return web.json_response({"code":ROOM})
        if request.path == "/api/platform/close":
            self.tables[game].clear()
            return web.json_response({"closed":True})
        if request.path == "/api/platform/resume":
            return web.json_response(self.rooms[game])
        if request.path in ("/api/kick", "/api/command"):
            return web.json_response({"code": ROOM, "removed_user": self.removed})
        if request.path == "/api/join":
            selected = (await request.json())["room"]
            scope = request.headers.get("X-Platform-Room")
            if scope and scope != selected:
                return web.json_response({"error": "wrong room"}, status=403)
            return web.json_response({"ok": True})
        if request.path in ("/ws", "/api/ws"):
            ws = web.WebSocketResponse()
            await ws.prepare(request)
            async for msg in ws:
                if msg.data == "expire-lobby":
                    await ws.close(code=4410)
                    break
                if msg.type == WSMsgType.TEXT:
                    await ws.send_str(msg.data)
            return ws
        raise web.HTTPNotFound()

    async def call(self, route, data=None, *, jar=None, game="", status=200, code=None, headers=None):
        """Carry browser cookies explicitly because local HTTP must not send Secure cookies."""
        path = route if route.startswith("/") else "/_hub/" + route
        request_headers = {"Host": host(game)}
        if data is not None:
            request_headers["Origin"] = "https://" + host(game)
        if headers:
            request_headers.update(headers)
        async with self.client.request(
            "GET" if data is None else "POST", path, headers=request_headers,
            cookies=jar, json=data, allow_redirects=False
        ) as response:
            result = await response.json()
            if status is not None:
                self.assertEqual(response.status, status, (route, result))
            if code is not None:
                self.assertEqual(result.get("code"), code)
            self.assertIn("no-store", response.headers["Cache-Control"])
            for key, cookie in response.cookies.items():
                self.assertIn(key, (SESSION, DEVICE))
                self.assertTrue(cookie["secure"] and cookie["httponly"])
                self.assertEqual(cookie["domain"], DOMAIN)
                self.assertEqual(cookie["samesite"], "Lax")
                self.assertEqual(cookie["path"], "/")
                if jar is not None:
                    if cookie.value:
                        jar[key] = cookie.value
                    else:
                        jar.pop(key, None)
            if status is None:
                return response.status, result
            return result

    async def login(self, jar, password=OLD_PASSWORD, **options):
        return await self.call("login", {"username": "owner", "password": password},
                               jar=jar, **options)

    async def code(self):
        return (await self.call("codes", {}, jar=self.owner))["code"]

    async def invite(self, game="gd", room=ROOM):
        result = await self.call("invite", {"room": room}, game=game, jar=self.owner)
        url = urlsplit(result["url"])
        self.assertEqual(url.geturl().split("#")[0], "https://" + host(game) + "/invite")
        self.assertGreater(result["expires"], now())
        self.assertTrue(url.fragment.startswith("invite="))
        return url.fragment.removeprefix("invite=")

    async def test_one_code_has_one_winner_and_conflicts_rollback(self):
        await self.login(self.owner)
        code = await self.code()
        results = await asyncio.gather(*(
            self.call("register", account(code, name), status=None)
            for name in ("Moon", "River")
        ))
        self.assertCountEqual([status for status, _ in results], [200, 400])
        by_status = dict(results)
        self.assertEqual(by_status[400]["code"], "invalid_code")
        winner = by_status[200]["user"]
        self.assertFalse(winner["owner"] or winner["guest"] or winner["legacy"])
        self.assertEqual(self.store.one("SELECT COUNT(*) AS n FROM accounts")["n"], 2)
        self.assertEqual((await self.call("codes", jar=self.owner))["codes"], [])

        next_code = await self.code()
        await self.call("register", account(next_code, winner["username"].upper()),
                        status=409, code="username_taken")
        self.assertEqual((await self.call("codes", jar=self.owner))["codes"][0]["code"], next_code)
        member = {}
        await self.call("register", account(next_code.lower(), "Other"), jar=member)
        await self.call("register", account(next_code, "Another"), status=400, code="invalid_code")
        self.assertEqual((await self.call("me", jar=member))["user"]["username"], "other")
        for operation, payload in (("codes", None), ("codes", {}), ("revoke", {"id": "any"})):
            await self.call(operation, payload, jar=member, status=403)

    async def test_expiry_revocation_and_durable_account(self):
        await self.login(self.owner)
        expired = await self.code()
        self.store.db.execute("UPDATE codes SET expires=? WHERE code=?", (now(), expired))
        await self.call("register", account(expired, "Expired"), status=400, code="invalid_code")
        revoked = await self.call("codes", {}, jar=self.owner)
        self.assertEqual((await self.call("codes", jar=self.owner))["codes"], [revoked])
        await self.call("revoke", {"id": revoked["id"]}, jar=self.owner)
        await self.call("register", account(revoked["code"], "Revoked"), status=400, code="invalid_code")
        self.store.cleanup()
        self.assertIsNone(self.store.one("SELECT * FROM codes"))

        code = await self.code()
        for invalid in ({"username": "1bad"}, {"password": "tiny"}, {"name": "AI 1"},
                        {"name": "a" * 11}, {"name": "  "}):
            await self.call("register", {**account(code, "User_1"), **invalid}, status=400)
        member = {}
        await self.call("register", account(code, "User_1"), jar=member)
        profile = await self.call("profile", {"name": "  秋水  "}, jar=member)
        self.assertEqual(profile["user"]["name"], "秋水")
        reopened = Store(self.root / "accounts.db")
        try:
            self.assertEqual(reopened.session(member[SESSION])["name"], "秋水")
            self.assertIsNone(reopened.one("SELECT * FROM codes"))
        finally:
            reopened.db.close()

    async def test_legacy_password_rotation_retires_both_old_credentials(self):
        signed = await self.login(self.owner, OLD_KEY)
        self.assertTrue(signed["user"]["legacy"])
        previous = self.owner.copy()
        await self.call("password", {"current": "wrong", "password": NEW_PASSWORD},
                        jar=self.owner, status=403)
        self.assertEqual(previous, self.owner)
        changed = await self.call("password", {"current": OLD_PASSWORD, "password": NEW_PASSWORD},
                                  jar=self.owner)
        self.assertFalse(changed["user"]["legacy"])
        self.assertNotEqual(self.owner[SESSION], previous[SESSION])
        self.assertIsNone((await self.call("me", jar=previous))["user"])
        await self.call("profile", {"name": "不应保存"}, jar=previous, status=401)
        retired = self.owner.copy()
        await self.call("logout", {}, jar=self.owner)
        self.assertNotIn(SESSION, self.owner)
        self.assertEqual((await self.call("me", jar=retired))["reason"], "logout")
        self.store.bootstrap(self.root)
        for old in (OLD_KEY, OLD_PASSWORD):
            await self.login({}, old, status=401)
        self.assertFalse((await self.login(self.owner, NEW_PASSWORD))["user"]["legacy"])

    async def test_lobby_timeout_reaches_browser(self):
        await self.login(self.owner)
        async with self.client.ws_connect("/ws", headers={
            "Host": host("gd"), "Origin": "https://" + host("gd"),
            "Cookie": f"{SESSION}={self.owner[SESSION]}",
        }) as ws:
            await ws.send_str("expire-lobby")
            message = await ws.receive(timeout=3)
            self.assertEqual(message.type, WSMsgType.CLOSE)
            self.assertEqual(message.data, 4410)

    async def test_older_tabs_cannot_mutate_the_replacement_account(self):
        state = await self.login(self.owner)
        for jar, revision in [({},state["revision"]), (self.owner, "anonymous")]:
            await self.call("logout", {}, jar=jar, status=401,
                            headers={"X-Page-Session":revision})
        self.assertTrue((await self.call("me", jar=self.owner))["user"]["owner"])

    async def test_replacement_closes_live_socket_and_stale_page(self):
        await self.login(self.owner)
        state = await self.call("me", jar=self.owner, game="gd")
        self.assertTrue(state["user"]["owner"])
        other = {}
        await self.login(other, status=409, code="session_active")
        self.assertEqual(other, {})
        self.assertEqual(await self.call("me", jar=self.owner, game="gd"), state)
        async with self.client.ws_connect("/ws", headers={
            "Host": host("gd"), "Origin": "https://" + host("gd"),
            "Cookie": f"{SESSION}={self.owner[SESSION]}",
        }) as ws:
            await ws.send_str("alive")
            self.assertEqual(await ws.receive_str(timeout=3), "alive")
            await self.call("login", {"username": "owner", "password": OLD_PASSWORD, "replace": True},
                            jar=other)
            end = await ws.receive(timeout=3)
            self.assertEqual(end.type, WSMsgType.CLOSE)
            self.assertEqual(end.data, 4001)
        self.assertEqual((await self.call("me", jar=self.owner))["reason"], "replaced")
        await self.call("/api/join", {"room": ROOM}, game="gd", jar=self.owner,
                        status=401, code="replaced")
        await self.call("profile", {"name": "stale"}, jar=other, status=401, code="replaced",
                        headers={"X-Page-Session": state["revision"]})
        self.assertTrue((await self.call("me", jar=other))["user"]["owner"])
        self.store.db.execute("UPDATE sessions SET expires=?", (now(),))
        self.assertEqual((await self.call("me", jar=other))["reason"], "expired")
        await self.call("profile", {"name": "stale"}, jar=other, status=401, code="expired")

    async def test_guest_names_permissions_and_room_binding(self):
        await self.login(self.owner)
        ticket = await self.invite()
        guests = [{} for _ in range(4)]
        for number, jar in enumerate(guests, 1):
            info = await self.call("inspect", {"ticket": ticket}, game="gd", jar=jar)
            self.assertEqual(info["name"], f"Guest {number}")
            self.assertIsNone(info["buyin"])
            result = await self.call("guest", {"ticket": ticket}, game="gd", jar=jar)
            self.assertEqual(result["user"]["name"], info["name"])
            self.assertTrue(result["user"]["guest"])
            self.assertEqual(result["user"]["room"], ROOM)
            self.assertIn(DEVICE, jar)
        self.assertEqual(len({jar[DEVICE] for jar in guests}), 4)
        duplicate = await self.call("guest", {"ticket": ticket, "name": "ｇＵＥＳＴ ２"}, game="gd",
                                    status=409, code="name_taken")
        self.assertEqual(duplicate["name"], "Guest 5")
        guest = guests[0]
        before = guest.copy()
        changed = await self.call("guest", {"ticket": ticket, "name": "微风"}, game="gd", jar=guest)
        self.assertEqual(changed["user"]["name"], "微风")
        self.assertEqual(guest[DEVICE], before[DEVICE])
        self.assertIsNone((await self.call("me", jar=before))["user"])
        self.assertEqual((await self.call("inspect", {"ticket": ticket}, game="gd"))["name"], "Guest 1")
        for api, payload in (("codes", None), ("codes", {}), ("profile", {"name": "test"}),
                             ("password", {}), ("invite", {"room": ROOM}),
                             ("/api/create", {}), ("/api/jobs", {}), ("/api/solve", {})):
            await self.call(api, payload, jar=guest, game="gd", status=403)
        await self.call("guest", {"ticket": ticket}, jar=self.owner, game="gd", status=403)
        await self.call("inspect", {"ticket": ticket}, game="poker", status=410, code="invite_expired")
        await self.call("/api/join", {"room": ROOM}, jar=guest, game="poker", status=403)
        await self.call("/api/join", {"room": ROOM}, jar=guest, game="gd")
        forwarded = self.forwarded[-1][2]
        self.assertEqual(forwarded["X-Platform-User"], changed["user"]["id"])
        self.assertEqual(forwarded["X-Platform-Room"], ROOM)
        self.assertNotIn("Cookie", forwarded)
        await self.call("/api/join", {"room": "NEXT42"}, jar=guest, game="gd", status=403)

    async def test_kick_invalidates_room_links_and_keeps_other_games_separate(self):
        await self.login(self.owner)
        gd = await self.invite()
        poker = await self.invite("poker")
        info = await self.call("inspect", {"ticket": poker}, game="poker")
        self.assertEqual(info["buyin"], 2400)
        guest, other = {}, {}
        joined = await self.call("guest", {"ticket": gd}, game="gd", jar=guest)
        await self.call("guest", {"ticket": poker}, game="poker", jar=other)
        self.removed = joined["user"]["id"]
        result = await self.call("/api/kick", {"seat": 1}, game="gd", jar=self.owner)
        self.assertNotIn("removed_user", result)
        self.assertEqual((await self.call("me", jar=guest))["reason"], "removed")
        await self.call("guest", {"ticket": gd}, game="gd", status=410, code="invite_expired")
        fresh = await self.invite()
        await self.call("guest", {"ticket": fresh}, game="gd", jar=guest, status=403, code="removed")
        self.assertEqual((await self.call("me", jar=other))["user"]["room"], ROOM)
        await self.call("inspect", {"ticket": poker}, game="poker")
        self.rooms["gd"]["code"] = "NEXT42"
        separate = await self.invite("gd", "NEXT42")
        allowed = await self.call("guest", {"ticket": separate}, game="gd", jar=guest)
        self.assertEqual(allowed["user"]["room"], "NEXT42")
        self.removed = (await self.call("me", jar=other))["user"]["id"]
        result = await self.call("/api/command", {"action": "kick"}, game="poker",
                                 jar=self.owner, headers={"X-Room": ROOM})
        self.assertNotIn("removed_user", result)
        self.assertEqual((await self.call("me", jar=other))["reason"], "removed")
        await self.call("inspect", {"ticket": poker}, game="poker", status=410, code="invite_expired")

    async def test_invite_requires_open_room_and_validates_again_at_join(self):
        await self.login(self.owner)
        await self.call("invite", {"room": ROOM}, jar=self.owner, status=400)
        await self.call("invite", {"room": "NEXT42"}, game="gd", jar=self.owner,
                        status=410, code="room_unavailable")
        ticket = await self.invite()
        for field, value in (("solo", True), ("active", False), ("can_join", False)):
            self.rooms["gd"][field] = value
            for route in ("inspect", "guest"):
                await self.call(route, {"ticket": ticket}, game="gd", status=410, code="room_unavailable")
            self.rooms["gd"][field] = not value
        self.store.db.execute("UPDATE invites SET expires=?", (now(),))
        await self.call("inspect", {"ticket": ticket}, game="gd", status=410, code="invite_expired")

    async def test_origin_host_and_content_requirements(self):
        for route, data, status in (("codes", None, 403), ("codes", {}, 403),
                                    ("profile", {"name": "匿名"}, 401)):
            await self.call(route, data, status=status)
        await self.login(self.owner)
        await self.call("me", headers={"Host": "unknown.test"}, status=404)
        await self.call("me", headers={"Origin": "https://unrelated.test"}, status=403)
        for origin in (None, "null", "http://" + DOMAIN, "https://" + host("gd")):
            headers = {"Host": DOMAIN}
            if origin:
                headers["Origin"] = origin
            async with self.client.post("/_hub/logout", headers=headers, cookies=self.owner,
                                        json={}) as result:
                self.assertEqual(result.status, 403)
        self.assertTrue((await self.call("me", jar=self.owner))["user"]["owner"])
        await self.call("codes", {}, headers={"Content-Type": "text/plain"}, jar=self.owner, status=415)
        await self.call("codes", [], jar=self.owner, status=400)
        await self.call("codes", {"unused": "x" * 8192}, jar=self.owner, status=413)
        self.assertEqual((await self.call("codes", jar=self.owner))["codes"], [])


    async def test_admission_is_atomic_across_games_and_guards_recovery(self):
        await self.login(self.owner)
        member = {}
        await self.call("register",account(await self.code(),"second"),jar=member)
        await self.call("admin",dict(action="limits",rooms=1),jar=self.owner)
        statuses = await asyncio.gather(*[
            self.call("/api/create",{},game=g,jar=jar,status=None)
            for g,jar in [("gd",self.owner),("poker",member)]])
        self.assertCountEqual([s for s,_ in statuses],[200,429])
        game, winner, outsider = ("gd",self.owner,member) if statuses[0][0]==200 else ("poker",member,self.owner)
        mine = (await self.call("lobby",jar=winner))["rooms"]
        self.assertEqual(len(mine),1)
        self.assertNotIn("players",mine[0])
        self.assertEqual((await self.call("lobby",jar=outsider))["rooms"],[])
        await self.call("admin",dict(action="limits",maintenance=True,humans=1,bots=0,pause_solves=True),jar=self.owner)
        await self.call("/api/join",dict(room=ROOM),game=game,jar=winner)
        await self.call("/api/join",dict(room=ROOM),game=game,jar=outsider,status=429)
        await self.call("/api/create",{},game=game,jar=outsider,status=503)
        await self.call("/api/jobs",{},game="poker",jar=self.owner,status=503)
        await self.call("/api/start",dict(code=ROOM),game=game,jar=winner,status=429 if game=="gd" else 404)
        await self.call("/api/command",dict(action="add_bot"),game="poker",jar=winner,status=429)
        owner_view = await self.call("admin",jar=self.owner)
        self.assertEqual(owner_view["usage"]["rooms"],1)
        self.assertEqual(owner_view["usage"]["humans"],1)
        await self.call("admin",jar=member,status=403)
        await self.call("admin",dict(action="limits",rooms=7),jar=member,status=403)
        await self.call("admin",dict(action="limits",rooms=True),jar=self.owner,status=400)
        await self.call("admin",dict(action="limits",bots=-1),jar=self.owner,status=400)
        action=dict(action="close",code=ROOM,id="old",game=game,reason="test")
        await self.call("admin",action,jar=self.owner,status=409)
        action["id"] = mine[0]["id"]
        await self.call("admin",action,jar=self.owner)
        report = await self.call("admin",jar=self.owner)
        self.assertEqual(report["rooms"],[])
        self.assertEqual(report["audit"][0]["action"],"close")
        self.assertNotIn("token",str(report))

    async def test_disabled_account_and_private_endpoints(self):
        await self.login(self.owner)
        member = {}
        new = await self.call("register",account(await self.code(),"account2"),jar=member)
        for path in ("rooms","results","ack","close"):
            for jar in (member,self.owner):
                await self.call("/api/platform/"+path,jar=jar,game="poker",status=403,
                                headers={"X-Platform-User":"dock_service"})
        action=dict(action="disable",uid=new["user"]["id"],reason="test")
        await self.call("admin",dict(action,uid="owner"),jar=self.owner,status=403)
        await self.call("admin",action,jar=self.owner)
        self.assertIsNone((await self.call("me",jar=member))["user"])
        cred=dict(username="account2",password=NEW_PASSWORD)
        await self.call("login",cred,jar=member,status=403,code="disabled")
        await self.call("admin",dict(action,action="enable"),jar=self.owner)
        self.assertIsNotNone((await self.call("login",cred,jar=member))["user"])


if __name__ == "__main__":
    unittest.main()
