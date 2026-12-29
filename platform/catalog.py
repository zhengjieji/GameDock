"""Game manifests are operator configuration. Browser code sees only public fields."""
from dataclasses import dataclass
import json
from pathlib import Path
import re
from urllib.parse import urlencode

from auth_store import Problem

DEFAULT = Path(__file__).with_name("catalog.json")
PUBLIC = ("id", "name", "title", "art", "min", "max", "capabilities")
CODE = re.compile(r"[A-Z0-9]{6}")


class Catalog:
    def __init__(self, domain, ports=None, source=DEFAULT):
        self.home = f"https://{domain}/"
        self.specs, self.hosts, self.backends, self.public = {}, {}, {}, []
        for spec in json.loads(Path(source).read_text(encoding="utf8")):
            key = spec["id"]
            if not re.fullmatch(r"[a-z][a-z0-9-]{0,30}", key) or key in self.specs:
                raise ValueError("Invalid or duplicate game ID")
            spec.setdefault("art", key)
            spec.setdefault("adapter", "standard")
            spec.setdefault("socket", "/ws")
            if spec["adapter"] not in ADAPTERS:
                raise ValueError("Unknown game adapter")
            port = (ports or {}).get(key) or spec["port"]
            if type(port) is not int or not 1 <= port <= 65535:
                raise ValueError("Invalid game port")
            if not 1 <= spec["min"] <= spec["max"] or not isinstance(spec["capabilities"], list):
                raise ValueError("Invalid game capabilities or seat count")
            self.specs[key] = spec
            self.hosts[key] = f"{key}.{domain}"
            self.backends[key] = f"http://127.0.0.1:{port}"
            self.public.append(dict({k: spec[k] for k in PUBLIC}, url=self.url(key)))
        if not self.public:
            raise ValueError("Empty game catalog")

    def url(self, key):
        return f"https://{self.hosts[key]}/"

    def room_link(self, room):
        params = {"join":room["code"]}
        if room.get("buy_in"):
            params["buyin"] = room["buy_in"]
        return self.url(room["game"]) + "#" + urlencode(params)

    def admission(self, key, path, headers, raw):
        adapter = ADAPTERS[self.specs[key]["adapter"]]
        if path not in adapter.paths:
            return None
        try:
            data = json.loads(raw or b'{}')
            if not isinstance(data, dict):
                raise ValueError
            code = str(headers.get("X-Room") or data.get("code") or data.get("room") or "").upper()
            return adapter.plan(path, code, data)
        except (ValueError, TypeError, OverflowError, RecursionError):
            raise Problem("房间参数有误")


@dataclass(frozen=True)
class Change:
    code: str = ""
    create: bool = False
    join: bool = False
    bots: int = 0
    fill: bool = False
    solo: bool = False
    takeover: bool = False


class Standard:
    paths = {"/api/create", "/api/join"}

    @staticmethod
    def plan(path, code, body):
        if path == "/api/create":
            n = body.get("bots", 0)
            if type(n) is not int or n < 0:
                raise ValueError
            return Change(create=True, bots=n, solo=body.get("solo") is True)
        if path == "/api/join":
            return Change(code, join=True)


class GuanDan(Standard):
    paths = Standard.paths | {"/api/start", "/api/autoplay"}

    @staticmethod
    def plan(path, code, body):
        if path == "/api/create":
            solo = body.get("solo") is True
            return Change(create=True, solo=solo, bots=3 if solo else 0)
        if path == "/api/start":
            return Change(code, fill=True)
        if path == "/api/autoplay" and body.get("enabled") is True:
            return Change(code, bots=1, takeover=True)
        return Standard.plan(path, code, body)


class Holdem(Standard):
    paths = Standard.paths | {"/api/command"}

    @staticmethod
    def plan(path, code, body):
        if path == "/api/command" and body.get("action") == "add_bot":
            return Change(code, bots=1)
        return Standard.plan(path, code, body)


ADAPTERS = {"standard":Standard, "guandan":GuanDan, "holdem":Holdem}
