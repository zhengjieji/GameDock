# PokerLab API 快速入门

[English](API-QUICKSTART.md) · 简体中文

PokerLab 通过 HTTP 接收分析请求和牌桌指令，通过 WebSocket 实时推送当前座位可见的牌局信息。

## 启动本地服务器

使用 Rust 1.87 或更高版本，在仓库根目录运行以下命令。

```sh
cargo run --release --locked -p pokerlab
```

打开[健康检查接口](http://127.0.0.1:8787/api/health)即可查看服务器版本。另开一个终端，在同一目录运行下面的示例。

## 比较两个范围

[示例请求](../sdk/examples/range-equity.json)比较 J♠ 8♥ 4♣ 翻牌面上两个带权范围的摊牌权益。在 Windows PowerShell 中请使用 `curl.exe`。

```sh
curl -fsS -H "Content-Type: application/json" --data-binary "@sdk/examples/range-equity.json" http://127.0.0.1:8787/api/study/range-equity
```

先手方（`oop`）的摊牌权益是 **47.72%**，后手方（`ip`）是 **52.28%**。有一种手牌搭配重复使用了 A♠，排除后还剩五种合法搭配。服务器为每种搭配枚举 990 种转牌与河牌组合。`next` 数组列出每张可能的转牌、出现概率，以及发出该牌后双方的摊牌权益。

如果想比较不同下注的收益，请看 [Python 求解示例](../sdk/README.zh-CN.md)。

## 连接牌桌

这个示例只用 Python 标准库，创建一张有一个 AI 对手的牌桌，打印玩家名单后离桌。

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

每条指令都要带上最新的牌桌版本号（`seq`）。如果服务器返回 HTTP 409，先刷新牌桌状态，再确认当前还能采取哪些行动。

要接收实时更新，连接 `ws://127.0.0.1:8787/api/ws`，在第一条文本消息中发送包含 `room` 和 `token` 的 JSON 对象。此后每条消息都是当前座位的完整快照。[示例程序](../sdk/examples/seat_bot.py)展示了如何通过这个接口打一手牌。

如果服务器启用了账号，先向 `POST /api/auth/session` 提交登录请求。将返回的会话令牌放入 HTTP 请求头 `X-Session`，连接 WebSocket 时在首条消息中加入 `session` 字段。远程连接请使用 HTTPS 和 WSS，妥善保管会话令牌与座位令牌。

[OpenAPI 规范](../apps/arena-server/openapi.json) · [本地接口定义](http://127.0.0.1:8787/api/openapi.json) · [Python SDK](../sdk/README.zh-CN.md)
