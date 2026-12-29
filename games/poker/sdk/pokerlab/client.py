"""Seat-scoped HTTP commands and WebSocket snapshots. Python 3.11+."""
import base64
import http.client
import io
import ipaddress
import json
import math
import re
import time
from urllib.parse import urlencode, urlsplit

from websockets.sync.client import connect

from .replay import _NO_TRAINING_SEED, _validate_response_check, _validate_training_seed

BOT_KINDS = ("steady", "tight", "loose", "search", "book", "hybrid")
_DEFAULT_TIMEOUT = object()
_KEEP_BACKEND = object()
_KEEP_BRANCH_CHECK = object()
_KEEP_RESPONSE_CHECK = object()
_BACKENDS = ("cpu", "cuda", "auto")
_CHUNK = 1 << 20
_PRACTICE_LINE = re.compile(
    r"b2-[2-9]-[0-8]-[0-8]-(?:[0-9]+-){6}(?:[2-9TJQKA][cdhs]){3}-[A-Za-z0-9_-]{1,64}"
    r"(?:~m1[345][0-9.,!]+)?")


def _validate_branch_check(kind, request):
    flag = request.get("branch_check", False)
    if type(flag) is not bool:
        raise ValueError("branch_check must be a boolean")
    if not flag:
        return
    if request.get("robust") is not True or request.get("adaptive") is not True:
        raise ValueError("branch_check requires both robust=True and adaptive=True")
    if "range_samples" in request or request.get("stress", False) is not False:
        raise ValueError("Omit range_samples and disable stress when comparing branches")
    if kind == "preflop_drill":
        if (request.get("inspect") is not True or not request.get("hero")
                or request.get("table", False) is not False
                or any(k in request for k in ("answer", "deal_seed", "max_samples",
                                              "budget_ms", "precision_samples"))):
            raise ValueError("Use branch_check with a hero and inspect=True on an unanswered drill")
    elif request.get("board") or request.get("optimize_sizes", False) is not False:
        raise ValueError("Use branch_check for preflop reviews without size optimization")


class _Upload:
    """Stream a seekable binary file without changing the advertised length."""
    def __init__(self, source):
        self.source = source
        start = source.tell()
        try:
            self.length = source.seek(0, io.SEEK_END) - start
        finally:
            source.seek(start)

    def __iter__(self):
        left = self.length
        while left:
            block = self.source.read(min(_CHUNK, left))
            if not isinstance(block, bytes) or not 0 < len(block) <= min(_CHUNK, left):
                raise ValueError("Checkpoint file changed or is not binary")
            yield block
            left -= len(block)


class ApiError(RuntimeError):
    def __init__(self, status, message):
        super().__init__(f"HTTP {status} {message}")
        self.status = status


def cautious(view):
    """Example only. Never calls a solver, never commits more chips."""
    return {"action": "check" if view["legal"]["check"] else "fold"}


def decision(view, policy):
    """Keep seat credentials, other private cards and room controls outside the callback."""
    hand = view.get("hand")
    if not hand or not hand.get("legal"):
        return None
    actor = hand["actor"]
    if hand["seats"][actor]["roster_index"] != view["me"]:
        return None
    public = {k: hand.get(k) for k in ("actor", "button", "street", "pot", "sb", "bb", "ante")}
    public["board"] = list(hand["board"])
    public["seats"] = [
        {**{k: s.get(k) for k in ("stack", "bet", "paid", "state")},
         "cards": list(s["cards"]) if i == actor else []}
        for i, s in enumerate(hand["seats"])
    ]
    public["legal"] = {k: hand["legal"].get(k) for k in (
        "check", "call_add", "min_raise_to", "max_raise_to", "all_in")}
    choice = policy(public)
    action = choice["action"]
    if action not in ("check", "call", "fold", "raise_to", "all_in"):
        raise ValueError("Expected a betting action")
    return {"action": action, **({"to": choice["to"]} if action == "raise_to" else {})}


class Client:
    def __init__(self, url="http://127.0.0.1:8787", *, room=None, token=None, timeout=_DEFAULT_TIMEOUT,
                 session=None, gateway=None, workstation=False, high_memory=False):
        parsed = urlsplit(url)
        if (parsed.scheme not in ("http", "https") or not parsed.hostname or parsed.username
                or parsed.password or parsed.path not in ("", "/") or parsed.query or parsed.fragment):
            raise ValueError("Use an HTTP(S) origin without credentials, path or query")
        self._origin = parsed
        self.room, self._token = room, token
        if type(workstation) is not bool or type(high_memory) is not bool:
            raise ValueError("workstation and high_memory must be booleans")
        self.checkpoint_limit = (10240 if high_memory else 3456 if workstation else 100) << 20
        self._wait_timeout = 910 if high_memory else 310
        self._automatic_timeout = timeout is _DEFAULT_TIMEOUT
        if self._automatic_timeout:
            timeout = 420 if high_memory else 120 if workstation else 15
        self.timeout = timeout
        self._session = session
        self._gateway = None
        if session is not None or gateway is not None:
            self._secure_origin()
        if session is not None and not re.fullmatch(r"[0-9a-f]{64}", session):
            raise ValueError("Invalid account session")
        if gateway is not None:
            user, password = gateway
            if not user or ":" in user or not password:
                raise ValueError("Invalid gateway credentials")
            encoded = base64.b64encode(f"{user}:{password}".encode()).decode("ascii")
            self._gateway = "Basic " + encoded

    def _secure_origin(self):
        origin = self._origin
        if origin.scheme == "https" or origin.hostname == "localhost":
            return
        try:
            if ipaddress.ip_address(origin.hostname).is_loopback:
                return
        except ValueError:
            pass
        raise ValueError("Account and gateway credentials require HTTPS or loopback")

    def login(self, username, key):
        """Exchange a random account key once. Never put the key in a seat ticket."""
        self._secure_origin()
        if not re.fullmatch(r"[0-9a-f]{64}", key):
            raise ValueError("Expected a 64-character lowercase hex access key")
        result = self._request("POST", "auth/session", {"username": username, "key": key})
        session = result.pop("session")
        if not re.fullmatch(r"[0-9a-f]{64}", session):
            raise ValueError("Invalid account session")
        self._session = session
        return result

    def whoami(self):
        return self._request("GET", "auth/session")

    def logout(self):
        result = self._request("DELETE", "auth/session")
        self._session = None
        return result

    def account_ticket(self):
        if not self._session:
            raise ValueError("No active account session")
        return {"session": self._session}

    def ticket(self):
        if not (self.room and self._token):
            raise ValueError("A room and a seat token are required")
        return {"room": self.room, "token": self._token}

    def _request(self, method, path, data=None, *, seat=False, binary=False, target=None):
        # Direct connection. Never follow a redirect carrying a seat token.
        headers = {"Accept": "application/octet-stream" if binary else "application/json"}
        if self._session:
            headers["X-Session"] = self._session
        if self._gateway:
            headers["Authorization"] = self._gateway
        if seat:
            ticket = self.ticket()
            headers.update({"X-Room": ticket["room"], "X-Token": ticket["token"]})
        body = None
        if isinstance(data, (bytes, _Upload)):
            headers["Content-Type"] = "application/octet-stream"
            body = data
            if isinstance(data, _Upload):
                headers["Content-Length"] = str(data.length)
        elif data is not None:
            headers["Content-Type"] = "application/json"
            body = json.dumps(data, ensure_ascii=False, allow_nan=False).encode()
        origin = self._origin
        factory = http.client.HTTPSConnection if origin.scheme == "https" else http.client.HTTPConnection
        timeout = self.timeout
        if (self._automatic_timeout and path in ("study/preflop_drill", "study/review")
                and isinstance(data, dict) and data.get("adaptive") is True):
            # Extra training runs outside the ordinary rollout budget.
            larger = ("range_samples" in data or data.get("robust") is True
                      or (path == "study/preflop_drill" and "precision_samples" in data))
            # Branch checks fit three more policies and evaluate both
            # holdouts. An explicit caller timeout still takes precedence.
            timeout = max(240 if data.get("branch_check") is True else 120 if larger else 30, timeout)
        conn = factory(origin.hostname, origin.port, timeout=timeout)
        try:
            conn.request(method, "/api/" + path, body=body, headers=headers)
            response = conn.getresponse()
            if not 200 <= response.status < 300:
                try:
                    message = json.loads(response.read(65536))["error"]
                except (ValueError, KeyError, TypeError):
                    message = response.reason
                raise ApiError(response.status, message)
            if binary:
                return self._read_checkpoint(response, target)
            return json.loads(response.read())
        finally:
            conn.close()

    def _enter(self, route, config):
        ticket = self._request("POST", route, config)
        self.room, self._token = ticket["room"], ticket["token"]
        return self.room

    def create(self, **config):
        return self._enter("create", config)

    def join(self, room, name, buy_in):
        return self._enter("join", {"room": room, "name": name, "buy_in": buy_in})

    def state(self):
        return self._request("GET", "state", seat=True)

    def check_buy_in(self, *, sb, bb, min_buy_in, max_buy_in, buy_in):
        return self._request("POST", "buy-ins/check",
                             dict(sb=sb, bb=bb, min_buy_in=min_buy_in,
                                  max_buy_in=max_buy_in, buy_in=buy_in))

    def decision_studies(self, seq, jobs=()):
        """List matching nodes for this seat. Anonymous clients must supply job IDs."""
        if isinstance(jobs, (str, bytes)):
            raise ValueError("Expected a list of job ids")
        ids = list(jobs)
        if len(ids) > 32:
            raise ValueError("At most 32 job ids")
        for job in ids:
            self._job(job)
        return self._request("POST", "decisions/studies", dict(seq=seq, jobs=ids), seat=True)

    def suggest(self, seq, decision_id, *, budget_ms=100, max_samples=1000,
                job=None, use_book=False, include_to=None, conditioned=False, range_model=None):
        """Compare a street-total bet with the menu. Retry with identical inputs."""
        request = dict(seq=seq, decision_id=decision_id, budget_ms=budget_ms,
                       max_samples=max_samples)
        if not isinstance(conditioned, bool):
            raise ValueError("conditioned must be a boolean")
        if range_model is not None:
            if range_model not in ("conditioned_v3", "conditioned_v2", "conditioned_v1", "legacy_v1"):
                raise ValueError("Unknown range model")
            if job is not None or conditioned:
                raise ValueError("Cannot combine range_model with a solver job or conditioned=True")
            request["range_model"] = range_model
        if conditioned:
            if job is not None:
                raise ValueError("Cannot combine conditioned and a solver job")
            request["conditioned"] = True
        if include_to is not None:
            if job is not None:
                raise ValueError("Cannot combine include_to and a solver job")
            if type(include_to) is not int or not 0 < include_to < 2**64:
                raise ValueError("include_to must be a positive integer street total")
            request["include_to"] = include_to
        if use_book:
            if job is not None:
                raise ValueError("Cannot combine use_book and a solver job")
            request["use_book"] = True
        if job is not None:
            self._job(job)
            request["job"] = job
        return self._request("POST", "decisions", request, seat=True)

    def apply_suggestion(self, seq, decision_id):
        """Apply the existing suggestion at this exact version. Never auto-retry a move."""
        return self._request("POST", "decisions/apply",
                             dict(seq=seq, decision_id=decision_id), seat=True)

    def command(self, seq, action, **fields):
        """Send one command. On solo tables, review=True pauses after a move.

        To compare EV, call suggest before moving. If hand.review_paused is true,
        use command(current_seq, "resume_review") once the player is ready.
        """
        result = self._request("POST", "command", dict(fields, seq=seq, action=action), seat=True)
        if result.get("left"):
            self.room = self._token = None
        return result

    def add_bot(self, seq, kind="steady", *, buy_in=None):
        """Host-only between hands. Leaving buy_in unset uses the table default."""
        if kind not in BOT_KINDS:
            raise ValueError("Unsupported bot kind")
        fields = {} if buy_in is None else {"buy_in": buy_in}
        return self.command(seq, "add_bot", kind=kind, **fields)

    def replace_bots(self, seq, buy_in, *, seat=None, kind=None):
        """Cash host only, between hands. Replace zero-stack bots in place.

        Omit seat for all eligible bots, or use a zero-based players index.
        Each gets buy_in chips and keeps its strategy unless kind is set.
        Success clears the room's last hand and replay. Save them first.
        """
        if type(buy_in) is not int or not 1 <= buy_in <= 1_000_000_000:
            raise ValueError("buy_in must be an integer in 1..1000000000")
        fields = {"buy_in": buy_in}
        if seat is not None:
            if type(seat) is not int or not 0 <= seat <= 8:
                raise ValueError("seat must be a zero-based players index in 0..8")
            fields["seat"] = seat
        if kind is not None:
            if kind not in BOT_KINDS:
                raise ValueError("Unsupported bot kind")
            fields["kind"] = kind
        return self.command(seq, "replace_bots", **fields)

    def snapshots(self):
        """Read full states. A timeout flag can change without incrementing seq."""
        ticket = self.ticket()
        if self._session:
            ticket.update(self.account_ticket())
        scheme = "wss" if self._origin.scheme == "https" else "ws"
        with connect(f"{scheme}://{self._origin.netloc}/api/ws", proxy=None,
                     additional_headers={"Authorization": self._gateway} if self._gateway else None,
                     open_timeout=self.timeout, max_size=32 << 20) as ws:
            ws.send(json.dumps(ticket))
            for text in ws:
                state = json.loads(text)
                if state.get("room") != ticket["room"] or type(state.get("seq")) is not int:
                    raise ValueError("Unexpected seat snapshot")
                yield state

    def play(self, policy=cautious):
        """React once per decision. Caller controls creating and starting hands."""
        last = -1
        for state in self.snapshots():
            if state["seq"] <= last:
                continue
            last = state["seq"]
            move = decision(state, policy)
            if move:
                try:
                    self.command(last, **move)
                except ApiError as exc:
                    if exc.status != 409 or self.state()["seq"] == last:
                        raise
                    # Another action won the race. Wait for a newer snapshot.
            if state.get("tournament_over"):
                return

    def estimate(self, config):
        """Check tree and work budgets without submitting or training a job."""
        return self._request("POST", "jobs/estimate", config)

    def submit(self, config):
        return self._request("POST", "jobs", config)["id"]

    @staticmethod
    def _job(job):
        if not re.fullmatch(r"[a-f0-9]{32}", job):
            raise ValueError("Invalid job id")
        return "jobs/" + job

    def poll(self, job, *, summary=False):
        return self._request("GET", self._job(job) + ("?summary=true" if summary else ""))

    def wait(self, job, *, timeout=None, interval=0.25):
        if timeout is None:
            timeout = self._wait_timeout
        end = time.monotonic() + timeout
        while True:
            state = self.poll(job)
            if state["status"] in ("done", "error", "cancelled"):
                return state
            if time.monotonic() >= end:
                raise TimeoutError("Study still pending")
            time.sleep(interval)

    def cancel(self, job):
        return self._request("DELETE", self._job(job))

    def pause(self, job, paused=True):
        return self._request("PATCH", self._job(job), {"pause": paused})

    def _checkpoint_data(self, data):
        if isinstance(data, bytes):
            length = len(data)
        elif isinstance(data, (io.BufferedIOBase, io.RawIOBase)) and data.readable() and data.seekable():
            data = _Upload(data)
            length = data.length
        else:
            raise ValueError("Expected bytes or a readable, seekable binary file")
        if not 0 < length <= self.checkpoint_limit:
            raise ValueError(f"Expected a nonempty checkpoint up to {self.checkpoint_limit >> 20} MiB")
        return data

    def _read_checkpoint(self, response, target):
        length = response.length
        if length is not None and not 0 < length <= self.checkpoint_limit:
            raise ValueError(f"Checkpoint outside 1..{self.checkpoint_limit} bytes")
        out = io.BytesIO() if target is None else target
        size = 0
        while True:
            block = response.read(min(_CHUNK, self.checkpoint_limit + 1 - size))
            if not block:
                break
            size += len(block)
            if size > self.checkpoint_limit:
                raise ValueError("Checkpoint exceeds client limit")
            if out.write(block) != len(block):
                raise OSError("Incomplete checkpoint write")
        if not size or length is not None and length != size:
            raise ValueError("Incomplete checkpoint download")
        return out.getvalue() if target is None else size

    def checkpoint(self, job):
        return self._request("GET", self._job(job) + "/checkpoint", binary=True)

    def checkpoint_to(self, job, target):
        """Write directly to an open binary file and return the byte count."""
        if not callable(getattr(target, "write", None)):
            raise ValueError("Expected a writable binary file")
        return self._request("GET", self._job(job) + "/checkpoint", binary=True, target=target)

    def checkpoint_info(self, data):
        return self._request("POST", "jobs/checkpoint-info", self._checkpoint_data(data))

    @staticmethod
    def _runout(cards):
        if (not isinstance(cards, (list, tuple)) or len(cards) > 2 or
                any(not isinstance(c, str) or not re.fullmatch("[2-9TJQKA][cdhs]", c) for c in cards)
                or len(set(cards)) != len(cards)):
            raise ValueError("Expected zero to two distinct public cards, e.g. ['Ts', '7d']")
        return list(cards)

    def view_checkpoint(self, data, runout=()):
        """Inspect a saved policy at its completed iteration, including paused jobs."""
        cards = self._runout(runout)
        path = "jobs/checkpoint-view" + ("?runout=" + ",".join(cards) if cards else "")
        return self._request("POST", path, self._checkpoint_data(data))

    def open_checkpoint(self, data, runout=None):
        """Upload once and return a job handle for wait, view_job and resume_job.

        Omit runout to restore the stored selection. Pass [] for the starting
        street or a list of cards to select another line. No solver iterations run.
        """
        path = "jobs/checkpoint-open"
        if runout is not None:
            path += "?runout=" + ",".join(self._runout(runout))
        return self._request("POST", path, self._checkpoint_data(data))

    def view_job(self, job, runout=()):
        """Read the selected streets of a finished job submitted with save_checkpoint."""
        return self._request("POST", self._job(job) + "/view", {"runout": self._runout(runout)})

    @staticmethod
    def _sweep_payload(path, runout):
        if (not isinstance(path, (list, tuple)) or not 2 <= len(path) <= 32 or
                any(type(i) is not int or not 0 <= i <= 10 for i in path)):
            raise ValueError("Expected 2 to 32 zero-based action indices in 0..10")
        cards = Client._runout(runout)
        if len(cards) > 1:
            raise ValueError("A sweep accepts an empty prefix or one known turn")
        return dict(path=list(path), runout=cards)

    def sweep_job(self, job, path, *, runout=()):
        """Compare one decision on every next card of a saved job.

        Start path at the root, omit chance edges and use zero-based action
        indices. Supply only known additional cards before the compared deal.
        """
        return self._request("POST", self._job(job) + "/sweep", self._sweep_payload(path, runout))

    def practice_pack(self):
        """List read-only exercises. A positive street_bytes enables practice_pack_view."""
        return self._request("GET", "study/practice-pack")

    def practice_pack_flop(self, entry, line):
        """Read a built-in flop by the matching entry and line from practice_pack().

        No room, local library or workstation is required. Use practice_pack_view
        for later streets if the server has the matching read-only archive.
        """
        payload = dict(entry=self._practice_id(entry), line=self._practice_line(line), runout=[])
        return self._request("POST", "study/practice-pack/flop", payload)

    def practice_pack_view(self, entry, line, runout):
        """Read an available turn or river by the exact practice_pack() entry and line.

        Pass [turn] or [turn, river] in deal order. A missing archive (404)
        is reported to the caller. No job is created or local library opened.
        """
        data = self._practice_payload(entry, None, line, runout)
        cards = data["runout"]
        if not cards:
            raise ValueError("practice_pack_view requires one or two public cards")
        self._check_flop(data["line"], cards)
        return self._request("POST", "study/practice-pack/view", data)

    @staticmethod
    def _check_flop(line, cards):
        # The canonical b2- line embeds the three flop cards after the nine
        # integer parameters. Do not search its book version or action menu.
        board = line.split("-", 11)[10]
        if any(c in (board[:2], board[2:4], board[4:]) for c in cards):
            raise ValueError("runout overlaps the flop")

    def _practice_sweep_payload(self, entry, line, path, runout):
        data = self._sweep_payload(path, runout)
        data.update(entry=self._practice_id(entry), line=self._practice_line(line))
        self._check_flop(line, data["runout"])
        return data

    def practice_pack_sweep(self, entry, line, path, *, runout=()):
        """Compare all turns or rivers of a read-only street pack. See sweep_job."""
        return self._request("POST", "study/practice-pack/sweep",
                             self._practice_sweep_payload(entry, line, path, runout))

    def practice_library(self):
        """List persisted full-range drills. Disabled servers return an empty catalog."""
        return self._request("GET", "study/practice-library")

    @staticmethod
    def _practice_id(entry):
        if not isinstance(entry, str) or not re.fullmatch(r"[a-f0-9]{32}", entry):
            raise ValueError("Invalid practice entry id")
        return entry

    @staticmethod
    def _practice_line(line):
        if not isinstance(line, str) or len(line) > 2048 or not _PRACTICE_LINE.fullmatch(line):
            raise ValueError("Expected a canonical b2- full-range practice line")
        return line

    def save_practice(self, job, line):
        """Save a completed original flop job under its canonical b2- line.

        The server verifies the book ranges, stack and menus. Saving again
        replaces the old entry for this line and returns a new entry id.
        """
        return self._request("POST", self._job(job) + "/practice", {"line": self._practice_line(line)})

    def _practice_payload(self, entry, request, line, runout):
        entry = self._practice_id(entry)
        if (request is None) == (line is None):
            raise ValueError("Provide either the original practice request or line")
        if line is not None:
            return dict(entry=entry, line=self._practice_line(line),
                        runout=self._runout([] if runout is None else runout))
        if (not isinstance(request, dict) or request.get("large_tree") is not True
                or request.get("save_checkpoint") is not True or "export_runout" not in request):
            raise ValueError("Expected the original large_tree request with save_checkpoint and export_runout")
        cards = self._runout(request["export_runout"] if runout is None else runout)
        return dict(entry=entry, request=dict(request, export_runout=cards))

    def open_practice(self, entry, request=None, *, line=None, runout=None):
        """Open a drill by original job request or its exact catalog line.

        Only export_runout can change. Omit runout to keep the request's
        selection or start at the flop when using line. Wait for the returned
        id to finish before calling view_job. No solver iterations run.
        """
        return self._request("POST", "study/practice-library/open",
                             self._practice_payload(entry, request, line, runout))

    def practice_flop(self, entry, request=None, *, line=None):
        """Read the saved flop result directly, without opening the full archive.

        Use practice_view for later streets, or open_practice for a full
        archive check and older entries without this copy (HTTP 410).
        """
        data = self._practice_payload(entry, request, line, None)
        if "request" in data and data["request"]["export_runout"]:
            raise ValueError("practice_flop requires export_runout=[]")
        return self._request("POST", "study/practice-library/flop", data)

    def practice_view(self, entry, request=None, *, line=None, runout=None):
        """Read the turn or river directly from an indexed practice entry.

        Supply the original request or the exact catalog line. The effective
        runout must have one or two cards. The response contains request,
        result and io. Only the selected checkpoint ranges are verified.
        A missing index raises ApiError(410). No job is started automatically.
        """
        data = self._practice_payload(entry, request, line, runout)
        cards = data["request"]["export_runout"] if "request" in data else data["runout"]
        if not cards:
            raise ValueError("practice_view requires one or two public cards")
        return self._request("POST", "study/practice-library/view", data)

    def practice_sweep(self, entry, line, path, *, runout=()):
        """Compare one decision across an indexed local drill using its exact line."""
        return self._request("POST", "study/practice-library/sweep",
                             self._practice_sweep_payload(entry, line, path, runout))

    def index_practice(self, job, entry, line):
        """Persist an index for an older drill without replacing the entry.

        Use a completed open_practice job or open_checkpoint on identical
        bytes. A saved flop copy and an indexed, validated job are required.
        """
        data = dict(entry=self._practice_id(entry), line=self._practice_line(line))
        return self._request("POST", self._job(job) + "/practice-index", data)

    def delete_practice(self, entry):
        """Permanently remove one stored drill by its current catalog id."""
        return self._request("DELETE", "study/practice-library/" + self._practice_id(entry))

    @staticmethod
    def _resume_options(iterations, backend):
        if type(iterations) is not int or not 1 <= iterations <= 20_000:
            raise ValueError("Specify total iterations in 1..20000")
        options = {"iterations": iterations}
        if backend is not _KEEP_BACKEND:
            if type(backend) is not str or backend not in _BACKENDS:
                raise ValueError("Expected backend cpu, cuda or auto")
            options["backend"] = backend
        return options

    def resume_checkpoint(self, data, iterations, *, backend=_KEEP_BACKEND):
        """Upload RRCP and extend to a new total. Omit backend to keep the saved choice."""
        query = urlencode(self._resume_options(iterations, backend))
        return self._request("POST", "jobs/resume?" + query, self._checkpoint_data(data))

    def resume_job(self, job, iterations, *, backend=_KEEP_BACKEND, target_gap=None):
        """Continue to a new total and optionally tighten the existing gap goal in chips."""
        options = self._resume_options(iterations, backend)
        if target_gap is not None:
            if (type(target_gap) not in (int, float) or target_gap < 0 or
                    target_gap > 1.7976931348623157e308 or not math.isfinite(target_gap)):
                raise ValueError("Expected a finite nonnegative target_gap in chips")
            options["target_gap"] = target_gap
        return self._request("POST", self._job(job) + "/resume", options)

    def node(self, job, index):
        return self._request("GET", self._job(job) + f"/nodes/{int(index)}")

    def query(self, job, node, combo, board=None):
        data = {"node": node, "combo": combo}
        if board is not None:
            data["board"] = board
        return self._request("POST", self._job(job) + "/strategy", data)

    def study(self, kind, config):
        if not re.fullmatch(r"[a-z0-9_-]+", kind):
            raise ValueError("Invalid study type")
        if kind in ("preflop_drill", "review") and isinstance(config, dict):
            if kind == "review":
                _validate_response_check(config)
            elif "response_check" in config:
                raise ValueError("response_check is only available for postflop reviews")
            if "training_seed" in config:
                _validate_training_seed(config["training_seed"], config.get("adaptive"))
            _validate_branch_check(kind, config)
        return self._request("POST", "study/" + kind, config)

    def river(self, config):
        return self._request("POST", "solve/river", config)

    def range_equity(self, config):
        """Exact heads-up showdown equity for two weighted ranges on a 3–5 card board.

        Use each seat's own action weights, before mutual card removal. This
        query never needs a room, a seat, or an opponent's private cards.
        """
        return self.study("range-equity", config)

    def call_equity(self, config):
        """Price the last call against weighted ranges, with folded dead money.

        Provide a public decision prefix or a standalone scenario. The EV
        is relative to folding now. No table identity or showdown is used.
        """
        return self.study("call-equity", config)

    def showdown(self, config):
        """Enumerate payouts at public showdown, given settled contributions.

        Send known holdings for live players and [] for folded players. No
        room state or future board is inferred from a user's credentials.
        """
        return self.study("showdown", config)

    def book(self, config):
        return self.study("book", config)

    def book_ranges(self, config):
        """Replay a preflop line to a heads-up flop and return both weighted ranges."""
        return self.study("book_ranges", config)

    def _preflop_options(self, kind, config, *, stress, adaptive, training_seed):
        overrides = {}
        for key, value in (("stress", stress), ("adaptive", adaptive)):
            if value is not None:
                if type(value) is not bool:
                    raise ValueError(f"{key} must be a boolean")
                overrides[key] = value
        if training_seed is not _NO_TRAINING_SEED:
            overrides["training_seed"] = training_seed
        return self.study(kind, dict(config, **overrides) if overrides else config)

    def preflop_drill(self, config, *, stress=None, adaptive=None, training_seed=_NO_TRAINING_SEED):
        """Omit answer for a question, or pass inspect=True in config for analysis.

        In a question, supply either hero or deal_seed. With deal_seed the
        server samples the joint range conditional on the public history.
        Remove deal_seed and pass the returned hero to answer or review it.

        Book frequencies and simulated chip EV use different models. Check
        evaluation.review_ready before reading the paired estimates. The
        optional flags override JSON settings without mutating the input.
        Set adaptive=True for separate training on the full action menu.
        Set training_seed to fix training across different evaluation seeds.
        Omit it to inherit seed. Inspect adaptive_error before using adaptive.actions.
        Each visited row of adaptive.table follows this same action order.
        A ready drill or analysis with a shove choice can include jam_check.
        Its training field identifies full_hu_cfr_plus (two seats, reported
        train_iterations) or sampled (more seats, reported train_samples).
        Both report independent evaluation deals in samples. The seed
        affects evaluation and sampled training only. Compare the baseline
        base_all_fold_frequency to the trained profile's all_fold_frequency.
        For a separate full-range analysis use inspect=True, adaptive=True
        and range_samples=256, 1024 or 4096 in the config. This returns
        range_eval in place of the single-hand book and evaluation.
        For a larger independent holdout of one known combination, use
        preflop_precision() or inspect=True, adaptive=True and
        precision_samples=32768 or 131072. Read the precision report.
        For three different trained continuations use preflop_robust()
        or inspect=True, adaptive=True and robust=True. Read the robust report.
        Add branch_check=True for a six-profile sensitivity check on an
        eligible multiway decision. See preflop_robust().
        """
        return self._preflop_options("preflop_drill", config, stress=stress, adaptive=adaptive,
                                     training_seed=training_seed)

    def preflop_range(self, config, *, samples=256, training_seed=_NO_TRAINING_SEED):
        """Study 169 classes at one public decision. The request uses the
        same position as preflop_drill, including hero and any include_to
        and second_to totals.
        Every vector and both difference_se axes follow result["choices"].
        EV and paired errors are in chips. Samples are per class.
        """
        if type(samples) is not int or samples not in (256, 1024, 4096):
            raise ValueError("samples must be 256, 1024 or 4096 per class")
        if (any(k in config for k in ("answer", "max_samples", "budget_ms", "precision_samples"))
                or config.get("stress") or config.get("table") or config.get("robust", False) is not False):
            raise ValueError("Use a question without single-combination evaluation options")
        return self.preflop_drill(dict(config, inspect=True, range_samples=samples),
                                  adaptive=True, training_seed=training_seed)

    @staticmethod
    def _validate_hand_study(config):
        if not isinstance(config.get("hero"), str) or not config["hero"] or "deal_seed" in config:
            raise ValueError("Pass the original hero and omit deal_seed")
        if (any(k in config for k in ("answer", "range_samples", "max_samples", "budget_ms"))
                or config.get("stress", False) is not False or config.get("table", False) is not False):
            raise ValueError("Use an unanswered question without other evaluation options")

    def preflop_precision(self, config, *, samples=32768, training_seed=_NO_TRAINING_SEED):
        """Re-evaluate one known hero combination with the same trained policy.

        Supply the original position, hero, seed and any include_to and second_to.
        Preserve training_seed when the original fit used a separate seed.
        Both sample budgets use independent deals, distinct from the ordinary
        evaluation. The result's precision.actions and precision.vs_mix_se
        follow choices. Standard errors and EVs are in chips.
        """
        if type(samples) is not int or samples not in (32768, 131072):
            raise ValueError("samples must be 32768 or 131072 for one combination")
        self._validate_hand_study(config)
        if config.get("robust", False) is not False:
            raise ValueError("Omit robust when using precision_samples")
        return self.preflop_drill(dict(config, inspect=True, precision_samples=samples),
                                  adaptive=True, training_seed=training_seed)

    def preflop_robust(self, config, *, training_seed=None, branch_check=_KEEP_BRANCH_CHECK):
        """Minimize worst-case EV loss over three trained continuations.

        Keep hero, the public position, seed, include_to and second_to.
        With training_seed=None, use config's training_seed or default to seed.
        robust.strategy follows choices. Each profile uses 32768 selection
        deals and 131072 separate validation deals. EVs, losses and paired
        standard errors are in chips. The comparison covers these profiles only.

        Pass branch_check=True to additionally test three paired refits
        with expanded all-in response training. The current player must
        be able to shove and at least two opponents must still be able
        to act. The new report, result["branch_check"], compares the
        original mix and a mix fit against all six profiles on the same
        validation deals. The original result["robust"] stays available.
        Omit the keyword to keep the JSON flag.
        """
        self._validate_hand_study(config)
        if "precision_samples" in config or type(config.get("robust", False)) is not bool:
            raise ValueError("Use robust without precision_samples and with a boolean robust flag")
        if training_seed is None:
            training_seed = _NO_TRAINING_SEED
        data = dict(config, inspect=True, robust=True)
        if branch_check is not _KEEP_BRANCH_CHECK:
            data["branch_check"] = branch_check
        return self.preflop_drill(data, adaptive=True, training_seed=training_seed)

    def hu_jam(self, config):
        """Solve heads-up shove/fold versus call/fold, with no rake.

        The shove and call rows use chips from the decision. ev_bb includes
        posted blinds and antes in the two seats' whole-hand net returns.
        """
        return self.study("hu_jam", config)

    def review(self, config, *, stress=None, adaptive=None, training_seed=_NO_TRAINING_SEED,
               response_check=_KEEP_RESPONSE_CHECK):
        """Compare legal actions on a public hand prefix in paired chip-EV simulations.

        No room ticket, observed opponent holding or later board belongs in
        the request. Check review_ready before using the action statistics.
        Set config["explain"] = True to include modelled ranges and responses
        aligned with the original order of actions in result["explanation"].
        Set config["optimize_sizes"] = True to search legal wager totals.
        Check result["sizing"]["status"] == "validated" before looking up the
        candidate and reference in actions. Compare non-betting actions too.
        On a flop, turn or river, response_check=True compares three opponent
        call thresholds on paired deals. When review_ready, read the base,
        price and guarded profiles in result["response_check"]["profiles"].
        Each row reports its EV shift from the baseline and the paired
        shift_se for that action, plus same-street reply counts. These are
        model sensitivity estimates. No opponent records are used. You can
        combine the check with explain, optimize_sizes and include_to.
        Omit training_seed, range_samples and all preflop-only analyses.
        Set adaptive=True for extra preflop training across the final menu.
        With adaptive enabled, training_seed overrides seed for training only.
        Evaluation, sizing and shove checks still use seed.
        For a preflop range, use adaptive=True and include range_samples
        (256, 1024 or 4096) in config, omitting stress and optimize_sizes.
        range_eval contains class estimates in adaptive.actions order.
        The original holding keeps its own independent adaptive estimates.
        For three trained preflop continuations, use adaptive=True with
        robust=True in config and omit range_samples, stress and optimize_sizes.
        The robust vectors follow actions. Its two sample counts are fixed.
        For a shove with at least two opponents still able to respond,
        add branch_check=True in config to get a six-profile comparison
        in result["branch_check"] alongside the original robust report.
        An incomplete baseline returns HTTP 422 for this comparison.
        The result can include adaptive or adaptive_error. Only compare
        paired differences within the corresponding actions array.
        Set stress=True for a separate preflop shove check.
        A ready review with an aggressive all-in option then includes either
        jam_check or jam_check_error. Both preserve the baseline estimates.
        Check jam_check["training"] even heads-up, as rake can require
        sampled training. The optional flags override the corresponding JSON
        settings without changing the original config or enabling explain.
        """
        if response_check is not _KEEP_RESPONSE_CHECK:
            config = dict(config, response_check=response_check)
        return self._preflop_options("review", config, stress=stress, adaptive=adaptive,
                                     training_seed=training_seed)

    def book_meta(self):
        return self.study("book_meta", {})

    def preflop_library(self):
        """List public practice positions with complete offline self-play fits.

        Use an entry's request with preflop_drill. Add hero or deal_seed
        for the question, then pass hero and the catalog's training_seed
        with adaptive=True for the answer. Evaluation uses its own seed.
        """
        return self.study("preflop_library", {})
