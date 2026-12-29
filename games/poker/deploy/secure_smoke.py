"""Loopback-only integration of both Compose layers. Requires a local Caddy image."""
import argparse
import base64
import http.client
import json
import os
from pathlib import Path
import secrets
import shutil
import socket
import ssl
import subprocess
import sys
import tempfile
import time

from websockets.exceptions import ConnectionClosed
from websockets.sync.client import connect


HERE = Path(__file__).resolve().parent


def image_from_binary(tag, binary, context, library=None):
    # Build from exactly the test executable, no registry or parent build context.
    context.mkdir()
    shutil.copyfile(binary, context / "pokerlab")
    # Only copy indexed strategy records into the temporary build context.
    output = context / "preflop-library"
    output.mkdir()
    if library is None and (binary.parent / "preflop-library/library.json").is_file():
        library = binary.parent / "preflop-library"
    if library:
        index = library / "library.json"
        meta = json.loads(index.read_bytes())
        shutil.copy(index, output / index.name)
        for row in meta["entries"]:
            key = row["key"]
            if len(key) != 64 or any(c not in "0123456789abcdef" for c in key):
                raise ValueError("Invalid library key")
            path = library / (key + ".rrpf")
            if not path.is_file() or path.is_symlink():
                raise ValueError("Expected a regular policy record")
            shutil.copy(path, output / path.name)
    base = HERE.parent
    template = base / "packaging" / "Dockerfile.binary"
    if template.is_file():
        (context / "notices").mkdir()
        shutil.copy(template.parent / "musl-COPYRIGHT.txt", context / "notices")
    else:
        template = base / "Dockerfile"
        shutil.copytree(base / "notices", context / "notices")
    shutil.copy(template, context / "Dockerfile")
    shutil.copy(base / "LICENSE", context / "LICENSE")
    subprocess.run(["docker", "build", "--network=none", "--pull=false", "-q",
                    "-t", tag, str(context)], check=True, stdout=subprocess.DEVNULL)


def check(image, project, private, require_library=False):
    for account, role in [("host", "member"), ("guest", "player")]:
        subprocess.run([sys.executable, "-B", str(HERE / "accounts.py"), "--dir",
                        str(private), "add", account, "--role", role], check=True,
                       stdout=subprocess.DEVNULL)
    password = secrets.token_urlsafe(24)
    digest = subprocess.check_output(
        ["docker", "run", "--rm", "--pull=never", "--network=none", "-i",
         "caddy:2-alpine", "caddy", "hash-password"], input=password, text=True,
    ).strip()
    assert digest.startswith("$2")
    with socket.socket() as a, socket.socket() as b:
        a.bind(("127.0.0.1", 0))
        b.bind(("127.0.0.1", 0))
        ports = {a.getsockname()[1], b.getsockname()[1]}
        if ports & {18795, 18796}:
            raise RuntimeError("Reserved test ports unavailable")
        http_port, https_port = a.getsockname()[1], b.getsockname()[1]
    env = dict(os.environ, ROOM_USER="tester", ROOM_PASSWORD_HASH=digest, ROOM_DOMAIN="localhost",
               ROOM_BIND="127.0.0.1", ROOM_HTTP_PORT=str(http_port), ROOM_HTTPS_PORT=str(https_port),
               ROOM_UID=str(os.getuid() if os.name == "posix" else 65532),
               ROOM_GID=str(os.getgid() if os.name == "posix" else 65532),
               ROOM_PRIVATE_DIR=private.as_posix())
    compose = ["docker", "compose", "--env-file", os.devnull, "-p", project,
               "-f", str(HERE / "compose.yaml"), "-f", str(HERE / "secured.yaml"), "-f", "-"]
    override = json.dumps({"services": {"pokerlab": {"image": image},
                                        "caddy": {"dns": ["127.0.0.1"]}}})

    def dc(*args, quiet=False):
        return subprocess.check_output(compose + list(args), input=override, text=True, env=env,
                                       stderr=subprocess.DEVNULL if quiet else None).strip()

    def wait_for(fn):
        for _ in range(50):
            try:
                return fn()
            except (subprocess.CalledProcessError, OSError, http.client.HTTPException, AssertionError):
                time.sleep(.2)
        return fn()

    try:
        dc("up", "-d", "--no-build", "--pull", "never")
        for inside, outside in [(80, http_port), (443, https_port)]:
            assert dc("port", "caddy", str(inside)) == f"127.0.0.1:{outside}"
        backend = dc("ps", "-q", "pokerlab")
        assert backend and not subprocess.check_output(["docker", "port", backend]).strip()
        ca = wait_for(lambda: dc("exec", "-T", "caddy", "cat",
                                 "/data/caddy/pki/authorities/local/root.crt", quiet=True))
        tls = ssl.create_default_context(cadata=ca)
        gateway = {"Authorization": "Basic " + base64.b64encode(("tester:" + password).encode()).decode()}

        def api(path, expected, headers, data=None, method=None):
            conn = http.client.HTTPSConnection("localhost", https_port, timeout=5, context=tls)
            try:
                conn.request(method or ("GET" if data is None else "POST"), "/api/" + path,
                             json.dumps(data) if data is not None else None,
                             dict(headers, **{"Content-Type": "application/json"}))
                response = conn.getresponse()
                assert response.status == expected, (path, response.status)
                if expected == 200:
                    return json.loads(response.read())
            finally:
                conn.close()

        def login(name):
            key = next((private / "admin").glob(name + "-*.key")).read_text().strip()
            reply = api("auth/session", 200, gateway, dict(username=name, key=key))
            assert reply["username"] == name and reply["authenticated"]
            return {**gateway, "X-Session": reply["session"]}

        def seated(user, ticket):
            return {**user, "X-Room": ticket["room"], "X-Token": ticket["token"]}

        def ready():
            return api("health", 200, gateway)["version"]

        print("PASS localhost TLS, internal backend, release", wait_for(ready))
        api("health", 401, {})
        api("create", 401, gateway, {})
        host, guest = login("host"), login("guest")
        api("jobs", 403, guest, {})
        api("study/preflop_library", 403, guest, {})
        menu = api("study/preflop_library", 200, host, {})
        assert menu["count"] == len(menu["entries"])
        if require_library:
            assert menu["count"]
        if menu["count"]:
            q = dict(menu["entries"][0]["request"], hero="AsKh", seed=749, adaptive=True,
                     training_seed=menu["training_seed"], inspect=True, max_samples=256)
            study = api("study/preflop_drill", 200, host, q)
            assert study["adaptive"]["policy_source"] == "library"
            assert study["adaptive"]["seed"] == 749 and len(study["adaptive"]["table"]) == 169
            print("PASS TLS study catalog, role isolation and library policy", menu["count"])
        h = api("create", 200, host, dict(name="PrivateTestHost", capacity=2, bots=0, sb=1, bb=2,
                                         min_buy_in=20, buy_in=100, max_buy_in=200))
        g = api("join", 200, guest, dict(room=h["room"], name="PrivateTestGuest", buy_in=100))
        api("state", 401, seated(guest, h))
        state = api("state", 200, seated(host, h))
        start = api("command", 200, seated(host, h), dict(seq=state["seq"], action="start"))
        command = dict(seq=start["seq"], action="raise_to", to=20)
        raised = api("command", 200, seated(host, h), command)
        assert raised["hand"]["pot"] == 22
        print("PASS gateway, login, role and seat isolation, two-player hand")
        url = f"wss://localhost:{https_port}/api/ws"
        with connect(url, ssl=tls, origin=f"https://localhost:{https_port}", proxy=None,
                     additional_headers=gateway, open_timeout=5) as ws:
            ws.send(json.dumps(dict(g, session=guest["X-Session"])))
            snapshot = json.loads(ws.recv(timeout=4))
            assert snapshot["seq"] == raised["seq"] and not snapshot["hand"]["seats"][0]["cards"]
            api("auth/session", 200, guest, method="DELETE")
            try:
                ws.recv(timeout=4)
                raise AssertionError("Revoked session still active")
            except ConnectionClosed:
                pass
        print("PASS WSS guest projection and logout revocation")
        ciphertext = (private / "state" / (h["room"] + ".rr1")).read_bytes()
        assert len(ciphertext) > 40
        for sensitive in ("PrivateTestHost", "deck", h["token"], g["token"], host["X-Session"]):
            assert sensitive.encode() not in ciphertext
        dc("kill", "-s", "SIGKILL", "pokerlab")
        dc("start", "pokerlab")
        wait_for(ready)
        api("state", 401, seated(host, h))
        restored = seated(login("host"), h)
        assert api("state", 200, restored) == raised
        api("command", 409, restored, command)
        assert api("state", 200, restored) == raised
        print("PASS encrypted room, SIGKILL restart, session invalidation and no double charge")
        dc("stop", "pokerlab")
        backup = private.parent / "archive"
        recovery = private.parent / "recovery"
        recovery.mkdir(mode=0o700)
        shutil.copytree(private / "server", recovery / "server")
        for action, root in [("create", private), ("verify", recovery), ("restore", recovery)]:
            subprocess.run([sys.executable, "-B", str(HERE / "backup.py"), "--dir",
                            str(root), action, str(backup)], check=True)
        env["ROOM_PRIVATE_DIR"] = recovery.as_posix()
        dc("up", "-d", "--no-build", "--pull", "never", "--force-recreate", "pokerlab")
        wait_for(ready)
        assert (recovery / "state/.riverroom.lock").is_file()
        api("state", 401, restored)
        recovered = seated(login("host"), h)
        assert api("state", 200, recovered) == raised
        api("command", 409, recovered, command)
        assert api("state", 200, recovered) == raised
        path = recovery / "state" / (h["room"] + ".rr1")
        before = path.read_bytes()
        flop = api("command", 200, seated(login("guest"), g),
                   dict(seq=raised["seq"], action="call"))
        assert flop["hand"]["street"] == "flop" and flop["hand"]["pot"] == 40
        assert path.read_bytes() != before
        assert not (recovery / "admin").exists()
        print("PASS independent restore and re-created backend using a new private directory")
    finally:
        dc("down", "--volumes", "--timeout", "3")
        for kind in ("container", "network", "volume"):
            assert not subprocess.check_output(["docker", kind, "ls", "-q", "--filter",
                "label=com.docker.compose.project=" + project]).strip()
        print("PASS temporary Compose project removed")


def main():
    if not __debug__:
        raise RuntimeError("Run without Python optimization to retain assertions")
    parser = argparse.ArgumentParser()
    source = parser.add_mutually_exclusive_group(required=True)
    source.add_argument("--binary", type=Path, help="Trusted local static Linux executable")
    source.add_argument("--image", help="Existing trusted local PokerLab image")
    parser.add_argument("--preflop-library", type=Path, help="Bundle this directory with --binary")
    args = parser.parse_args()
    if args.preflop_library and not args.binary:
        parser.error("--preflop-library needs --binary")
    project = "pokerlab-secure-" + secrets.token_hex(8)
    with tempfile.TemporaryDirectory(prefix=project) as folder:
        base = Path(folder).resolve()
        if args.binary:
            image_from_binary(project, args.binary, base / "build", args.preflop_library)
        try:
            check(args.image or project, project, base / "private", bool(args.preflop_library))
        finally:
            if args.binary:
                subprocess.run(["docker", "image", "rm", project], check=True, stdout=subprocess.DEVNULL)
                print("PASS temporary test image removed")
    assert not base.exists()
    print("PASS temporary credentials and private state removed")


if __name__ == "__main__":
    main()
