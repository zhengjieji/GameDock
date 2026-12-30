# GuanDanLab

English · [简体中文](README.zh-CN.md)

Play Guan Dan (掼蛋) with three bots or invite friends on a trusted network. Arrange your cards at the table and revisit your decisions after each deal. One Rust executable serves the game and its Chinese-language interface.

![A deal in GuanDanLab](docs/table.png)

## Start a table

Unpack the build for your platform and run `guandanlab` (`guandanlab.exe` on Windows). Open [127.0.0.1:8877](http://127.0.0.1:8877/) in a browser. Keep the server running while you play.

To build from source, install Rust 1.87 or later and run this command from the repository root.

```sh
cargo run --release --locked
```

Select 人机对战 in the lobby, choose a level and tap 开始对战. The table keeps a 16:9 aspect ratio. Turn your phone sideways to play. Tap 全屏 for full screen where supported. Your hand stays in one row. If you split it into many groups, neighboring stacks overlap slightly so you can still see each rank and suit.

On GameDock, the table uses your profile nickname. If another seat already uses it, enter a name for this table only. Returning to the lobby pauses solo play. In a friends’ game your seat stays reserved for five minutes. Choose 离开房间 to release it immediately.

- **Select cards.** Tap a card, swipe across several, or tap a group label. Start on a selected card to deselect. Trace back before releasing to correct a swipe. Drag from empty space above the cards or hold Shift and drag to select a rectangle. Tap the table or press Esc to clear. When following a play, 滑动选牌时自动匹配牌型 selects a legal reply from the cards you swipe across. Tap 保留原选牌 to select them all again. You confirm each play.
- **Move cards (手动理牌).** Drag cards onto another stack or between stacks. Drag a label to move a whole group. Choose 完成理牌 to return to play. Tap 一键还原 to unlock and sort the remaining cards by rank. Undo brings back the previous arrangement and its locks.
- **Arrange (一键理牌).** Choose 均衡 to balance loose cards against ways to regain the lead, 手数优先 to finish in fewer turns, or 保留炸弹 to keep bombs and straight flushes. Tap the arrow to compare layouts. Choose a straight flush by suit and rank to keep it together. Tap 对子 6 → A to highlight a pair of sixes and the aces you can use to regain the lead. To lock a group, select it and tap 组牌. Tap its lock to release it. The AI tries to keep locked groups intact. You can split one when you play.
- **Tribute and return (进贡 / 还贡).** Your preferred layout applies before the exchange. You can rearrange, lock groups and undo changes with 26, 27 or 28 cards. Tap 完成理牌 to leave manual mode, then choose a highlighted card and confirm. The turn clock keeps running.
- **Hints (提示).** In solo and friend games, a hint selects cards or highlights the pass button. Tap 换一个 to cycle through alternatives. You confirm each play. Review the reasoning after the deal.
- **AI control (AI 托管).** The AI handles play and exchanges across deals. After it plays, your cards regroup to show its plan for the remaining hand. Tap 取消托管 to take over.
- **Review.** Step through all four hands in 四家回放. In 出牌对比, compare your move with the AI suggestion. Switch between 实际出牌后 and 按建议出牌后 to see how each move changes your hand. Tap 重新出牌 to try again with suggestions hidden.

![Comparing layouts and highlighting a lead and a possible reply](docs/arrange.png)

## Reading the table

Tap a suit below your cards to group a straight flush. You can change a run made by automatic arrangement. The picker shows when a choice will split a flush, break a bomb or make one smaller. Locked cards stay in place. Undo restores the previous layout.

In the waiting room or at the table, tap 切牌 to cut the deck before the next deal. The GameDock `owner` account can also choose 沐手. Tap again to cancel. Each choice plays once for the whole table and leaves the deck order unchanged.

If you finish first or second and your partner is still playing, the table turns to show their hand from their seat. You can follow their plays and card groups until settlement. Only your partner controls their cards.

The top left shows which team sets the level and both teams’ ranks. With ten or fewer cards left, a player’s count updates after each play. When they go out, their place replaces the count.

After a deal, the table shows each player’s remaining cards in the Balanced layout. Unless the match is over, the next deal starts automatically after 10 seconds. Tap 下一副 to start sooner. In a friend room, everyone must tap it to start early. Solo review pauses this countdown. In a friend room, the new deal brings you back to the table. At A, each team has [three attempts to win the match](docs/RULES.md#levels-and-winning). The table shows the current attempt.

Bots use public transfers, earlier passes and the score at ace to decide when to race for first, help a partner or block an opponent. During exchanges, they consider both the groups they would break and which bombs, straights, straight flushes or consecutive pairs and triples their gift could complete.

Automatic arrangement, bots and review estimate replies separately for each opponent. A player holding a revealed joker and three unknown cards cannot have four tens. Bots can follow a partner’s low opener to shed a weak group while retaining control. When equally fast runs are safe, the bot prefers to keep the big joker in reserve.

With up to 15 cards left across the table, or 24 when only two players remain, bots compare moves on the same possible deals. They consider every allocation when there are at most 90, and sample 32 distinct allocations otherwise. Only complete batches within a budget of 45,000 nodes affect the choice. Each simulation assumes open hands after the first move. Review uses only information available to the player at the time.

Use 发牌后理牌 to choose a layout for new deals. The default sorts by rank. Enable 无牌可压时自动过牌 in 牌桌设置 to skip turns when there is no legal reply. If you can beat the play, even by breaking up a group, the decision stays with you.

## Turn timer

Solo play defaults to unlimited time (不限时). You can set a turn limit in 牌桌设置 and pause at any time. Friend rooms default to 30 seconds per turn. On timeout, the server passes if possible and makes a legal move if required. The countdown stays visible while you compare groups. Reconnecting or taking back control from the AI preserves the original deadline.

## Invite friends

Run `guandanlab --bind 0.0.0.0:8877` on a trusted LAN. Open the host's LAN address in your browser and choose 创建房间 in the lobby. Players can join through 加入房间. Share the invitation link or give friends the same server address and room code. Paste a room code or an invitation link into 房间号. The diagram shows the host, seated players and how many people are considering each seat. Pick a position relative to the host. The first player to confirm gets the seat. Bots fill empty seats.

The host can transfer ownership to an online player or remove someone before the first deal or between deals. Tap 管理房间 in the lobby or 好友房 in the table settings. A lobby idle for 28 minutes offers 继续等待. It closes two minutes later without a response.

Refresh the same tab to reconnect. After a minute offline, a bot plays for you. Reconnect within five minutes to reclaim your seat. If the host drops out for a minute, an online player takes over. The table clock pauses while everyone is offline. Choosing 离开房间 releases your seat immediately.

Standalone games use HTTP on a trusted network. An optional [account gateway](docs/API.md#optional-account-gateway) supports private guest links and account-based seat recovery. Enable [encrypted room storage](docs/API.md#room-storage) to resume play after a service restart. Otherwise rooms stay in memory. Solo reviews stay in browser storage and room reviews stay in the current tab.

## Table music

The table is silent by default. Set either or both environment variables before starting the server. Each takes a local MP3 path, up to 12 MiB per file. Choose music you can share with players.

- `GUANDANLAB_TABLE_MUSIC` loops from the start of play. Ordinary deals keep the music running.
- `GUANDANLAB_REPORT_MUSIC` plays for the whole table. During an attempt at A it loops from the opening of the deal through play. On other grades it plays once when all four players have reported 1–10 cards and nobody has finished. It stops at settlement.

Select the speaker to adjust the volume for both tracks. The speaker beside the slider mutes playback or restores your last volume. Each player’s settings are saved on this device. Waiting rooms and replays stay silent.

## Updating the table

The table prompts you once per new version, after a deal. Choose 更新并继续 to confirm or 稍后 to keep playing. Your choice carries over between deals. You can change it from 有新版本 or 更新进度 at settlement. When everyone agrees, the table reloads with the same seats and score.

Server operators can [stage a compatible web client](docs/API.md#web-client-updates) while games are running. Backend changes require a separate restart.

## Development

[House rules](docs/RULES.md) · [HTTP and WebSocket API](docs/API.md) · [Contributing](https://github.com/zhengjieji/GameDock/blob/main/games/guandan/CONTRIBUTING.md)

The Rust library contains the rules, move generator, grouping search and bots. The server embeds the files in `web/` at compile time. Rebuild after changing the interface.

```sh
cargo test --release --locked
cargo build --release --locked
node tests/session.mjs target/release/guandanlab
node tests/platform.mjs target/release/guandanlab
node tests/recovery.mjs target/release/guandanlab
```

Use the `.exe` suffix on Windows. CI runs the native tests and builds archives for Windows, Linux and both Mac architectures. The Linux job also plays a full deal in Chromium.

The session suite plays a full four-seat match. Add `--solo-match` to also play against three timed bots. To repeat a paired comparison against v0.4.0, build once in a clone containing `5667575`, then run the following commands. The first swaps the teams on each deal. The second compares the same hands and checks whether a player on lead can run out all but the last group without a possible reply from the pooled unseen cards.

```sh
node scripts/compare.mjs ai --pairs 2080 --seed 20261229
node scripts/compare.mjs arrange --hands 640 --seed 5124017 --endings 10000
```

To compare play against an earlier GameDock revision, run the paired benchmark from a full clone. The first command swaps the teams on each independent deal. The second plays both sides of a match from 2 to a win at A, including tribute, returns and resistance. Each pair uses the same shuffled decks. Add `--control` to run the older policy on both teams.

```sh
node scripts/compare.mjs ai --baseline d38b9c5 --pairs 2080 --seed 20271817 --workers 3
node scripts/compare.mjs ai --baseline d38b9c5 --matches --pairs 104 --seed 2653402 --workers 3
node scripts/compare.mjs arrange --baseline d38b9c5 --hands 320 --seed 5124017 --endings 10000
```

The last command checks both sets of arrangements against the same legal replies that fit either opponent’s hand. It measures uninterrupted finishes on synthetic positions with the player on lead.

[Roadmap](docs/ROADMAP.md)

[MIT](LICENSE)
