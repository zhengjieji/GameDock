# 本地 API

[English](API.md) · 简体中文 · [牌桌规则](RULES.zh-CN.md) · [GuanDanLab](../README.zh-CN.md)

默认地址为 `http://127.0.0.1:8877`。调用 `GET /api/health` 可从 `version` 字段读取服务版本。下列命令均使用 `POST /api/<命令名>`，请求体为 JSON 对象，指定 `Content-Type: application/json`，上限 16 KiB。

## 试打第一手

启动服务后把示例存为 `play.mjs`，使用 Node 22 或更新版本执行 `node play.mjs`。程序会创建单人局，按 AI 的第一条建议出牌，随后离桌。

```js
async function post(command, args) {
  const response = await fetch("http://127.0.0.1:8877/api/" + command, {
    method: "POST",
    headers: {"Content-Type": "application/json"},
    body: JSON.stringify(args),
    signal: AbortSignal.timeout(10000)
  });
  if (!response.ok) throw Error(await response.text());
  return response.json();
}

const {state, token} = await post("create", {level: 2, solo: true});
const seat = {code: state.code, token};
try {
  const turn = {...seat, seq: state.seq};
  const [{play}] = await post("hint", turn);
  const next = await post("act", {...turn, action: "play", ...play});
  console.log(next.phase, next.counts);
} finally {
  await post("leave", seat);
}
```

## 牌张与理牌

每张实体牌的 ID 为 0 到 107 的整数。令 `f = id % 54`，52、53 分别表示小王和大王。其余牌的点数为 `2 + f // 4`，花色为 `"CDHS"[f % 4]`，依次是梅花、方片、红心、黑桃。两副牌里相同牌面的 ID 不同。

| 命令 | 请求 | 返回 |
| --- | --- | --- |
| `deal` | `{}` | 随机 27 张牌的 ID 数组 |
| `resolve` | `level` 为 2–14，`cards` 为 1–27 个不重复的 ID | 用完所选牌的所有合法声明，无解返回 `[]` |
| `arrange` | `level`、未锁定的 `cards`，可选 `mode`、`locked` 和 `played` | `groups` 只含 `cards` 中的牌。`exact: true` 表示已证明这些牌的分组数最少。 |
| `pick` | `level`、划过的 `cards`、目标 `kind` 和 `high` | 从中选出能压住目标的同牌型组合，用于张数固定的普通牌型。 |
| `remaining` | `level`、`seat`、余牌 `cards`、已出牌 `played` 和四家余牌数 `counts` | 评估重新出牌后剩下的手牌。 |

以上命令不需要先进入房间。`arrange` 默认使用 `balanced`（均衡），兼顾减少散牌和保留能接回来的大牌。`fewest`（手数优先）尽量减少出牌手数，`control`（保留炸弹）优先保留炸弹和同花顺。

```json
{"level":7,"cards":[0,54],"locked":[[1,2]],"played":[7,8],"mode":"balanced"}
```

- `cards` 至少包含一张未锁定的牌。`locked` 是锁定组的二维 ID 数组，每组 1–10 张，由客户端保留。`arrange` 允许 `cards` 与全部锁定组合计最多 28 张，方便收贡后理牌。`resolve`、`pick` 和 `remaining` 的手牌上限仍为 27 张。
- `played` 是本副此前所有 `play` 事件中已出牌的一维 ID 数组，不含进贡和还贡。两个可选数组均默认为 `[]`。三个字段内及字段之间的 ID 均不能重复。

可用 `declarations` 指定锁定组的牌型，顺序与 `locked` 一致。每项为 `[kind, high]`，自动判断时填 `null`。例如打 2 时，`[4,8,12,16,2]` 可声明为普通顺子 `["straight",6]` 或同花顺 `["flush",6]`。

给 `arrange` 加上 `compare: true` 会改为返回 `options` 数组，所选模式排在第一项。每项列出共用同一方案的 `modes`、可移动的 `groups`、`exact`、手数 `turns`、单张 `singles`、小单 `low_singles`、小对 `low_pairs`、普通炸弹 `bombs`、同花顺 `flushes` 和四王炸 `kings`。小单和小对的比较点数至多为 10。统计包含可出的锁定组，无法作为一手打出的锁定组另计入 `unresolved`。

`straight_flushes` 列出未锁定手牌可组成的同花顺，同一花色和最高点数保留一种，优先少用逢人配。要保留一组，将其 ID 从 `cards` 移至 `locked`，在 `declarations` 对应位置填入 `["flush", high]` 后重新比较。

`recoveries` 中每组先出的牌 `lead` 和用来接回的牌 `reply` 不重复用牌。同一牌型中能压住 `lead` 的点数共有 `possible` 种，其中有 `covered` 种可以用 `reply` 再压住。至少覆盖一半才列入结果。这个比例不代表胜率。

`secure` 数组列出两名对手都压不住的牌组，包括已声明牌型的锁定组。判定时也考虑炸弹、同花顺和四王炸。「均衡」模式会尝试先出这些牌组，把可能被压住的牌留到最后一手。

进还贡结束后，给 `arrange` 同时传入 `seat` 和 `counts` 可分别估计两名对手能接的牌。省略时会将所有未知牌合在一起计算。`remaining` 必须传这两项，使用出牌后的状态。每家从 27 张起按公开出牌计算 `counts`，包括手中锁定的牌。其和加上 `played` 的长度应为 108。

两个接口都可用 `exchanges` 依次传入公开的进还贡，每项为 `[action, 交出座位, 收到座位, 实体牌 ID]`，`action` 为 `tribute` 或 `return`。若本副抗贡，改用 `jokers`，依次传入亮出 53 和 107 的座位号。只传当时已经公开的信息。

每个出牌对象包含 `cards`、`kind`、`high` 和 `wild_as`。最后一项按红心级牌在 `cards` 中出现的顺序列出配牌含义。

牌型依次有 `single` 单张、`pair` 对子、`triple` 三张、`full` 三带二、`straight` 顺子、`tube` 三连对、`plate` 钢板、`bomb` 炸弹、`flush` 同花顺、`kings` 四王炸。出牌时沿用目标声明返回的 `high`。连牌取末端点数，单张和同点数组合中级牌计 15，小王和大王分别计 16、17。服务端会核对能否压过当前牌。

## 房间命令

`hint` 和 `act` 可附带 `layout`，按组列出未锁定的实体牌 ID。锁定组另用 `locked` 传入，可像 `arrange` 一样用 `declarations` 指定牌型。两张牌的花色和点数相同时，AI 优先用未锁定的那张。同一牌型的几种出法效果接近时，AI 尽量不拆锁定的牌组。出牌时仍可拆开使用。若牌型声明、点数组成、配牌和同花顺机会都相同，AI 优先选用完整的牌组。三带二时，AI 还会比较带不同对子后的余牌，尽量保留原有分组。实际出牌始终采用 `cards` 中的 ID。

`create` 和 `join` 返回私有座位令牌 `token` 和该座位看到的 `state`。同桌昵称不能重复，比较时忽略字母大小写、空白和 ASCII 字符的全半角差异，带编号的 Bot 名称留给 AI。通过 GameDock 入座时省略 `name` 即可使用账号昵称。若返回 HTTP 400 且 `code` 为 `name_taken`，可换一个本桌昵称重试。邀请好友时只分享邀请链接或房间号。之后的房间命令都带上 `code` 和 `token`。除了 `state` 和 `leave`，还需把最新的 `state.seq` 作为 `seq` 提交。

| 命令 | 参数与返回 |
| --- | --- |
| `create` | 必填 `level`，范围 2–14。可选 `name`、`pace`、`solo` 和 `seconds`。单人局立即开局，好友房先等待玩家加入。 |
| `join` | 提交未开局房间的 `code`，可选 `name`。可指定绝对座位 `seat`（0–3）或相对房主的 `offset`（1–3，2 为对家）。带上 `preview_owner` 可在房主变更后拒绝旧请求。自动入座优先选意向人数最少的空位，同等条件下优先坐房主对面。 |
| `state` | 读取本座位当前状态。 |
| `start` | 房主开局，空位由 AI 补齐。返回状态。 |
| `next` | 在 `round_end` 提交 `round` 申请提前发牌。单人立即发牌，好友房在所需玩家都准备好时提前发牌。 |
| `upgrade` | 在 `round_end` 或 `match_end` 提交 `round`、待更新的 `version` 和 `action`。确认用 `confirm`，稍后用 `later`。返回更新后的状态。 |
| `autoplay` | 在 `tribute`、`return`、`play` 或 `round_end` 阶段提交 `round` 和布尔值 `enabled`，开启或取消本人托管。返回状态。 |
| `ritual` | 提交 `round`（候桌时为 0）、`action`（`cut` 切牌或 `wash` 沐手）和布尔值 `enabled`。返回副号和本人 `rituals`。仅 GameDock 用户 ID 为 `owner` 的账号可沐手。 |
| `partner-layout` | 对家出完后，提交当前 `round`、按组列出实体牌 ID 的 `layout` 和可选的 `declarations`。每张手牌必须且只能出现一次。只有已出完的对家能收到分组。 |
| `pace` | 房主用 `pace` 设置 AI 行动间隔，从下次 AI 行动生效，单位毫秒。0 恢复默认 850，其他值限制在 120–2400。返回状态。 |
| `clock` | 单人局或好友房开局前，房主用 `seconds` 设置每次行动的时限。返回状态。 |
| `pause` | 单人局传 `round` 和 `paused: true` 可暂停出牌或下一副倒计时。传 `paused: false` 继续。 |
| `act` | 轮到你时，`action` 设为 `play` 并提交 `cards`、`kind`、`high`，或设为 `pass` 过牌，不带牌张。进贡和还贡分别用 `tribute` 和 `return`，从 `options` 选一个 ID 放入 `cards` 数组。返回状态。 |
| `hint` | 单人局和好友房的 `play` 阶段轮到你时，返回按推荐顺序排列的建议。每条只有 `play`，值为 `null` 表示过牌。理由在本副结束后的复盘中查看。 |
| `review` | 结算后返回与 `state.review` 各步决策一一对应的建议列表，也可直接读取 `state.advice`。 |
| `leave` | 离桌，返回 `{}`。房主离开后由其他玩家接任。最后一名真人离开时关闭房间。 |
| `transfer` | 房主按绝对座位 `seat`（0–3）将房主转让给其他在线玩家，返回新状态。 |
| `kick` | 房主在 `lobby` 或 `round_end` 阶段按绝对座位 `seat` 移出其他玩家，返回新状态。 |
| `extend` | 当 `lobby_expiring` 为真时，任一在座玩家均可延长等候时间。 |

`next` 和 `autoplay` 使用同一份状态的 `round` 与 `seq`。多人可根据同一份 `round_end` 状态同时准备，等待期间重复准备不会增加 `seq`。有人离桌后，如果其余真人都已准备，立即发牌。同一副里有其他出牌动作时仍可切换托管，过期请求无法覆盖本人的新设置。

`tribute` 和 `return` 阶段均可调用 `arrange` 理牌，房间状态不变，倒计时继续。提交进还贡时使用 `act`，从当前座位的 `options` 中选一张牌，锁定组内的牌也可以选。

## 更新网页客户端

通过服务端环境变量 `GUANDANLAB_UPDATES` 指定监听目录。GameDock 托管时默认使用服务端可执行文件旁的 `gd-clients` 目录，独立运行时默认关闭。用新版本的可执行文件向同一目录发布内置网页客户端。

```sh
guandanlab --stage-ui DIRECTORY unique_id
```

每次发布使用新的 ID，长度 1–48 位，可用英文字母、数字、连字符和下划线。`bundled` 是保留名称。此方式仅适用于与运行中服务兼容的网页客户端。后端升级请等对局结束后另行安排重启。

新房间使用最新客户端，已有房间在全桌确认前沿用 `room.build` 指定的版本。结算时若有 `room.update`，其中的 `version` 是待更新版本，`confirmed` 按座位列出四个确认状态。调用 `upgrade` 时提交 `code`、`token`、`seq`、`round`、`version` 和本人的 `action`。收到 HTTP 409 后重新读取状态。

- `later` 只撤销本人的确认。同一版本的 `confirmed` 和 `deferred` 按座位跨副保留。有人准备下一副或倒计时结束时，本副的确认窗口关闭。后续结算时可以手动更改选择，不再自动弹窗。
- 至少需要一名真人确认。除离线满一分钟并标记为 `away` 的玩家外，其他真人都要确认，包括短暂掉线的玩家。AI 无需确认。
- `room.build` 变化后，使用原座位凭据重新加载 `/?build=<id>`。重连时跟随房间版本。玩家正在复盘时，等回到牌桌再切换。更新后保留本副结算，全场未结束时重新计时 10 秒。

## 座位状态与复盘

座位私有状态中的 `table_music: true` 和 `report_music: true` 分别对应游戏域名下的 `GET /media/table.mp3` 和 `GET /media/report.mp3`。未配置的曲目不返回对应字段，接口返回 404。

本副翻山时，从开场动画起为四家循环播放决战音乐。一方翻山暂停、另一方打较低级牌时，按普通副处理。普通副循环播放日常音乐，进入 `play` 阶段、`finish` 为空且 `reports` 的四个值均为 1 至 10 时切换到决战音乐。之后报牌数变化不重播。

本人 `rituals` 包含 `cut`、`wash`、`can_wash` 和独立的 `revision`。每次选择只在下次发牌前生效。有人选择时，服务端会先推送 `phase: "ritual"`。其中 `intro` 包含座位列表 `wash` 和 `cut`、昵称 `names`、剩余毫秒数 `remaining_ms` 与总时长 `duration_ms`。沐手持续 1,550 毫秒，所有人的切牌同时播放 1,450 毫秒。动画结束后才显示手牌并开始出牌计时。无人选择时直接发牌。

本人出完牌且对家仍在打时，`partner_view` 包含对家的座位 `seat` 和手牌 `hand`，可按 `groups` 或 `layout` 显示分组。对家理牌时，房间 `seq` 不变，`partner_view.revision` 递增。操作仍使用本人的 `me` 和 `hand`，观战者不能代对家出牌或请求提示。

状态含 `owner`、`me`、`names`、`humans`、`phase`、`level`、`pace`、`solo`、`code` 和 `seq`。0、2 号位为队伍 0，1、3 号位为队伍 1。开局后另含 `hand`、双方的 `levels`、`round`、`turn`、`leader`、`top`、`options` 及下列字段。

| 字段 | 含义 |
| --- | --- |
| `counts` | 按座位排列的四项数组。只有 `counts[me]` 是自己的实时余牌数，其余三项均为 `null`。 |
| `can_beat` | 仅在轮到本座位跟牌时出现。`false` 表示拆组后也没有合法跟牌。是否自动过牌由客户端设置。 |
| `reports` | 四个座位的公开报数。出牌后剩 1–10 张时更新，过牌保留，出完清为 `null`。 |
| `level_team` | 本副打级方，按座位奇偶编号。首副双方共用级牌，值为 `null`。 |
| `mountain` | 两队各自的翻山次数，含正在打的这一副。暂停时保留次数。第 3 次失败时结算仍显示 3，级牌退回 2，下一副次数清零。 |
| `autoplay` | 四个布尔值。本人开启的托管跨副保留，直到取消、座位释放或全场结束。 |
| `autoplay_groups` | 仅在本人托管且处于出牌或进还贡阶段时返回。每张手牌只属于一个已声明牌型的分组，过牌时分组不变。 |
| `end_hands` | 四家余牌的实体牌 ID，按座位排列，已出完的座位是 `[]`。仅在 `round_end` 和 `match_end` 返回。 |
| `end_groups` | 与 `end_hands` 同时返回，按座位列出理好的余牌。每家是一组出牌对象，空手为 `[]`。按返回的牌组顺序和组内 `cards` 顺序展示，红心级牌依次对应 `wild_as`。 |
| `ready` | 仅在 `round_end` 返回四个布尔值，已提交 `next` 的真人座位为 `true`。 |
| `next_in_ms` | `round_end` 时距下一副的剩余毫秒数，其他阶段为 `null`。无论出牌是否限时，服务端都会在 10 秒后自动发牌。单人暂停或全员离线时冻结计时。 |
| `finish` | 按名次排列的座位号。某家出完后，界面用名次代替报数。双下时只列头游、二游，其余情况结算时列出全部四人。 |
| `winner` | 获胜队伍编号，结算前为 `null`。 |

在 `play` 阶段，`top` 为空表示轮到领牌。`events` 中每条事件含座位 `seat`、动作 `action`、出牌对象 `play` 和目标座位 `to`。每次出牌后剩 1–10 张时，事件带有 `report`。首次领牌后，`trick` 指向 `events` 中最近一次领牌的下标。

服务端在本副结束时按「均衡」方案理一次余牌，使用本副级牌和已出牌。各座位收到的分组一致，直到发下一副。

要还原第 `i` 个事件之前的四家手牌，复制 `end_hands`，从最后一个事件倒推到第 `i` 个事件（含）。遇到 `play`，把 `play.cards` 放回 `seat`。遇到 `tribute` 或 `return`，将这些实体牌从 `to` 移回 `seat`。其余事件不改变手牌。

进入 `round_end` 或 `match_end` 后，`state.review[i]` 和 `state.advice[i]` 分别是你同一次出牌或过牌的决策记录与建议。每条记录保存行动前的 `hand`、`seat`、`level`、`levels`、`leader`、`top`、`counts`、`reports` 和 `played`，其中 `counts` 仍只显示自己的张数。`index` 指向 `events` 中的对应事件，`actual` 为实际出牌，过牌时为 `null`。

每条决策记录还包含本轮首次出牌的事件下标 `trick` 和对实际出牌的评估 `assessment`。评估和建议都含 `plan`。`role` 分为争头游 `run`、接应对家 `support`、拦截对手 `block` 和整理手牌 `develop`。按当前方案，余牌分为 `turns` 手。`weak` 是小单张数，`bombs` 是各类炸牌的手数，`controls` 是预计有机会拿到出牌权的手数。根据公开牌和各家余牌数，可以确定对手压不住的手数记为 `secure`。`endgame` 表示是否使用了有计算上限的残局搜索。

每条建议和评估都在 `plan` 同级返回 `groups` 和 `exact`。`groups` 恰好覆盖本次行动后的所有实体牌，过牌时覆盖整手，组数等于 `plan.turns`。服务端比较「手数优先」与「均衡」两种方案，优先保留能连续出牌直到出完的分组。只有 `exact: true` 才表示已证明手数最少。`remaining` 则把这两个字段和各项评估数值一起放在返回对象的顶层。三带二之后若可另组同花顺，`available_flush` 会给出具体的五张牌，与当前分组共用实体牌，不重复计数。

AI 只依据你当时的手牌和 `index` 之前的公开记录给出建议。各家余牌数由已出牌推算。建议按牌理排序，不估算胜率或 EV。请在下一副开始前读取复盘。

决策记录的 `pins` 保存能独立出牌的锁定组和声明。出牌动过的组会解除锁定，其他组保留原牌和牌型。重新出牌时，将完整保留的组放入 `remaining` 的 `locked` 和 `declarations`。`cards` 只传未锁定的余牌，`counts` 包含全部余牌。返回的分组覆盖全部余牌。

## 行动计时

`seconds` 限制真人每次行动的时间，进贡和还贡也分别计时。0 表示不限时，也可选 5 到 180 之间的整数秒。单人局默认不限时，好友房默认 30 秒，开局后锁定。

每份状态都含 `seconds`、`paused`、已用毫秒数 `elapsed_ms`、本次总时长 `turn_ms` 与剩余毫秒数 `remaining_ms`。等待开局、结算和真人不限时时，后两项为空。轮到 AI 时显示本次 AI 行动的等待时间。客户端可根据快照用单调时钟显示倒计时。即使 `seq` 一样，也可用新快照校准时间。

托管期间，AI 可以领出、跟牌、过牌和进还贡。对应的事件和决策记录带 `autoplay: true`。取消托管后才可手动 `act` 或请求 `hint`。AI 按盘速行动，最长等到本次行动时限。接手时沿用原倒计时。

好友房只要还有真人在线，服务端就继续计时。超时优先过牌，必须领出或交换时由服务端代选合法牌，玩家保留座位。对应的公开事件及个人复盘记录会带上 `timeout: true`。双贡和双还仍在两人都选完后一起亮牌。

单人局暂停时，真人及 AI 的计时都冻结，继续后才可出牌或请求提示。不限时改为限时时立即开始计时。调整已有时限会保留本次已用时间。若新时限已耗尽，服务端拒绝该次设置。

## 实时更新和错误处理

选座时另开一条 `/ws` 连接，首帧发送 `{"action":"preview","code":"ABCDEF","offset":2}`。自动入座时 `offset` 为 `null`。之后发送 `{"offset":1,"preview_owner":0}` 可更改意向。服务端推送房主 `owner`、各座已入座的昵称 `names`、含本人在内的意向人数 `selecting`，以及本人所选的绝对座位 `choice` 或 `null`。等候室也收到 `selecting` 和 `selection_seq`。意向变化不影响牌局版本号和闲置计时。

只有 `join` 会占用座位。关闭选座页、转让房主或座位被占时，相关意向清除。开局后预览结束。游客只能预览受邀的房间。

抗贡时，`events[0].jokers` 依次列出两张大王（牌号 53、107）的座位号。两张在同一家时座位号相同。亮出的牌仍在手中。

连接 `ws://127.0.0.1:8877/ws`，五秒内用一条文本消息发送包含 `code` 和 `token` 的 JSON 对象，房间号保持服务端返回的大小写。连接会推送本座位的完整状态。操作命令继续使用 HTTP。浏览器客户端应使用与牌桌相同的来源。

遇到 **409**，重新调用 `state`，按新局面决定下一步。牌局命令不合法时返回 **400**，原因在 `error` 字段。

## 掉线和恢复

服务端每 5 秒发送一次 WebSocket 心跳，浏览器自动回应。客户端也可主动发送文本 `ping`，等待 `pong`。只用 HTTP 的客户端应每 5 秒读取一次 `state`。

好友房按每个真人座位最近一次通过身份验证的请求或心跳计时。

| 无响应时间 | 房间变化 |
| --- | --- |
| 15 秒 | 对应座位的 `online` 变为 `false`。全员离线时暂停计时，有人回来后继续。 |
| 60 秒 | 对应座位的 `away` 变为 `true`。即使不限时也由 AI 临时代打，下一副发牌无需等该玩家准备。房主离线时由在线玩家接任。 |
| 5 分钟 | 释放座位，比赛进行中由 AI 接替。最后一个真人座位释放时关闭房间。 |

释放前用原凭据重连，断线代打结束，玩家主动开启的托管继续生效。已转让的房主不会自动转回。单人座位 6 小时无响应后释放。

等候室 28 分钟无人操作后，`lobby_expiring` 变为真。连续 30 分钟无人操作时房间关闭，WebSocket 关闭码为 4410。心跳和读取状态均不延长等候时间。

## 房间存储

房间默认保存在内存中。如需重启后续局，首次开局前同时设置以下两个环境变量。

| 环境变量 | 取值 |
| --- | --- |
| `GUANDANLAB_STATE` | 私有可写目录下的专用 SQLite 文件路径，例如 `var/gd.db`。 |
| `GUANDANLAB_STATE_KEY_FILE` | 私有密钥文件的路径。将 32 个随机字节写成 64 位十六进制文本，密钥与账号网关分开。 |

每个数据库只能由一个服务进程使用。密钥放在仓库外并单独备份。服务端用 XChaCha20-Poly1305 加密房间和战绩记录。密钥缺失、账号模式不一致或记录验证失败时无法启动。保存房间失败会暂停服务并返回 **503**。修复存储后用原密钥重启。

最后一名玩家关闭连接时，出牌或下一副倒计时立即暂停。服务重启后所有人先显示为离线。用原凭据重连即可恢复手牌、进还贡、级牌、托管和复盘。单人局主动暂停后仍需手动继续。停机时间不计入出牌和座位时限。有房间时，服务端每秒保存一次共用时钟。

接入 GameDock 时，结算和待同步战绩在同一事务中保存。网关确认后，服务端移除相应的待同步战绩。升级前若设置了 `GUANDANLAB_RESULTS_DIR`，请保留该设置，直到网关确认完原有 JSON 文件。

## 接入账号网关

将 `GUANDANLAB_PLATFORM_KEY_FILE` 指向一个保存 64 位十六进制密钥的私有文件。此模式仅允许监听回环地址。网关负责验证用户身份，清除浏览器传来的所有 `X-Platform-*` 头，再给 API 请求及 WebSocket 握手设置下列请求头。保留外部访问的 Host 和 Origin。

| 请求头 | 内容 |
| --- | --- |
| `X-Platform-Key` | 网关与服务端的共享密钥 |
| `X-Platform-User` | 稳定的账号 ID，以 `g` 开头的 ID 留给游客 |
| `X-Platform-Name` | 用百分号编码的 UTF-8 昵称 |
| `X-Platform-Room` | 游客必填的六位受邀房间号，普通账号省略 |

每个账号同时只能在一张掼蛋牌桌入座，单人局和好友房共用这一限制。再次加入同一房间时，即使牌局已经开始，也会回到原座位。开新局或接受其他房间的邀请前，须先离开当前牌桌。令牌与账号必须匹配。游客只能进入受邀房间。被移出的账号不能再次加入该房间。只有 `kick` 的直接响应包含 `removed_user`，供网关撤销访问权限。

`GET /api/platform/resume` 返回 `{"active":false}` 或该玩家私有的 `active`、`code`、`token`、`solo`、`host` 和 `can_join`。换设备后也可恢复单人局或好友房座位。仅在好友房等待开局且有空位时，`can_join` 为真。网关应仅允许在座注册用户发出邀请。浏览器端可注入 `window.GameHub`，提供 `id`、`name`、`guest`、`room`、`home()`、`account()`、`logout()` 以及异步返回完整邀请链接的 `invite(code)`。

不配置密钥文件时，服务端忽略平台请求头。本地游戏只用座位令牌认证，被移出的玩家可以新身份重新加入。
