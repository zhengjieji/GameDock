"""Durable account, invitation and session state, owned by the single hub process."""
import asyncio
from contextlib import contextmanager
import hashlib
from pathlib import Path
import re
import secrets
import sqlite3
import time
import unicodedata

from argon2 import PasswordHasher
from argon2.exceptions import VerificationError

HOUR = 3600
DAY = 24 * HOUR
MEMBER_LIFE = DAY
GUEST_LIFE = 6 * HOUR
LINK_LIFE = 2 * HOUR
CODE_LIFE = DAY
ID = re.compile(r"[a-zA-Z][a-zA-Z0-9_]{2,23}")
TICKET = re.compile(r"[A-Za-z0-9_-]{43}")
CODE_CHARS = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"


def now():
    return int(time.time())


class Problem(Exception):
    def __init__(self, message, status=400, code="invalid", **extra):
        super().__init__(message)
        self.status = status
        self.data = {"error": message, "code": code, **extra}


def digest(s):
    return hashlib.sha256(s.encode("utf-8")).hexdigest()


def text(data, field):
    value = data.get(field, "")
    if not isinstance(value, str):
        raise Problem("请检查输入格式")
    return value


def nickname(data):
    name = unicodedata.normalize("NFKC", text(data, "name")).strip()
    if not 1 <= len(name) <= 10 or any(unicodedata.category(c)[0] == 'C' for c in name):
        raise Problem("昵称应为 1 至 10 个可见字符")
    if re.fullmatch(r"(?:bot|ai)\d*", "".join(name.split()), re.I):
        raise Problem("该昵称为电脑玩家保留")
    return name


def password(data, field="password"):
    value = text(data, field)
    if not 10 <= len(value) <= 128 or not value.strip():
        raise Problem("密码长度应为 10 至 128 个字符")
    return value


def user_info(row):
    return dict(id=row["uid"], username=row["username"] or "", name=row["name"],
                owner=row["uid"] == "owner", guest=bool(row["game"]),
                legacy=bool(row["legacy"]), game=row["game"], room=row["room"])


SCHEMA = """
PRAGMA journal_mode=WAL;
PRAGMA foreign_keys=ON;
PRAGMA busy_timeout=3000;
CREATE TABLE IF NOT EXISTS disabled(uid TEXT PRIMARY KEY);
CREATE TABLE IF NOT EXISTS accounts(
  uid TEXT PRIMARY KEY, username TEXT UNIQUE COLLATE NOCASE NOT NULL, name TEXT NOT NULL,
  hash TEXT NOT NULL, other TEXT, legacy INTEGER NOT NULL DEFAULT 0, created INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions(
  token TEXT PRIMARY KEY, uid TEXT UNIQUE NOT NULL, guest_name TEXT,
  game TEXT NOT NULL, room TEXT NOT NULL, expires INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS scope ON sessions(game,room);
CREATE TABLE IF NOT EXISTS ended(token TEXT PRIMARY KEY, reason TEXT NOT NULL, expires INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS codes(id TEXT PRIMARY KEY, code TEXT UNIQUE NOT NULL, expires INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS invites(
  token TEXT PRIMARY KEY, uid TEXT NOT NULL, game TEXT NOT NULL, room TEXT NOT NULL,
  buyin INTEGER, expires INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS banned(
  game TEXT NOT NULL, room TEXT NOT NULL, uid TEXT NOT NULL, expires INTEGER NOT NULL,
  PRIMARY KEY(game, room, uid)
);
"""


class Store:
    def __init__(self, file):
        self.db = sqlite3.connect(file, isolation_level=None)
        self.db.row_factory = sqlite3.Row
        self.db.executescript(SCHEMA)
        self.ph = PasswordHasher(time_cost=3, memory_cost=65536, parallelism=2)
        self.workers = asyncio.Semaphore(3)
        self.dummy = self.ph.hash(secrets.token_urlsafe(32))
        self.cleanup()

    @contextmanager
    def transaction(self):
        self.db.execute("BEGIN IMMEDIATE")
        try:
            yield
            self.db.commit()
        except BaseException:
            self.db.rollback()
            raise

    def one(self, sql, *args):
        return self.db.execute(sql, args).fetchone()

    def cleanup(self):
        t = now()
        with self.transaction():
            for table in ("sessions", "ended", "codes", "invites", "banned"):
                self.db.execute(f"DELETE FROM {table} WHERE expires<=?", (t,))

    def bootstrap(self, players):
        # Import once. Never reinstate changed passwords on restart.
        if self.one("SELECT 1 FROM accounts"):
            return
        with self.transaction():
            for uid in ["owner"] + ["player" + str(i) for i in range(1, 9)]:
                path = Path(players) / (uid + ".txt")
                if not path.exists() and uid != "owner":
                    continue
                raw = path.read_text(encoding="utf-8")
                fields = dict(line.split(": ", 1) for line in raw.splitlines() if ": " in line)
                if fields["Username"] != uid or min(len(fields[k]) for k in ("Key", "Password")) < 16:
                    raise ValueError("invalid local account file")
                self.db.execute("INSERT INTO accounts VALUES(?,?,?,?,?,1,?)",
                                (uid, uid, uid, self.ph.hash(fields["Password"]),
                                 self.ph.hash(fields["Key"]), now()))

    def session(self, token):
        if not TICKET.fullmatch(token):
            return None
        return self.one("""SELECT s.*, a.username, COALESCE(a.name,s.guest_name) name, a.legacy
            FROM sessions s LEFT JOIN accounts a ON a.uid=s.uid
            WHERE s.token=? AND s.expires>?""", digest(token), now())

    def reason(self, token):
        if not token:
            return "login"
        row = self.one("SELECT reason FROM ended WHERE token=? AND expires>?", digest(token), now())
        return row["reason"] if row else "expired"

    def _remove(self, token_hash, reason):
        self.db.execute("DELETE FROM sessions WHERE token=?", (token_hash,))
        self.db.execute("INSERT OR REPLACE INTO ended VALUES(?,?,?)", (token_hash, reason, now()+DAY))

    def _issue(self, uid, game="", room="", guest_name=None):
        previous = self.one("SELECT token FROM sessions WHERE uid=?", uid)
        if previous:
            self._remove(previous["token"], "replaced")
        token = secrets.token_urlsafe(32)
        self.db.execute("INSERT INTO sessions VALUES (?,?,?,?,?,?)", (
            digest(token), uid, guest_name, game, room, now() + (GUEST_LIFE if game else MEMBER_LIFE)))
        return token

    def _check(self, row, value):
        hashes = (row["hash"], row["other"] or self.dummy) if row else (self.dummy, self.dummy)
        ok = False
        for encoded in hashes:
            try:
                if self.ph.verify(encoded, value) and encoded != self.dummy:
                    ok = True
            except VerificationError:
                pass
        return ok

    async def login(self, data, current):
        username = text(data, "username").strip()
        value = text(data, "password")
        if len(value) > 128 or not ID.fullmatch(username):
            raise Problem("账号或密码不正确", 401)
        row = self.one("SELECT * FROM accounts WHERE username=?", username)
        async with self.workers:
            ok = await asyncio.to_thread(self._check, row, value)
        if not ok or not row:
            raise Problem("账号或密码不正确", 401)
        with self.transaction():
            if self.one("SELECT 1 FROM disabled WHERE uid=?",row["uid"]):
                raise Problem("该账号已停用，请联系管理员",403,"disabled")
            if not self.one("SELECT 1 FROM accounts WHERE uid=? AND hash=?", row["uid"],row["hash"]):
                raise Problem("密码已更改，请重新登录", 401)
            other = self.one("SELECT * FROM sessions WHERE uid=? AND expires>?", row["uid"], now())
            if other and other["token"] != digest(current) and data.get("replace") is not True:
                raise Problem("此账号已在其他设备登录", 409, "session_active")
            if self.session(current):
                self._remove(digest(current), "logout")
            return self._issue(row["uid"])

    async def change_password(self, caller, data):
        old = text(data, "current")
        new = password(data)
        if not 1 <= len(old) <= 128 or old == new:
            raise Problem("请输入当前密码和不同的新密码")
        row = self.one("SELECT * FROM accounts WHERE uid=?", caller["uid"])
        async with self.workers:
            if not await asyncio.to_thread(self._check, row, old):
                raise Problem("当前密码不正确", 403)
            encoded = await asyncio.to_thread(self.ph.hash, new)
        with self.transaction():
            if not self.one("SELECT 1 FROM sessions WHERE token=? AND expires>?", caller["token"], now()):
                raise Problem("请重新登录", 401)
            self.db.execute("UPDATE accounts SET hash=?,other=NULL,legacy=0 WHERE uid=?",
                            (encoded, row["uid"]))
            return self._issue(row["uid"])

    def issue_code(self):
        if self.one("SELECT COUNT(*) n FROM codes WHERE expires>?", now())["n"] >= 50:
            raise Problem("有效邀请码已达 50 个，请先撤销不用的邀请")
        code = "".join(secrets.choice(CODE_CHARS) for _ in range(16))
        row = dict(id=secrets.token_hex(10), code=code, expires=now()+CODE_LIFE)
        self.db.execute("INSERT INTO codes VALUES(:id,:code,:expires)", row)
        return row

    async def register(self, data, current):
        username = text(data, "username").strip().lower()
        code = text(data, "code").strip().replace("-", "").replace(" ", "").upper()
        if not ID.fullmatch(username) or username in {"owner", "admin", "guest", "bot", "system"}:
            raise Problem("账号需为 3 至 24 位字母、数字或下划线，以字母开头")
        value, name = password(data), nickname(data)
        invalid = Problem("邀请码无效、已使用或已过期", 400, "invalid_code")
        if not self.one("SELECT id FROM codes WHERE code=? AND expires>?", code, now()):
            raise invalid
        async with self.workers:
            encoded = await asyncio.to_thread(self.ph.hash, value)
        uid = "u" + secrets.token_hex(10)
        with self.transaction():
            if self.db.execute("DELETE FROM codes WHERE code=? AND expires>?", (code, now())).rowcount != 1:
                raise invalid
            if self.one("SELECT username FROM accounts WHERE username=?", username):
                raise Problem("这个账号已被使用", 409, "username_taken")
            self.db.execute("INSERT INTO accounts(uid,username,name,hash,created) VALUES(?,?,?,?,?)",
                            (uid, username, name, encoded, now()))
            if self.session(current):
                self._remove(digest(current), "logout")
            return self._issue(uid)

    def invite(self, uid, game, room, buyin):
        ticket = secrets.token_urlsafe(32)
        expires = now() + LINK_LIFE
        self.db.execute("INSERT INTO invites VALUES(?,?,?,?,?,?)",
                        (digest(ticket), uid, game, room, buyin, expires))
        return ticket, expires

    def lookup(self, ticket, game):
        row = self.one("SELECT * FROM invites WHERE token=? AND game=? AND expires>?",
                       digest(ticket), game, now()) if TICKET.fullmatch(ticket) else None
        if not row:
            raise Problem("房间邀请已失效，请向好友索取新链接", 410, "invite_expired")
        return row

    def names(self, game, room, uid):
        names = {r[0].casefold() for r in self.db.execute(
            "SELECT guest_name FROM sessions WHERE game=? AND room=? AND uid!=? AND expires>?",
            (game, room, uid, now()))}
        number = 1
        while f"guest {number}" in names:
            number += 1
        return names, f"Guest {number}"

    def guest(self, ticket, game, data, uid, current):
        with self.transaction():
            link = self.lookup(ticket, game)
            room = link["room"]
            if self.one("SELECT 1 FROM banned WHERE game=? AND room=? AND uid=? AND expires>?",
                        game, room, uid, now()):
                raise Problem("你已被移出此房间", 403, "removed")
            names, default = self.names(game, room, uid)
            name = nickname(data) if data.get("name") else default
            if name.casefold() in names:
                raise Problem("昵称已有人使用，请换一个", 409, "name_taken", name=default)
            if self.session(current):
                self._remove(digest(current), "logout")
            return self._issue(uid, game, room, name)

    def kick(self, game, room, target):
        with self.transaction():
            self.db.execute("DELETE FROM invites WHERE game=? AND room=?", (game, room))
            if target:
                self.db.execute("INSERT OR REPLACE INTO banned VALUES(?,?,?,?)", (game, room, target, now()+DAY))
                row = self.one("SELECT token FROM sessions WHERE uid=? AND game=? AND room=?", target, game, room)
                if row:
                    self._remove(row["token"], "removed")
