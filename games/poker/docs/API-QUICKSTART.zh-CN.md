# PokerLab API 快速入门

[English](API-QUICKSTART.md) · 简体中文

PokerLab 通过 HTTP 接收分析请求和牌桌指令，通过 WebSocket 实时推送当前座位可见的牌局信息。

## 启动本地服务器

使用 Rust 1.87 或更高版本，在 PokerLab 目录运行以下命令。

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

如果想比较不同下注的收益，请看 [Node.js 求解示例](../sdk/README.zh-CN.md)。

## 连接牌桌

在 Node.js 24 交互环境中创建一张有一个 AI 对手的牌桌，打印玩家名单后离桌。

```js
const { Client } = require('./sdk/client.cjs')
const client = new Client()
await client.create(require('./sdk/examples/table.json'))
const view = await client.state()
console.log(view.players.map(player => player.name))
await client.command(view.seq, 'leave')
```

每条指令都要带上最新的牌桌版本号（`seq`）。如果服务器返回 HTTP 409，先刷新牌桌状态，再确认当前还能采取哪些行动。

要接收实时更新，连接 `ws://127.0.0.1:8787/api/ws`，在第一条文本消息中发送包含 `room` 和 `token` 的 JSON 对象。此后每条消息都是当前座位的完整快照。[示例程序](../sdk/examples/seat_bot.cjs)展示了如何通过这个接口打一手牌。

如果服务器启用了账号，先向 `POST /api/auth/session` 提交登录请求。将返回的会话令牌放入 HTTP 请求头 `X-Session`，连接 WebSocket 时在首条消息中加入 `session` 字段。远程连接请使用 HTTPS 和 WSS，妥善保管会话令牌与座位令牌。

## GameDock 房间可见性

GameDock 网页创建好友房时默认发送 `solo: false, listed: true`。省略 `listed` 时，房间不会出现在大厅。单人局始终隐藏。房主的座位状态包含 `listed` 时，可在开局前或常规桌两手之间发送 `{"action":"set_listing","seq":12,"listed":false}` 关闭公开。请将 `12` 换成最新的 `seq`。

从大厅加入时，在请求的 `listing` 字段中传入房间实例 ID。若房间已关闭或不再公开，请返回大厅重新选择。通过邀请链接或手动输入房间号加入时，省略 `listing`。

## 预选行动

等待他人行动时，`hand.pre_action.call_add` 表示跟注还需投入的筹码，最多为本人剩余筹码。金额为零时，只有 `hand.pre_action.check` 为真才可预选过牌。如果为假，说明本街已经行动过，此时只能预选遇下注或加注弃牌。

预选保存在客户端。轮到自己时，先用 `hand.legal` 核对手牌、下注轮次和金额，再带上最新的 `seq` 提交普通行动。断线或换街时清空预选，金额变化时取消预选跟注，全压跟注时请本人确认。

## 自动发牌

用 `start` 发第一手。两手之间服务端会返回 `next_hand.deadline_ms`，表示下一手的 Unix 毫秒时间戳。客户端显示倒计时并等待新状态即可，10 秒后服务端自动发牌，无需房主操作。时间戳为 null 表示已暂停或暂不满足发牌条件。当 `next_hand.can_pause` 为真时，可带上当前 `seq` 提交 `pause_next` 或 `resume_next`。恢复后重新倒计时 10 秒。

## 常规桌补码

补码目标是补充后的总筹码，范围为 `top_up.min` 到 `top_up.max`。最低值为 `null` 表示已达上限。手间可用 `rebuy` 立即补码，`buy_in` 填目标总额。牌局进行中可以预约本手结算时补一次。假设已入座且目标 800 在允许范围内，可运行下面的代码。

```js
const live = await client.state()
const reserved = await client.command(live.seq, 'reserve_rebuy', {
  buy_in: 800,
  rebuy_revision: live.top_up.revision
})
console.log(reserved.top_up.pending)
```

用最新状态重新提交即可修改目标，传 `buy_in: 0` 可取消已有预约。每次操作都会增加本人座位的 `top_up.revision`，牌桌的 `seq` 保持不变。收到同席且 `seq` 相同的快照时，忽略预约版本较旧的快照。

结算时只补差额。补码后的余额见 `players[me].stack`。计算本手盈亏时，找到 `roster_index` 等于 `me` 的本手座位下标 `i`，再用 `hand.payouts[i] - hand.seats[i].paid`。

[OpenAPI 规范](../apps/arena-server/openapi.json) · [本地接口定义](http://127.0.0.1:8787/api/openapi.json) · [Node.js SDK](../sdk/README.zh-CN.md)
