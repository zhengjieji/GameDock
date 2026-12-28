# PokerLab Python SDK

[English](README.md) · 简体中文

用 Python 客户端连接 PokerLab 服务器，可以求解一手牌、比较范围，也可以让自己的程序上桌对战。

## 安装

需要 Python 3.11 或更高版本。先在仓库根目录[启动服务器](../docs/API-QUICKSTART.zh-CN.md)，再打开一个终端，在同一目录执行以下命令。

```sh
python -m pip install ./sdk
python -m pokerlab --help
python -m pokerlab range-equity sdk/examples/range-equity.json
```

客户端默认连接 `http://127.0.0.1:8787`。连接远程服务器时，可将 HTTPS 服务地址传给 `Client(url)`，或在命令行的子命令前加上 `--url` 和地址。

## 比较河牌行动

[示例牌局](examples/study.json)的公共牌是 2♣ 5♦ 8♠ J♥ K♣，底池有 100 枚筹码。你拿到一对 A，在河牌圈先行动。过牌和不同尺度的下注，哪种收益更高？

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

每一行依次显示行动、持有 A♠ A♦ 时选择该行动的频率，以及从求解起点计算的期望收益（EV），单位为筹码。修改 JSON 文件中的范围或下注尺度，重新运行即可观察策略变化。

## 让程序打一手牌

```sh
python sdk/examples/seat_bot.py
```

[示例程序](examples/seat_bot.py)会创建牌桌，通过 WebSocket 接收自己的座位信息，与一个内置 AI 对战一手，最后打印派彩结果。修改 `policy(view)` 可以尝试其他打法，在 [table.json](examples/table.json) 中可以调整盲注和买入。

[HTTP 与 WebSocket 指南](../docs/API-QUICKSTART.zh-CN.md) · [更多示例](examples/) · [MIT 许可证](LICENSE)
