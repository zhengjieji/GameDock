# 接入新游戏

[English](EXTENDING.md) · 简体中文

[游戏目录](catalog.json)是首页、房间查找、战绩筛选和管理员后台共用的入口。尚未上线的游戏无需占据首页位置。

## 注册服务

```json
{
  "id": "board",
  "name": "棋类",
  "title": "Board",
  "min": 2,
  "max": 2,
  "capabilities": ["rooms", "history", "replay"],
  "adapter": "standard",
  "port": 8901,
  "socket": "/ws",
  "storagePrefixes": ["board."]
}
```

复制目录文件并新增一项。启动网关时用 `--catalog` 指定新文件，为新子域配置 HTTPS 并重启网关。上例中 `board.games.example.org` 指向统一网关，网关再访问本机 8901 端口。游戏 ID 是战绩归属的一部分，升级时应保持不变。人数统计真人，不含电脑玩家。

- **封面**　没有专属插画时使用通用图案。需要定制时，在目录里填 `art`，在 [index.html](web/index.html) 加对应的 `art-KEY` 模板，样式按 `data-art` 区分。专属战绩指标可以扩展 [history.js](web/history.js)。
- **导航**　游戏 HTML 需要包含 `<head>`，网关会先加载 [client.js](web/client.js)。使用 `GameHub.home()`、`account()`、`invite(code)` 和 `logout()`。进入游戏时处理 `#join=CODE` 或 `#replay=ID`，随后清除地址栏片段。服务端独立核实权限。
- **资源**　[catalog.rs](src/catalog.rs) 将入座操作转换成配额请求。标准接口接收 POST `/api/create` 和 `/api/join`，分别读取可选电脑数量 `bots` 和房间号 `code`。增加电脑等操作需要在适配器里声明。原席位重连无需再占一份配额。

### 共用顶栏

在游戏入口调用 `GameHub.mountHeader({host, title, nav, tools, beforeNavigate})`。传入顶栏容器和已有的导航、工具元素数组。当前页标记 `aria-current="page"`。平台负责账号菜单、权限和大厅入口。可选的异步函数 `beforeNavigate(destination)` 返回 `false` 可取消跳转。对局内可以保留紧凑工具栏。

入座时使用 `GameHub.name`。监听 `gamedock:profile` 更新默认昵称，保留已入座的桌名。关闭从个人战绩打开的回放时，调用 `GameHub.history()`。

在 [build.rs](build.rs) 登记游戏前端目录。更新提示默认关闭。在可以保留座位和操作进度的时段调用 `GameHub.setUpdateWindow(true)`，发牌、提交操作、打开对话框或复盘前传入 `false`。若房间有独立的更新投票，投票期间保持关闭。

## 游戏服务接口

网关用 `X-Platform-*` 传递内部密钥、账号 ID、角色、编码后的昵称和可选的游客房间。游戏服务需核验凭据，拒绝公网直连。下表后四个接口仅供 `dock_service` 服务身份调用，要求密钥正确、角色为 member，且没有游客房间限制。

| 接口 | 约定 |
| --- | --- |
| GET `/api/platform/resume` | 返回 `active:false`，或当前玩家的房号、座位凭证、房主状态和 `can_join`。查询不能刷新心跳。 |
| GET `/api/platform/rooms` | 返回 `rooms` 和可选求解数 `solves`。每间房提供唯一实例 ID、六位房号、阶段、容量、单人标志、能否加入和已占座位。 |
| POST `/api/platform/close` | 同时匹配 `code` 和 `id`，通知玩家后关房，避免误关旧房号对应的新房。 |
| GET `/api/platform/results` | 分批返回 `results`。结果 ID 稳定，结束时间用 Unix 秒，保留开局时实际参加者的身份。 |
| POST `/api/platform/ack` | 确认 `ids` 已入库，允许重复确认。入库成功前保留待收结果。 |

公开房间在内部房间接口返回 `listed:true`，可用 `blocked` 数组列出已移出的账号 ID。省略公开标志的旧房间保持隐藏。只有注册账号担任的房主可以更改公开状态。大厅链接的地址片段会带上 `listing=<实例 ID>`，游戏入座请求需携带该值，在分配座位时一并核验实例、公开状态和剩余座位。

房间阶段统一为 `waiting`、`playing`、`between` 和 `finished`。每席提供 `uid`、`name`、`seat`、`online`、`bot`、`host`。房间目录不应包含任何隐藏牌面或棋局隐私。

战绩包含 `id`、`room`、`ended` 和 `players`。每位玩家提供身份、座位、昵称、是否电脑、胜负、净变化和可选的队伍及名次。需要回放时，服务端先按权限生成各自视角，以用户 ID 为键写入 `replays`。[history.rs](src/history.rs) 在读取时再次检查归属。

## 验收

在测试域名注册第三款游戏，确认首页自动出现封面、筛选项和加入入口。覆盖并发入座、重连、转让房主、游客越权、房号复用、战绩确认丢失后的重试和回放权限。接入外部客户端时，可用独立服务承接组队、准备和启动。正式战绩只写入可信来源的结算。
