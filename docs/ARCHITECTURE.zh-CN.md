# PokerLab 的工作方式

[English](ARCHITECTURE.md) · 简体中文 · [PokerLab](../README.zh-CN.md)

一个 Rust 进程负责提供网页、管理牌桌和运行分析任务。浏览器和 [Python 客户端](../sdk/README.zh-CN.md)使用同一套 [HTTP 和 WebSocket API](API-QUICKSTART.zh-CN.md)。网页资源在编译时嵌入程序，修改界面后重新编译服务端即可。

## 从下注到下一次决策

1. 客户端提交行动，同时携带座位令牌和最近一次收到的牌桌序列号。
2. [服务端](../apps/arena-server/src/main.rs)核对座位和序列号。[arena-core](../crates/arena-core/src/lib.rs) 检查下注规则、记录每位玩家的投入，并以整数筹码结算各个底池。
3. 服务端通过 WebSocket 为每个座位单独发送可见信息。提交的序列号过期时，客户端需要先刷新牌局状态。
4. [arena-bots](../crates/arena-bots/src/lib.rs) 根据当前座位能看到的信息决定行动。想试自己的策略，可以从[机器人示例](../sdk/examples/seat_bot.py)开始。

默认情况下，房间保存在内存中。[私桌部署](../deploy/README.zh-CN.md)支持独立账号和加密房间快照。每个状态目录只允许一个服务进程写入。主机掌握完整牌堆，玩家需要信任主机管理者。

## 策略分析

| 组件 | 职责 |
| --- | --- |
| [postflop-solver](../crates/postflop-solver/src/lib.rs) | 双人翻后博弈树、加权范围、CFR+ 和 DCFR、最佳回应、检查点续算 |
| [river-solver](../crates/river-solver/src/lib.rs) | 单一下注尺寸的简化河牌模型 |
| [strategy-engine](../crates/strategy-engine/src/lib.rs) | 翻前策略、权益、锦标赛奖金期望和模拟对战 |
| [网页客户端](../apps/web) | 牌桌动画、牌谱回放、范围矩阵和练习点评 |

提交[翻后求解](SOLVER.zh-CN.md)后，服务端将任务排入队列，返回任务 ID。客户端可以按节点读取结果，查询某一手牌，或保存检查点。内置题库已经包含翻牌决策，第一次练习时无需另行求解。

开发时可以查看[内置题库](../apps/arena-server/src/jobs/practice/pack)、[示例输入](examples/)和[回归测试数据](benchmarks/)。运行 `python tests/pack_flops.py --offline` 即可核验内置翻牌数据。
