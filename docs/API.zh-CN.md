# 本地 API

[English](API.md) · 简体中文 · [牌桌规则](RULES.zh-CN.md) · [GuanDanLab](../README.zh-CN.md)

默认地址为 `http://127.0.0.1:8877`。调用 `GET /api/health` 可从 `version` 字段读取服务版本。下列命令均使用 `POST /api/<命令名>`，请求体为 JSON 对象，指定 `Content-Type: application/json`，上限 16 KiB。

## 试打第一手

启动服务后运行这段 Python 3 示例。程序会创建单人局，按教练的第一条建议出牌，随后离桌。

```python
import json
from urllib.request import Request, urlopen

def post(command, **args):
    req = Request("http://127.0.0.1:8877/api/" + command,
                  data=json.dumps(args).encode(),
                  headers={"Content-Type": "application/json"})
    with urlopen(req, timeout=10) as response:
        return json.load(response)

room = post("create", level=2, solo=True)
state = room["state"]
seat = {"code": state["code"], "token": room["token"]}
try:
    turn = dict(seat, seq=state["seq"])
    play = post("hint", **turn)[0]["play"]
    state = post("act", **turn, action="play", cards=play["cards"],
                 kind=play["kind"], high=play["high"])
    print(state["phase"], state["counts"])
finally:
    post("leave", **seat)
```

## 牌张与理牌

每张实体牌的 ID 为 0 到 107 的整数。令 `f = id % 54`，52、53 分别表示小王和大王。其余牌的点数为 `2 + f // 4`，花色为 `"CDHS"[f % 4]`，依次是梅花、方片、红心、黑桃。两副牌里相同牌面的 ID 不同。

| 命令 | 请求 | 返回 |
| --- | --- | --- |
| `deal` | `{}` | 随机 27 张牌的 ID 数组 |
| `resolve` | `level` 为 2–14，`cards` 为 1–27 个不重复的 ID | 用完所选牌的所有合法声明，无解返回 `[]` |
| `arrange` | 同上，可选 `mode` 为 `balanced`（综合）、`control`（保炸）或 `fewest`（最少手数） | `groups` 为分组结果，`exact` 为真表示已证明手数最少 |

以上命令无需房间。要锁定某组，理牌时只提交剩余牌。每个出牌对象包含 `cards`、`kind`、`high` 和 `wild_as`。最后一项按红心级牌在 `cards` 中出现的顺序列出配牌含义。

牌型依次有 `single` 单张、`pair` 对子、`triple` 三张、`full` 三带二、`straight` 顺子、`tube` 三连对、`plate` 钢板、`bomb` 炸弹、`flush` 同花顺、`kings` 四王炸。出牌时沿用目标声明返回的 `high`。连牌取末端点数，单张和同点数组合中级牌计 15，小王和大王分别计 16、17。服务端会核对能否压过当前牌。

## 房间命令

`create` 和 `join` 返回私有座位令牌 `token` 和该座位看到的 `state`。邀请好友只分享 `state.code`。之后的房间命令都带上 `code` 和 `token`。除了 `state` 和 `leave`，还需把最新的 `state.seq` 作为 `seq` 提交。

| 命令 | 参数与返回 |
| --- | --- |
| `create` | 必填 `level`，范围 2–14。可选 `name`、`pace`、`solo` 和 `seconds`。单人局立即开局，好友房先等待玩家加入。 |
| `join` | 提交未开局房间的 `code`，可选 `name`。可指定绝对座位 `seat`（0–3）或相对房主的 `offset`（1–3，2 为对家）。默认优先坐房主对面。 |
| `state` | 读取本座位当前状态。 |
| `start`、`next` | 房主开局，空位由 AI 补齐，或在 `round_end` 后开始下一副。返回状态。 |
| `pace` | 房主用 `pace` 设置 AI 行动间隔，从下次 AI 行动生效，单位毫秒。0 恢复默认 850，其他值限制在 120–2400。返回状态。 |
| `clock` | 单人局或好友房开局前，房主用 `seconds` 设置每次行动的时限。返回状态。 |
| `pause` | 单人局进行中，传 `paused: true` 暂停，传 `paused: false` 继续。返回状态。 |
| `act` | 轮到你时，`action` 设为 `play` 并提交 `cards`、`kind`、`high`，或设为 `pass` 过牌，不带牌张。进贡和还贡分别用 `tribute` 和 `return`，从 `options` 选一个 ID 放入 `cards` 数组。返回状态。 |
| `hint` | 单人局 `play` 阶段轮到你时，返回按推荐顺序排列的建议。每条含 `reason` 和 `play`，后者为 `null` 表示过牌。 |
| `review` | 结算后返回与 `state.review` 各步决策一一对应的建议列表，也可直接读取 `state.advice`。 |
| `leave` | 离桌，返回 `{}`。最后一名真人离开时关闭房间。 |

状态含 `owner`、`me`、`names`、`humans`、`phase`、`level`、`pace`、`solo`、`code` 和 `seq`。开局后另含 `hand`、`counts`、双方的 `levels`、`round`、`turn`、`leader`、`top`、`events`、`trick`、`options`、`finish` 和 `winner`。0、2 号位为队伍 0，1、3 号位为队伍 1。

在 `play` 阶段，`top` 为空表示轮到领牌。每条事件含座位 `seat`、动作 `action`，以及适用时的出牌对象 `play` 和目标座位 `to`。首次领牌后，`trick` 指向 `events` 中最近一次领牌的下标。

进入 `round_end` 或 `match_end` 后，每条复盘记录包含出牌前的局面、事件下标 `index` 和实际出牌 `actual`，过牌记为 `null`。教练按当时可见的信息和牌理提出建议，不计算胜率或 EV。请在下一副开始前读取复盘。

## 行动计时

`seconds` 限制真人每次行动的时间，进贡和还贡也分别计时。0 表示不限时，也可选 5 到 180 之间的整数秒。单人局默认不限时，好友房默认 30 秒，开局后锁定。

每份状态都含 `seconds`、`paused`、已用毫秒数 `elapsed_ms`、本次总时长 `turn_ms` 与剩余毫秒数 `remaining_ms`。等待开局、结算和真人不限时时，后两项为空。轮到 AI 时显示本次 AI 行动的等待时间。客户端可根据快照用单调时钟显示倒计时。即使 `seq` 一样，也可用新快照校准时间。

服务端负责计时，断开连接后继续走时。超时优先过牌，必须领出或交换时由服务端代选合法牌，玩家保留座位。对应的公开事件及个人复盘记录会带上 `timeout: true`。双贡和双还仍在两人都选完后一起亮牌。

单人局暂停时，真人及 AI 的计时都冻结，继续后才可出牌或请求提示。不限时改为限时时立即开始计时。调整已有时限会保留本次已用时间。若新时限已耗尽，服务端拒绝该次设置。

## 实时更新和错误处理

连接 `ws://127.0.0.1:8877/ws`，五秒内用一条文本消息发送包含 `code` 和 `token` 的 JSON 对象，房间码保持服务端返回的大小写。连接会推送本座位的完整状态。操作命令继续使用 HTTP。浏览器客户端应使用与牌桌相同的来源。

遇到 **409**，重新调用 `state`，按新局面决定下一步。牌局命令不合法时返回 **400**，原因在 `error` 字段。房间保存在内存中，重启后清空。六小时没有状态变化的房间可能被清理。
