# 游戏大厅

[English](README.md) · 简体中文

大厅和四款游戏共用一个账号。注册玩家可以建房，朋友打开邀请链接后可以登录，也可以选择「游客加入」。

## 查找房间

登录后点「房间」，可以回到自己的牌桌，也可以按房间号、房主昵称或游戏查找其他牌桌。点「加入」后，掼蛋选座，德州确认买入。

新建好友房默认公开。房主可以在建房时或房间内关闭「在大厅公开」。关闭后，注册玩家仍可凭房间号加入，游客需使用邀请链接。单人局不出现在列表里。

## 账号与导航

点右上角昵称或头像可以修改昵称和密码。登录账号保持不变。新昵称从下一次入座起生效，已入座的牌局保留原桌名。

点左上角 **GameDock** 返回游戏列表。要释放座位，请在游戏内选择离开房间。游客可以返回受邀房间或退出登录。在同一标签页关闭个人回放后，战绩页会恢复之前的游戏和对局筛选。

## 邀请好友

- **注册账号**　站点管理员在大厅点「邀请码」生成注册码。每个码只能使用一次，24 小时有效，使用前可以撤销。
- **邀请入房**　在掼蛋点「复制邀请」，在德州点「邀请好友」。好友打开链接后可以选「账号登录」或「游客加入」。游客无需注册或填写邀请码，可修改默认昵称。掼蛋选座后入房，德州确认买入后入座。链接两小时有效，邀请人仍在房内且房间开放时才能加入。
- **重新入座**　用原浏览器重新打开游戏。注册玩家可以换设备登录，确认接管后旧设备停止接收牌局更新。同一浏览器配置下的多个标签共用登录状态。账号登录保持 24 小时，游客保持 6 小时。

## 房间规则

| 发生什么 | 怎样处理 |
| --- | --- |
| 15 秒未收到心跳 | 显示离线，仍保留座位。关掉页面不会立即退房。 |
| 房主连续失联 60 秒 | 在场玩家接任。原房主回座后，管理权限仍归接任者。 |
| 玩家失联 5 分钟 | 释放座位。德州先完成当前手牌，进行中的锦标赛和掼蛋可由电脑接替。 |
| 所有人掉线 | 多人房间从最后一次联系算起最多保留 5 分钟。最后一名真人主动离开时立即关闭。 |
| 首局开始前 30 分钟无人操作 | 关闭等待房。掼蛋房主可在收到提醒后续时。掼蛋单人模式连续 6 小时无活动才回收。 |
| 房主移除玩家 | 该身份不能重回本房，旧邀请链接失效。掼蛋在等待和两副牌之间可操作，德州常规桌在两手之间可操作，锦标赛限开赛前。 |

游客身份依赖浏览器数据。同一个人换浏览器并得到新链接后可能以新游客身份加入。请只把新链接分享给信任的人。

上述时间是本项目的默认值。[Photon](https://doc.photonengine.com/realtime/v5/troubleshooting/faq) 分开处理座位重入和空房保留，[Unity](https://docs.unity.com/en-us/mps-sdk/config-options) 分开配置房主移交与离线移除，[Discord](https://support.discord.com/hc/en-us/articles/208866998-Invites-101) 提供邀请过期和撤销机制。

## 自行部署

使用 Rust 1.87 或更高版本构建。每个数据库运行一个网关进程。私有目录放在仓库之外，仅授权服务账号读写。在 GameDock 根目录执行以下命令。

首次安装时运行 `init`。升级现有站点时，先备份数据库，跳过 `init`，沿用原来的 `accounts.db`、`gateway.key` 和游戏存档。新网关直接读取原有的账号、会话、邀请码和回放。

```sh
cargo build --release --locked --manifest-path platform/Cargo.toml
cargo build --release --locked --manifest-path games/guandan/Cargo.toml
cargo build --release --locked --manifest-path games/poker/Cargo.toml -p pokerlab
platform/target/release/gamedock init --private /srv/games/private
```

分别启动掼蛋和德州服务。斗地主和十三水随网关启动。将 `GUANDANLAB_PLATFORM_KEY_FILE` 和 `POKERLAB_PLATFORM_KEY_FILE` 设为生成的 `gateway.key` 绝对路径。掼蛋和德州分别监听本机回环地址的 8892 和 8891 端口。德州存档密钥与网关密钥分开保存。

```sh
platform/target/release/gamedock --private /srv/games/private --domain games.example.org
```

将主域及其 `gd`、`poker`、`ddz`、`sss` 子域的 HTTPS 和 WebSocket 请求转发到 127.0.0.1:8894，保留 Host 和 Origin。会话 Cookie 覆盖该域名，只在所有子域均可信时启用。只接受可信代理提供的客户端地址，禁止从外网直连游戏后端。

账号与邀请保存在 SQLite，实时对局由各游戏服务维护。要在掼蛋服务重启后恢复对局，请用 `GUANDANLAB_STATE` 指定专用 SQLite 文件，并用 `GUANDANLAB_STATE_KEY_FILE` 指定独立密钥文件。将 32 个随机字节写成 64 位十六进制文本。未配置时，掼蛋仅在内存中保存牌局。详见[房间存储](../games/guandan/docs/API.zh-CN.md#房间存储)。德州需另外配置持久化存档才能在重启后恢复。数据库、日志文件和备份均应妥善保管。登录与连接管理参见 OWASP 的[会话管理](https://cheatsheetseries.owasp.org/cheatsheets/Session_Management_Cheat_Sheet.html)与 [WebSocket 登出处理](https://cheatsheetseries.owasp.org/cheatsheets/WebSocket_Security_Cheat_Sheet.html)。

## 管理与恢复

房间列表在前台每 8 秒刷新一次。升级时先开启维护模式、暂停新求解任务，等房间和求解任务都清零后再切换。备份私有数据，使用同一提交构建网关和游戏。

游戏页面会检测前端版本变化。玩家可在游戏大厅或两局之间点「更新并继续」。同一标签页对每个版本只提示一次，选「稍后」可在游戏大厅的账号菜单里重新打开。掼蛋房间有更新投票时，优先使用房间投票。

以 `owner` 登录后点「管理」。全站默认开放 32 个真人座位、8 间房和 16 个电脑席位，电脑席位计入托管。每人同时可以主持一间房。调低配额只限制新增席位，掉线后的自动接替可能暂时超出电脑配额。维护期间保留现有玩家的重连权限。

德州的求解任务一次运行一个，管理员可以单独暂停新任务。可用内存或磁盘空间不足，或整机 CPU 使用率连续 30 秒超过 75% 时，暂停创建房间和启动新的求解任务（`503 server_busy`）。管理页会显示原因。已有房间仍可添加电脑玩家、开启托管，超出全站电脑席位上限时才会收到 `429 bots_full`。重复开启托管不会多占席位。

在 Windows 上向 [Limit-GameDock.ps1](Limit-GameDock.ps1) 传入三个正在运行的服务进程对象，可将合计提交内存限制为 8 GiB，CPU 时间限制为 6 个逻辑核的份额。加上 `-VerifyOnly` 可只读复核。

网关单次上传上限为 64 MiB。超过 1 MiB 或未声明大小的请求最多同时上传两个。上传名额用完时，玩家仍可正常操作牌桌。

关闭房间、撤销房间邀请、强制下线和停用账号均需填写原因。所有管理变更都记录在操作记录中。管理员没有查看他人回放的特权。玩家可按游戏和对手类型筛选个人战绩、导出单局结果或打开自己的回放。回放保留 30 天，压缩数据总量超过 2 GiB 时优先清理旧回放，保留战绩摘要。

运行 `gamedock backup-table PRIVATE/ddz.db BACKUP/ddz.db` 在线备份斗地主。将文件名改成 `sss.db` 可备份十三水。每次生成的 SQLite 文件包含加密的对局和待同步战绩。请单独保管对应的 `.db.key`。恢复时先停止网关，把快照和原密钥放入新的私有目录，避免混入旧的数据库日志。

开启存储后，掼蛋的战绩和房间状态会在同一事务里保存。请保留 `GUANDANLAB_RESULTS_DIR` 配置，直到早期的战绩文件全部同步完成。德州使用加密房间存档。网关写入战绩和各玩家的回放后才向游戏服务确认。用 `platform/target/release/gamedock backup SOURCE.db SNAPSHOT.db` 创建一致的数据库快照。用 `platform/target/release/gamedock restore SNAPSHOT.db NEW.db` 恢复到新文件，旧登录状态和邀请会失效。切换文件前先停止网关，并分别保管游戏存档与密钥。

## 测试

```sh
cargo test --release --locked --manifest-path platform/Cargo.toml
npm install --no-save playwright
npx playwright install chromium
export POKERLAB_BIN=games/poker/target/release/pokerlab
export GUANDANLAB_BIN=games/guandan/target/release/guandanlab
node platform/tests/auth-ui.cjs
node platform/tests/stack.cjs
node platform/tests/stack.cjs --script navigation.cjs
node platform/tests/stack.cjs --script card-rooms.cjs
node platform/tests/stack.cjs --script admin.cjs
node platform/tests/stack.cjs --script guandan-history.cjs
node platform/tests/stack.cjs --script poker-history.cjs
```

浏览器测试使用 Node.js 24、OpenSSL、Playwright 和 Chromium。运行隔离的 HTTPS 环境前设置 `POKERLAB_BIN` 和 `GUANDANLAB_BIN`，必要时通过 `OPENSSL` 指定程序路径。给 `node platform/tests/stack.cjs` 加上 `gd --timing` 或 `poker --timing` 可按实际时间验证房主移交。加上 `--abandoned` 可在 65 秒和 315 秒时分别检查两个无人房间。
