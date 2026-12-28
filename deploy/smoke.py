"""Local-only HTTPS and WebSocket smoke test with a prebuilt application image."""
import argparse
import base64
import http.client
import json
import os
from pathlib import Path
import secrets
import ssl
import subprocess
import time

from websockets.sync.client import connect


def run(image):
    project = "pokerlab-test-" + secrets.token_hex(6)
    password = secrets.token_urlsafe(24)
    digest = subprocess.check_output(
        ["docker", "run", "--rm", "--pull=never", "--network=none", "-i",
         "caddy:2-alpine", "caddy", "hash-password"], input=password, text=True,
    ).strip()
    assert digest.startswith("$2")
    env = dict(os.environ, ROOM_USER="tester", ROOM_PASSWORD_HASH=digest, ROOM_DOMAIN="localhost",
               ROOM_BIND="127.0.0.1", ROOM_HTTP_PORT="0", ROOM_HTTPS_PORT="0")
    compose = ["docker", "compose", "--env-file", os.devnull, "-p", project,
               "-f", str(Path(__file__).with_name("compose.yaml")), "-f", "-"]
    override = json.dumps({"services": {"pokerlab": {"image": image}}})

    def dc(*args):
        return subprocess.check_output(compose + list(args), input=override,
                                       text=True, env=env).strip()

    try:
        dc("up", "-d", "--no-build", "--pull", "never")
        addr, port = dc("port", "caddy", "443").rsplit(":", 1)
        assert addr == "127.0.0.1"
        port = int(port)
        app_ports = subprocess.check_output(["docker", "port", dc("ps", "-q", "pokerlab")])
        assert not app_ports.strip()
        root = "/data/caddy/pki/authorities/local/root.crt"
        for _ in range(50):
            try:
                ca = dc("exec", "-T", "caddy", "cat", root)
                break
            except subprocess.CalledProcessError:
                time.sleep(.2)
        else:
            raise TimeoutError("Local CA unavailable")
        tls = ssl.create_default_context(cadata=ca)
        header = {"Authorization": "Basic " + base64.b64encode(("tester:" + password).encode()).decode()}

        def request(path, status, headers, data=None):
            conn = http.client.HTTPSConnection("localhost", port, timeout=4, context=tls)
            try:
                conn.request("GET" if data is None else "POST", path,
                             json.dumps(data) if data is not None else None,
                             dict(headers, **{"Content-Type": "application/json"}))
                response = conn.getresponse()
                assert response.status == status, (path, response.status)
                if status == 200:
                    return json.loads(response.read())
            finally:
                conn.close()

        request("/", 401, {})
        request("/api/ws", 401, {})
        request("/api/health", 401, {"Authorization": "Basic dGVzdGVyOndyb25n"})
        assert request("/api/health", 200, header)["status"] == "ok"
        seat = request("/api/create", 200, header, dict(name="Test", capacity=2, bots=1,
                       sb=1, bb=2, min_buy_in=20, buy_in=100, max_buy_in=200))
        with connect(f"wss://localhost:{port}/api/ws", ssl=tls, origin=f"https://localhost:{port}",
                     proxy=None, additional_headers=header, open_timeout=4) as ws:
            ws.send(json.dumps(seat))
            snapshot = json.loads(ws.recv(timeout=4))
            assert snapshot["room"] == seat["room"] and "token" not in snapshot
        print("PASS localhost · TLS verified, unauthenticated and bad credentials rejected, "
              "health, private room, authenticated WSS, no application ports")
    finally:
        dc("down", "--volumes", "--timeout", "3")
        for kind in ("container", "network", "volume"):
            assert not subprocess.check_output(["docker", kind, "ls", "-q", "--filter",
                "label=com.docker.compose.project=" + project]).strip()
        print("PASS temporary project removed")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("image", help="Existing trusted local PokerLab image")
    run(parser.parse_args().image)
