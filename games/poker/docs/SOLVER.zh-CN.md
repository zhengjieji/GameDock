# 双人翻后求解器

[English](SOLVER.md) · 简体中文

PokerLab 根据双方的带权范围、有效筹码和指定的下注尺度，求解双人牌局。从翻牌或转牌开始求解时，会计算所有合法的后续发牌。默认在 CPU 上运行 CFR+，将 `algorithm` 设为 `"dcfr"` 可切换到折扣式 CFR。

## 常规桌抽水

在「双人牌局」中点击「无抽水」，设置抽水比例和每手上限。以抽水 5%、封顶 10 筹码为例，在请求中加入 `"rake_bps": 500, "rake_cap": 10`，计算后端选择 `cpu` 或 `auto`。不填这两项时默认无抽水。

先退还无人跟注的筹码，再对结算底池抽水一次，向下取整后按上限封顶。底池 100，下注 100，对手弃牌时净赢 95。对手跟注时底池为 300，抽水为 10。平局时求解器平均分配扣除抽水后的底池，可以出现半枚筹码。实际牌桌按座次分配零头。

有抽水时，双方起点 EV 与平均抽水 `expected_rake` 之和等于初始底池，允许浮点误差。不同打法可能产生不同的抽水，零和博弈的收敛保证不再适用。可用 `gap` 查看双方分别改用最佳回应能增加多少收益。

## 编辑手牌范围

[打开范围编辑器](http://127.0.0.1:8787/lab)，选好公共牌和要编辑的一方。设定权重，拖过矩阵中的多个格子即可批量修改。选「查看」可以检查各花色组合。按 Ctrl+Z 或 ⌘Z 撤销整次拖动。

展开「范围文本」，试着输入 `QQ+ A5s-A2s:50% AK AsKd:0.25`。这会选中 QQ、KK、AA，权重各为 50% 的 A5s 至 A2s，以及所有 AK 组合。最后一项将 A♠ K♦ 的权重改为 25%。重复指定时以后一次为准。求解会自动排除与公共牌冲突的组合。

![范围编辑器中的公共牌、下注尺度和手牌权重](media/ranges.png)

## 应该多频繁地诈唬？

河牌面为 A♣ A♥ K♣ K♦ 2♦。先手方（OOP）有一半机会拿到四条 A，另一半机会拿到 3♣ 4♣。后手方（IP）始终持有四条 K。底池有 100 枚筹码，双方各剩 100 枚，下注即全下。

先[启动服务器](API-QUICKSTART.zh-CN.md)并[查看 Node.js 客户端指南](../sdk/README.zh-CN.md)，再在 Node.js 24 的交互环境运行以下示例。

```js
const { Client } = require('./sdk/client.cjs')
const client = new Client()
const job = await client.submit({
  board: ['Ac','Ah','Kc','Kd','2d'],
  oop: ['AsAd','3c4c'], ip: ['KsKh'],
  pot: 100, stack: 100, bets: [100],
  iterations: 2000, save_checkpoint: true
})
const { result } = await client.wait(job)
console.log(result.oop_ev, result.gap)
const root = result.nodes[0]
for (const hand of root.combos) {
  root.actions.forEach((a, i) =>
    console.log(hand.combo, a.label, hand.strategy[i], hand.action_ev[i]))
}
```

## 读懂结果

OOP 拿到四条 A 时几乎总是全下，拿到 3♣ 4♣ 时约有一半的概率全下。因此，每三次全下中约有一次是诈唬。IP 跟注 100 枚筹码就能争夺最终 300 枚筹码的底池，此时跟注和弃牌的期望收益几乎相同。对两种手牌取平均，OOP 的期望收益约为 **75 枚筹码**。

- 每手牌的 `strategy` 和 `action_ev` 都与 `actions` 的顺序一一对应，分别给出行动概率和从求解起点计算的期望收益（EV），单位为筹码。
- 假设对手维持原策略，计算自己改用最佳回应能增加多少收益。把双方各自能增加的收益相加，就得到 `gap`。本例迭代 2,000 轮后约为 **0.033 枚筹码**。这个数值反映给定下注树内的收敛程度。
- 试试把 `bets` 改为 `[50, 100]`，让玩家可以下半池或满池。也可以用 `{"combo": "3c4c", "weight": 0.5}` 调整手牌的相对权重，未指定时权重为 1。

复盘某一步时，先用 `action_ev` 比较按存档策略继续打时各行动的 EV。想知道后续也改用最佳回应能多赚多少，可在 `flop_quality`、`turn_quality` 或 `river_quality` 中查找同一节点、同一手牌。每行依次列出手牌、己方走到这一步的概率，以及各行动之后采用最佳回应的 EV。对手仍按存档策略行动。

河牌前全压时，每对合法底牌在转牌有 44 种河牌，在翻牌有 45 × 44 种有序发牌结果。双方组合数的乘积不超过 8,192 时，CPU 求解器会缓存各对底牌的胜负次数之差，每轮再按最新到达概率加权。范围更宽时沿用河牌的排序扫描。

## 双人全压或弃牌

练习向 `POST /api/study/hu_jam` 发送 `refine: true`。完成 CFR+ 迭代后，求解器尝试调整每方最多 8 类混合手牌的频率，让双方使用混合策略的各项行动 EV 相等。再对两方各 169 类手牌复核最佳回应。只有当双方可额外获得的总收益下降，且复核值不超过 10⁻¹² BB 时，才返回 `refined: true`。其余情况保留 CFR+ 平均策略。接口默认直接返回 CFR+ 平均策略。这个模型无抽水，小盲只能全压或弃牌，大盲只能跟注或弃牌。

如果某手牌与对手的所有组合都冲突，该行的抵达概率 `reach` 为零，EV 为空。训练和推荐行动时应跳过这一行。其余组合保留相对权重，双方至少需要一组合法配对。

多人全下且已知各家底牌时，`POST /api/study/showdown` 可计算 2 至 9 个座位的分池收益，包括边池。多人决策复盘采用模拟估算，均衡求解器适用于双人牌局。

## 保存检查点并续算

上面的示例启用了检查点，服务器重启后仍可从本地文件恢复训练进度。在同一个 Node.js 会话中继续运行以下代码。每次保存请使用新的文件名。

```js
const fs = require('node:fs')
fs.writeFileSync('river.rrcp', await client.checkpoint(job), { flag: 'wx' })
const resumed = await client.resumeCheckpoint(fs.readFileSync('river.rrcp'), 4000)
const updated = await client.wait(resumed.id)
console.log(updated.result.iterations, updated.result.gap)
```

这里的目标是**总共迭代 4,000 轮**，因此会再算 2,000 轮。如果服务器还保留着已完成的任务，直接调用 `client.resumeJob(job, 4000)` 即可获取新任务，无需传输文件。请在关闭服务器前下载检查点。文件包含双方的范围和训练所得的策略。

## 复现测量结果

在 PokerLab 目录运行以下命令。[河牌测试](../crates/postflop-solver/tests/river_oracle.rs) 用手工列出的 4 × 5 收益表独立计算所有行动和最佳回应的 EV。底池为 100 时，第一轮的差距为 46.609 枚筹码。迭代 2,000 轮后，CFR+ 降至 0.00086，DCFR 降至 0.00157。[翻牌测试](../crates/postflop-solver/src/tests/showdown.rs) 对每组合法配对枚举 1,980 种有序的转牌和河牌，核对双方的加权收益。

```sh
cargo test --release --locked -p postflop-solver --test river_oracle -- --nocapture
cargo test --release --locked -p postflop-solver --lib tests::showdown
cargo run --release --locked -p postflop-solver --example solve_time
```

[计时示例](../crates/postflop-solver/examples/solve_time.rs) 使用 CPU 单线程和 DCFR，计时涵盖完整求解，只导出根节点。预先算出河牌上每手牌能赢和会输的组合区间，可以避免反复比较牌力。下列输入在两个版本中得到的 OOP EV 和 `gap` 完全一致。

| 起始街 | 每方组合数 | 迭代轮数 | [1017804](https://github.com/zhengjieji/PokerLab/commit/101780463adf03bdbe087bb483087fd458df48ec) | 缓存牌力区间后 |
| --- | ---: | ---: | ---: | ---: |
| 翻牌 | 8 | 15 | 174.45 ms | 152.51 ms |
| 转牌 | 80 | 100 | 155.21 ms | 123.10 ms |
| 河牌 | 40 | 6,000 | 154.40 ms | 133.37 ms |
| 河牌 | 1,081 | 500 | 361.75 ms | 305.27 ms |

测试环境为 Intel Core i9-14900K、Windows x64 和 Rust 1.87 GNU。将同一个计时示例复制到旧版源码目录，两个版本交替运行，各取 9 次的中位数。耗时随下注树和硬件而异，不含编译、HTTP 和界面渲染。

## 开发参考

- [Rust 接口](../crates/postflop-solver/src/lib.rs) · 将 `serde_json::Value` 传给 `postflop_solver::solve(&input)`，省略服务端选项 `save_checkpoint`。需要直接访问训练状态时可调用 `solve_with_checkpoint`。
- [HTTP 接口定义](../apps/arena-server/openapi.json) · 对于规模较大的下注树，可先通过 `POST /api/jobs/estimate` 估算资源需求，再向 `POST /api/jobs` 提交任务。
