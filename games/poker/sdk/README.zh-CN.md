# PokerLab 客户端

[English](README.md) · 简体中文

使用 Node.js 24 连接本机 PokerLab。客户端只使用 Node 内置模块。在 `games/poker` 目录启动服务器后，打开另一个终端运行示例。

```sh
node sdk/examples/seat_bot.cjs
```

[示例程序](examples/seat_bot.cjs)通过 WebSocket 接收座位信息，与电脑玩家对战一手。在 [table.json](examples/table.json) 中调整盲注和买入。要比较不同起手牌的胜率，可以在 Node.js 交互环境中运行下面的示例。

```js
const { Client } = require('./sdk/client.cjs')
const client = new Client()
const ranges = require('./sdk/examples/range-equity.json')
console.log(await client.study('range-equity', ranges))
```

`client.ticket()` 只供本人重连使用。不要在日志或分享的牌谱中写入座位凭据。使用 `client.suggest()` 计算建议，使用 `client.apply()` 提交同一决策。`client.wait()` 返回任务状态。只有 `done` 包含求解结果。

[求解与检查点](../docs/SOLVER.zh-CN.md) · [复盘和导入](REPLAY.zh-CN.md) · [API](../docs/API-QUICKSTART.zh-CN.md)
