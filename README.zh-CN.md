# GuanDanLab

[English](README.md) · 简体中文

一张四人掼蛋牌桌。和三个 AI 从 2 打到过 A，或邀请朋友一起玩。可以手动组牌、比较理牌方案，打完后回到每次出牌时的局面重新练习。

![掼蛋牌桌](docs/table.png)

## 开始游戏

解压对应系统的程序，运行 `guandanlab`，Windows 上运行 `guandanlab.exe`。在浏览器打开 [127.0.0.1:8877](http://127.0.0.1:8877/)，对局期间保持程序运行。

从源码运行需要 Rust 1.87 或更新版本。在仓库根目录执行以下命令。

```sh
cargo run --release --locked
```

- **牌桌**　第一副由你领出。点选、滑选，或点牌组名称整组选取。单人对战时可以点「提示」查看建议和理由。
- **一键理牌**　可选综合、少手、保炸。选牌后点「组牌」锁定组合，再整理余牌。点锁标记解锁。打牌时可以拆组。
- **理牌练习**　随机发牌、自选手牌，或试试 12 张余牌的配牌例题。只有搜索证明了最少手数，才显示「最少」。锁组时只比较保留这些组的方案。
- **复盘**　打完一副后查看自己每一步的选择，隐藏答案重新练习。教练只依据当时的手牌与公开信息给出牌理建议，首版不估算胜率或 EV。

## 邀请好友

在可信局域网运行 `guandanlab --bind 0.0.0.0:8877`，通过电脑的局域网地址打开牌桌。点「好友房」创建房间，复制邀请链接，或将同一服务器地址和房间号告诉朋友。开局前可选座，空位由 AI 补齐。

首版使用明文 HTTP，适合本机或可信局域网。牌局保存在服务器内存中，刷新原标签页可以恢复座位。关闭标签页前请先点「离开牌桌」，让 AI 接替。服务重启后对局清空。单人复盘保存在浏览器，好友房复盘只保留在当前标签页。

## 开发

[牌桌规则](docs/RULES.zh-CN.md) · [HTTP 与 WebSocket 接口](docs/API.zh-CN.md) · [参与开发](https://github.com/zhengjieji/GuanDanLab/blob/main/CONTRIBUTING.md)

Rust 库负责规则、出牌生成、理牌搜索和 AI。网页资源从 `web/` 编译进程序，修改界面后需要重新构建。

```sh
cargo test --release --locked
cargo build --release --locked
python tests/session.py target/release/guandanlab
```

Windows 可执行文件带 `.exe` 后缀。CI 在 Windows、Linux、Apple 芯片和 Intel Mac 上运行原生测试并打包，Linux 还会用 Chromium 完成整副牌的交互验收。

[MIT 许可证](LICENSE)
