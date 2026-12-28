# PokerLab API quickstart

English · [简体中文](API-QUICKSTART.zh-CN.md)

PokerLab uses HTTP for analysis and table commands. WebSocket clients receive a live view of their seat.

## Start a local server

Run this command from the repository root with Rust 1.87 or later.

```sh
cargo run --release --locked -p pokerlab
```

Open [the health endpoint](http://127.0.0.1:8787/api/health) to check the server version. Run the examples from a second terminal in the same directory.

## Compare two ranges

The [sample request](../sdk/examples/range-equity.json) compares two weighted ranges on J♠ 8♥ 4♣. Use `curl.exe` in Windows PowerShell.

```sh
curl -fsS -H "Content-Type: application/json" --data-binary "@sdk/examples/range-equity.json" http://127.0.0.1:8787/api/study/range-equity
```

The out-of-position player (`oop`) has **47.72%** showdown equity and the in-position player (`ip`) has **52.28%**. One pairing uses A♠ twice, leaving five legal pairs of hands. The server evaluates 990 turn–river combinations per pair. The `next` array shows each possible turn card, its probability and both players’ equity given that card.

To compare bets instead, see the [Python solver example](../sdk/README.md).

## Connect to a table

This Python example uses the standard library to create a table with one bot, list the players and leave the table.

```python
import json
from http.client import HTTPConnection
from pathlib import Path

conn = HTTPConnection("127.0.0.1", 8787, timeout=10)
headers = {"Content-Type": "application/json"}

def request(method, path, data=None):
    body = json.dumps(data) if data is not None else None
    conn.request(method, "/api/" + path, body, headers)
    response = conn.getresponse()
    raw = response.read()
    if response.status >= 400:
        raise RuntimeError(response.status, raw)
    return json.loads(raw)

try:
    config = json.loads(Path("sdk/examples/table.json").read_text())
    seat = request("POST", "create", config)
    headers.update({"X-Room": seat["room"], "X-Token": seat["token"]})
    state = request("GET", "state")
    print([player["name"] for player in state["players"]])
    request("POST", "command", {"seq": state["seq"], "action": "leave"})
finally:
    conn.close()
```

Each command includes the latest table version (`seq`). If the server returns HTTP 409, refresh the state and check which actions are still legal.

For live updates, connect to `ws://127.0.0.1:8787/api/ws`. Send `room` and `token` as a JSON object in the first text frame. Each subsequent message contains a full seat snapshot. The [bot example](../sdk/examples/seat_bot.py) plays a complete hand.

On servers with accounts, sign in at `POST /api/auth/session`. Pass the returned session in the `X-Session` header and include `session` in the first WebSocket message. Use HTTPS and WSS for remote connections. Keep session and seat tokens private.

[OpenAPI specification](../apps/arena-server/openapi.json) · [Live schema](http://127.0.0.1:8787/api/openapi.json) · [Python SDK](../sdk/README.md)
