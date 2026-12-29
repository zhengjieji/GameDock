# PokerLab Python SDK

English · [简体中文](README.zh-CN.md)

Use the Python client to solve a hand, compare ranges or play at a PokerLab table. The client connects to a running PokerLab server.

## Install

Use Python 3.11 or later. From the repository root, [start the server](../docs/API-QUICKSTART.md) and run these commands in a second terminal.

```sh
python -m pip install ./sdk
python -m pokerlab --help
python -m pokerlab range-equity sdk/examples/range-equity.json
```

The client defaults to `http://127.0.0.1:8787`. For a remote server, pass its HTTPS origin to `Client(url)` or put `--url` before the CLI subcommand.

## Compare river actions

The [sample hand](examples/study.json) puts pocket aces out of position on 2♣ 5♦ 8♠ J♥ K♣. The pot is 100 chips. How do checking and betting compare?

```python
import json
from pathlib import Path

from pokerlab import Client

client = Client()
config = json.loads(Path("sdk/examples/study.json").read_text())
job = client.submit(config)
state = client.wait(job)
if state["status"] != "done":
    raise RuntimeError(state.get("error") or state["status"])

node = client.node(job, 0)
row = client.query(job, 0, "AsAd")["row"]
for action, freq, ev in zip(node["actions"], row["strategy"], row["action_ev"], strict=True):
    print(f"{action['label']:10} {freq:6.2%}  EV {ev:.2f}")
```

Each line shows an action, its frequency for A♠ A♦ and its expected value in chips from the start of the solve. Edit the ranges or bet sizes in the JSON file and rerun the example to see how the strategy changes.

## Play one hand

```sh
python sdk/examples/seat_bot.py
```

The [example bot](examples/seat_bot.py) creates a table, follows its seat over WebSocket, plays one hand against a built-in opponent and prints the payouts. Edit `policy(view)` to try a different strategy. Adjust the blinds and buy-in in [table.json](examples/table.json).

[HTTP and WebSocket guide](../docs/API-QUICKSTART.md) · [More examples](examples/) · [MIT license](LICENSE)
