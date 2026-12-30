# GameDock

[English](README.md) · 简体中文

GameDock 是可以自己部署的多人游戏大厅。登录后可以按游戏、房间号或房主昵称找桌，也可以自己开房，邀请好友以游客身份加入。换设备登录后可以回到原来的座位，也可以在个人战绩里复盘。

| 游戏 | 人数 | 玩法 |
| --- | --- | --- |
| [掼蛋](games/guandan/README.zh-CN.md) | 4 | 组队对战、一键理牌、AI 托管、四家复盘 |
| [德州扑克](games/poker/README.zh-CN.md) | 2–9 | 无限注德州、锦标赛、牌局复盘、训练和范围分析 |
| [斗地主](games/cards/README.zh-CN.md) | 3 | 叫分、农民配合、电脑对局、逐步回放 |
| [十三水](games/cards/README.zh-CN.md) | 2–4 | 手动和自动摆牌、特殊牌型、打枪、逐家计分 |

## 快速开始

按[大厅部署指南](platform/README.zh-CN.md)在 Windows、macOS 或 Linux 上运行四款游戏。斗地主和十三水随 Rust 网关一起启动。掼蛋和德州各有独立的 Rust 服务，也可以单独运行。

站点管理员可以查看当前房间、管理账号和调整资源配额。默认值见[管理与恢复](platform/README.zh-CN.md#管理与恢复)。

## 开发

大厅从[游戏目录](platform/catalog.json)加载入口。按[接入指南](platform/EXTENDING.zh-CN.md)设置封面、声明支持的功能并连接游戏服务。斗地主和十三水共用[规则库](games/cards)，随网关发布。

提交前请运行[平台测试](platform/README.zh-CN.md#测试)和受影响游戏的测试。

## 许可证

GameDock 及各款游戏采用 [MIT 许可证](LICENSE)。
