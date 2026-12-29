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
| `arrange` | `level`、未锁定的 `cards`，可选 `mode`、`locked` 和 `played` | `groups` 只含 `cards` 中的牌。`exact: true` 表示已证明这些牌的分组数最少。 |
| `pick` | `level`、划过的 `cards`、目标 `kind` 和 `high` | 从中选出更大的同型牌，用于张数固定的普通牌型。 |
| `remaining` | `level`、`seat`、余牌 `cards`、已出牌 `played` 和四家余牌数 `counts` | 重练走法的余牌评估。 |

以上命令无需房间。`arrange` 默认使用 `balanced`（综合），兼顾减少散牌和保留回手机会。`fewest`（少手）优先减少手数，`control`（保炸）优先保留炸弹和同花顺。

```json
{"level":7,"cards":[0,54],"locked":[[1,2]],"played":[7,8],"mode":"balanced"}
```

- `cards` 至少包含一张未锁定的牌。`locked` 是锁定组的二维 ID 数组，每组 1–10 张，由客户端保留。锁定组和 `cards` 合计最多 27 张。
- `played` 是本副此前所有 `play` 事件中已出牌的一维 ID 数组，不含进贡和还贡。两个可选数组均默认为 `[]`。三个字段内及字段之间的 ID 均不能重复。

可用 `declarations` 指定锁定组的牌型，顺序与 `locked` 一致。每项为 `[kind, high]`，自动判断时填 `null`。例如打 2 时，`[4,8,12,16,2]` 可声明为普通顺子 `["straight",6]` 或同花顺 `["flush",6]`。

给 `arrange` 加上 `compare: true` 会改为返回 `options` 数组，所选模式排在第一项。每项列出共用同一方案的 `modes`、可移动的 `groups`、`exact`、手数 `turns`、单张 `singles`、小单 `low_singles`、小对 `low_pairs`、普通炸弹 `bombs`、同花顺 `flushes` 和四王炸 `kings`。小单和小对的比较点数至多为 10。统计包含可出的锁定组，无法作为一手打出的锁定组另计入 `unresolved`。

`straight_flushes` 列出未锁定手牌可组成的同花顺，同一花色和最高点数保留一种，优先少用逢人配。要保留一组，将其 ID 从 `cards` 移至 `locked`，在 `declarations` 对应位置填入 `["flush", high]` 后重新比较。

`recoveries` 中的每组领牌 `lead` 与回手 `reply` 不重复用牌。将未知牌合在一起，能压住领牌的同型点数有 `possible` 档，回手能再压住其中 `covered` 档。能覆盖至少一半才计入。点数档数不能换算为胜率。

每套方案的 `secure` 数组列出外面未见牌合在一起也压不住的牌组，包含已声明的锁定组。判定时考虑炸弹、同花顺和四王炸。「综合」模式会搜索先出这些牌组、最后一手出完的方案。

`remaining` 接收行动后的状态。每家从 27 张起按公开出牌计算 `counts`，其和加上 `played` 的长度应为 108。可用 `exchanges` 依次传入公开的进还贡，每项为 `[action, 交出座位, 收到座位, 实体牌 ID]`，`action` 为 `tribute` 或 `return`。该接口只用来比较余牌指标。

每个出牌对象包含 `cards`、`kind`、`high` 和 `wild_as`。最后一项按红心级牌在 `cards` 中出现的顺序列出配牌含义。

牌型依次有 `single` 单张、`pair` 对子、`triple` 三张、`full` 三带二、`straight` 顺子、`tube` 三连对、`plate` 钢板、`bomb` 炸弹、`flush` 同花顺、`kings` 四王炸。出牌时沿用目标声明返回的 `high`。连牌取末端点数，单张和同点数组合中级牌计 15，小王和大王分别计 16、17。服务端会核对能否压过当前牌。

## 房间命令

`hint` 和 `act` 可附带 `layout`，按组列出未锁定的实体牌 ID。锁定组另用 `locked` 传入，可像 `arrange` 一样用 `declarations` 指定牌型。教练会优先使用未锁定的同牌副本，并在相近的同型走法中尽量保留锁定组。锁定不限制合法出牌。牌型声明、点数构成、配牌和同花顺机会相同时，教练优先选用完整的牌组。对于三带二，教练还会比较不同带对的余牌结构，条件合适时保留手里的整组。实际出牌始终采用 `cards` 中的 ID。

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

## 座位状态与复盘

状态含 `owner`、`me`、`names`、`humans`、`phase`、`level`、`pace`、`solo`、`code` 和 `seq`。0、2 号位为队伍 0，1、3 号位为队伍 1。开局后另含 `hand`、双方的 `levels`、`round`、`turn`、`leader`、`top`、`options` 及下列字段。

| 字段 | 含义 |
| --- | --- |
| `counts` | 按座位排列的四项数组。只有 `counts[me]` 是自己的实时余牌数，其余三项均为 `null`。 |
| `can_beat` | 仅在轮到本座位跟牌时出现。`false` 表示拆组后也没有合法跟牌。是否自动过牌由客户端设置。 |
| `reports` | 四个座位的公开报数，初始均为 `null`。每人本副首次出到剩 1–10 张时记下当时的张数。此后即使出完也保留原报数，下一副清空。 |
| `finish` | 按名次排列的座位号。某家出完后，界面用名次代替报数。双下时只列头游、二游，其余情况结算时列出全部四人。 |
| `winner` | 获胜队伍编号，结算前为 `null`。 |

在 `play` 阶段，`top` 为空表示轮到领牌。`events` 中每条事件含座位 `seat`、动作 `action`、出牌对象 `play` 和目标座位 `to`。只有触发报牌的那次出牌事件带 `event.report`。首次领牌后，`trick` 指向 `events` 中最近一次领牌的下标。

进入 `round_end` 或 `match_end` 后，`state.review[i]` 和 `state.advice[i]` 分别是你同一次出牌或过牌的决策记录与建议。每条记录保存行动前的 `hand`、`seat`、`level`、`levels`、`leader`、`top`、`counts`、`reports` 和 `played`，其中 `counts` 仍只显示自己的张数。`index` 指向 `events` 中的对应事件，`actual` 为实际出牌，过牌时为 `null`。

决策记录另含本轮领出事件下标 `trick` 和实际走法的评估 `assessment`。评估和建议都含 `plan`。`role` 分为争头游 `run`、接应 `support`、拦截 `block` 和整理手牌 `develop`。行动后的余牌按一套可行方案分为 `turns` 手，含弱单 `weak`、各类炸牌 `bombs` 和预计能控牌的 `controls`。其中根据公开牌与各家余牌张数可以确定对手压不住的组数为 `secure`。`endgame` 表示是否使用了限量残局推演。

每条建议和评估都在 `plan` 同级返回 `groups` 和 `exact`。`groups` 恰好覆盖本次行动后的所有实体牌，过牌时覆盖整手，组数等于 `plan.turns`。服务端比较少手与综合方案，优先保住能够连续领出的收官路线。只有 `exact: true` 才表示已证明手数最少。`remaining` 则把这两个字段和各项评估数值一起放在返回对象的顶层。三带二之后若可另组同花顺，`available_flush` 会给出具体的五张牌，与当前分组共用实体牌，不重复计数。

教练只依据你当时的手牌和 `index` 之前的公开记录给出建议。各家余牌数由已出牌推算。建议按牌理排序，不估算胜率或 EV。请在下一副开始前读取复盘。

决策记录的 `pins` 保存能独立出牌的锁定组和声明。出牌动过的组会解除锁定，其他组保留原牌和牌型。重练新走法时，将完整保留的组放入 `remaining` 的 `locked` 和 `declarations`。`cards` 只传未锁定的余牌，`counts` 包含全部余牌。返回的分组覆盖全部余牌。

## 行动计时

`seconds` 限制真人每次行动的时间，进贡和还贡也分别计时。0 表示不限时，也可选 5 到 180 之间的整数秒。单人局默认不限时，好友房默认 30 秒，开局后锁定。

每份状态都含 `seconds`、`paused`、已用毫秒数 `elapsed_ms`、本次总时长 `turn_ms` 与剩余毫秒数 `remaining_ms`。等待开局、结算和真人不限时时，后两项为空。轮到 AI 时显示本次 AI 行动的等待时间。客户端可根据快照用单调时钟显示倒计时。即使 `seq` 一样，也可用新快照校准时间。

服务端负责计时，断开连接后继续走时。超时优先过牌，必须领出或交换时由服务端代选合法牌，玩家保留座位。对应的公开事件及个人复盘记录会带上 `timeout: true`。双贡和双还仍在两人都选完后一起亮牌。

单人局暂停时，真人及 AI 的计时都冻结，继续后才可出牌或请求提示。不限时改为限时时立即开始计时。调整已有时限会保留本次已用时间。若新时限已耗尽，服务端拒绝该次设置。

## 实时更新和错误处理

连接 `ws://127.0.0.1:8877/ws`，五秒内用一条文本消息发送包含 `code` 和 `token` 的 JSON 对象，房间码保持服务端返回的大小写。连接会推送本座位的完整状态。操作命令继续使用 HTTP。浏览器客户端应使用与牌桌相同的来源。

遇到 **409**，重新调用 `state`，按新局面决定下一步。牌局命令不合法时返回 **400**，原因在 `error` 字段。房间保存在内存中，重启后清空。六小时没有状态变化的房间可能被清理。
