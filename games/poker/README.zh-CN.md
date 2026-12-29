# PokerLab

[English](README.md) · 简体中文

在 PokerLab 里，你可以和朋友或 AI 打一局无限注德州扑克，回放整手牌，再挑出最难决定的一步练习。程序在本机运行，包含 Rust 服务端、浏览器界面和 Python SDK。牌桌使用虚拟筹码。

[快速开始](#快速开始) · [练一手牌](docs/PRACTICE.zh-CN.md) · [求解器](docs/SOLVER.zh-CN.md) · [API](docs/API-QUICKSTART.zh-CN.md) · [Python SDK](sdk/README.zh-CN.md)

![PokerLab 三人桌上的下注、全压、主池和边池结算](docs/media/table.gif)

## 快速开始

在 Windows、macOS 或 Linux 上安装 [Rust](https://rustup.rs/) 1.87 或更高版本。

```sh
git clone https://github.com/zhengjieji/PokerLab.git
cd PokerLab
cargo run --release --locked -p pokerlab
```

打开 [localhost:8787](http://127.0.0.1:8787/)。网页使用简体中文。选择「人机对战」，设好盲注和买入，点击「开始对战」。买入可按筹码或大盲数（BB）填写。

在牌桌上点 **BB**，就能按大盲输入下注金额。比如盲注为 7/13 时，加注到 2.25 BB 会四舍五入到 29 筹码。确认前可以看到实际金额，切换单位时总额不变。

点击牌桌右上角的键盘图标，可启用或自定义快捷键。默认用 **F** 选择弃牌，**C** 选择过牌或跟注，**R** 选择下注或加注，**1–4** 选择预设金额。按 **Enter** 确认，按 **Esc** 取消。全压需要再次确认。

也可以在项目根目录运行 `docker compose up --build`。两种方式默认都只监听本机地址。想邀请朋友一起玩，请看[私桌部署指南](deploy/README.zh-CN.md)。

如需与掼蛋共用账号，可部署[游戏大厅](https://github.com/zhengjieji/GameDock/blob/main/platform/README.zh-CN.md)，支持邀请码注册、访客链接和换设备回座。

## 试试这些功能

| 入口 | 可以做什么 |
| --- | --- |
| [牌桌](http://127.0.0.1:8787/) | 开一桌 2–9 人的牌局，邀请朋友、添加 AI，自定义常用下注额。 |
| [整手复盘](http://127.0.0.1:8787/#hand-review) | 回放四人底池，逐步比较行动 EV，挑出值得重练的决策。 |
| [决策练习](http://127.0.0.1:8787/practice#flops) | 从 120 个内置翻牌局面中选题，先选行动或分配频率，再对照策略频率和期望值（EV）。 |
| [范围分析](http://127.0.0.1:8787/lab#ranges) | 在 J♠ 8♥ 4♣ 上比较双方范围。点击 13×13 矩阵中的一手牌，查看不同花色组合的打法。 |

翻后求解器按你设定的双方范围和下注尺寸，计算双人、无抽水局面的策略。多人复盘用模拟估算收益，并显示估计误差。详见[如何看懂练习结果](docs/PRACTICE.zh-CN.md)。

## 开发与集成

通过 [HTTP 和 WebSocket API](docs/API-QUICKSTART.zh-CN.md) 或 [Python SDK](sdk/README.zh-CN.md)，你可以提交求解任务，也可以让自己写的机器人入座。保持服务端运行，在另一个终端用 Python 3.11 或更高版本试打一手。

```sh
python -m pip install ./sdk
python sdk/examples/seat_bot.py
```

[项目架构](docs/ARCHITECTURE.zh-CN.md) · [参与贡献](CONTRIBUTING.zh-CN.md) · [报告安全问题](SECURITY.zh-CN.md) · [MIT 许可证](LICENSE)
