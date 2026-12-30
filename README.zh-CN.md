# GameDock

[English](README.md) · 简体中文

GameDock 是可以自己部署的多人游戏大厅。登录后可以创建好友房、发送邀请链接，也可以换设备回到原来的座位。好友打开链接后可以登录或以游客身份加入。打开个人战绩即可从自己的视角复盘。

| 游戏 | 人数 | 玩法 |
| --- | --- | --- |
| [掼蛋](games/guandan/README.zh-CN.md) | 4 | 组队对战、一键理牌、AI 托管、四家复盘 |
| [德州扑克](games/poker/README.zh-CN.md) | 2–9 | 无限注德州、锦标赛、牌局复盘、训练和范围分析 |

## 快速开始

网关和两款游戏的服务端均为 Rust 原生程序。按[大厅部署指南](platform/README.zh-CN.md)启用统一登录。两款游戏也可以单独运行在 Windows、macOS 和 Linux 上。

站点管理员可以查看当前房间、管理账号和调整资源配额。默认值见[管理与恢复](platform/README.zh-CN.md#管理与恢复)。

## 开发

大厅从[游戏目录](platform/catalog.json)加载入口。按[接入指南](platform/EXTENDING.zh-CN.md)设置封面、声明支持的功能并连接游戏服务。各游戏单独构建、测试和发布。

提交前请运行[平台测试](platform/README.zh-CN.md#测试)和受影响游戏的测试。

## 许可证

GameDock、PokerLab 与 GuanDanLab 均采用 [MIT 许可证](LICENSE)。
