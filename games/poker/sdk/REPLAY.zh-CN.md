# 牌局复盘

[English](REPLAY.md) · 简体中文

在 PokerLab 目录中用 Node.js 24 运行示例。调用复盘接口前，请先在本机 8787 端口启动 PokerLab。

## 分析一次决策

使用回放界面显示的帧号，从 1 开始。下面的示例中，大盲位在河牌下注 20，同时比较下注 17 和 23 的结果。

```js
const {Client} = require('./sdk/client.cjs');
const {prepareReplay} = require('./sdk/replay.cjs');
const doc = require('./docs/examples/BB-replay.json');
const packet = prepareReplay(doc, 12, {
  include_to: [17, 23], seed: 42, max_samples: 64, budget_ms: 1500
});
console.log(packet.original, packet.request.include_to);
new Client().review(packet.request).then(result => console.table(result.actions));
```

`prepareReplay` 在本地核对筹码和行动顺序。发送给服务器的 `request` 包含自己的底牌、当时的公共牌和之前的行动。原行动和是否假设零抽水的标记保留在本地。翻牌前可用 `adaptive` 开启训练，并用 `training_seed` 指定训练种子。翻牌后可用 `response_check` 比较不同跟注门槛。行动解释 `explain` 和下注尺度搜索 `optimize_sizes` 可以分别开启。

## 导入已结束的牌局

```js
const {fromPhh, fromStars} = require('./sdk/history.cjs');
const {readFileSync} = require('node:fs');
const phh = fromPhh(readFileSync('hand.phh', 'utf8'), {hero: 1, scale: 1});
const cash = fromStars(readFileSync('hand.txt', 'utf8'), {scale: 100});
```

支持带结算摘要的英文 PokerStars 无限注现金局，以及采用统一前注、两个盲注的扁平 PHH NT 文件。每次导入一手，PHH 摊牌时需提供结束筹码。玩家序号从 0 开始，省略时以旁观者视角回放。`scale` 必须让每笔金额换算为整数筹码。导入后的玩家名称统一匿名化。逐步决策分析需要 PokerLab 原生回放中的结构化事件和合法行动。

## Open Poker

[openpoker.cjs](openpoker.cjs) 中的 `new Bridge({buyIn: 2000})` 每次处理一条已解码的消息。等待 `bridge.receive(event)` 返回回复或 `null`。默认策略过牌或弃牌。可选的 `equityPolicy()` 在本地估算对随机手牌的胜率。连接公开虚拟筹码联赛需要显式调用 `publicLeague({optIn: true})` 并配置 `OPENPOKER_API_KEY`。测试仅使用模拟消息和本地估算服务。
