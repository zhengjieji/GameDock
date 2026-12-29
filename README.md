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

Select 单人对战 in the lobby, choose a level and tap 开始对战. The table keeps a 16:9 aspect ratio. Turn your phone sideways to play. Tap 全屏 for full screen where supported. Your hand stays in one row. If you split it into many groups, neighboring stacks overlap slightly so you can still see each rank and suit.

- **Select cards.** Tap a card, swipe across several, or tap a group label. Start a swipe on a selected card to deselect. Trace back before releasing to correct it. Drag from a gap or use the box tool to draw a rectangle. Tap the table or press Esc to clear. When you swipe across too many cards to follow a play, 滑选跟牌 can narrow the selection to a legal reply. Tap 还原滑选 to undo the suggestion. You always confirm the play.
- **Move cards (手动理牌).** Drag cards onto another stack or between stacks. Drag a label to move a whole group. You can also split, group, undo or redo. Choose 完成理牌 to return to play.
- **Arrange (一键理牌).** Balanced mode (综合) considers loose cards, straight flushes and whether you can regain the lead with a higher play of the same type. 少手 prioritizes fewer plays and 保炸 favors bombs. Select cards and press 组牌 to keep them together. Tap the lock to release them. Tap the arrow next to 一键理牌 to preview each arrangement on your hand. 采用方案 applies the layout and saves your preferred mode. You can still play any legal combination.
- **Review (复盘).** Choose 看分歧 after a deal to jump to a turn where your play differed from the coach's. Compare the remaining groups, loose singles and likely controls. Tap a play to locate its cards, 看牌桌 to see the trick, or 重练 to retry without seeing the suggestion. The coach uses public actions and the cards you held. Its recommendations are heuristics, with no win probability or EV estimate.

## Reading the table

The highlighted rank after 打 is the level for this deal. The two team ranks appear beside it. Each player reports once per deal, when a play first leaves them with 1–10 cards. 报 8 means the player had eight cards at that point. Their place replaces the report when they finish.

Bots weigh whether to race, support a partner or block an opponent. They use their own cards and public plays. Passing on a low pair can affect what a bot leads to its partner. When at most ten cards remain across the table, bots can compare possible distributions of the unseen cards and play out the finish. The search has a fixed budget.

## Turn timer

Solo games start with an elapsed timer. You can set a turn limit in 牌桌设置 and pause at any time. Friend rooms default to 30 seconds per turn. When time runs out, the server passes if possible and makes a legal move if required. Reconnecting preserves the deadline.

## Invite friends

Run `guandanlab --bind 0.0.0.0:8877` on a trusted LAN. Open the host's LAN address in your browser and choose 创建房间 in the lobby. Players can join through 加入房间. Share the invitation link or give friends the same server address and room code. Paste a room code or an invitation link into 房间号. Tap a position on the seating diagram to choose your seat relative to the host. Bots fill empty seats.

Use a private network. This build uses plain HTTP and in-memory rooms. Refreshing the same tab restores your seat while the server holds it. Choose 离开牌桌 before closing a tab so a bot can take over. Restarting the server clears all live games. Solo reviews stay in browser storage and room reviews stay in the current tab.

## Development

[House rules](docs/RULES.md) · [HTTP and WebSocket API](docs/API.md) · [Contributing](https://github.com/zhengjieji/GuanDanLab/blob/main/CONTRIBUTING.md)

The Rust library contains the rules, move generator, grouping search and bots. The server embeds the files in `web/` at compile time. Rebuild after changing the interface.

```sh
cargo test --release --locked
cargo build --release --locked
python tests/session.py target/release/guandanlab
```

Use the `.exe` suffix on Windows. CI runs the native tests and builds archives for Windows, Linux and both Mac architectures. The Linux job also plays a full deal in Chromium.

The session suite plays a full four-seat match. Add `--solo-match` to also play against three timed bots. To repeat a paired comparison against v0.3.0, build once in a clone containing `473bf00`, then run the following commands. The first swaps the teams on each deal. The second uses identical hands for both engines.

```sh
python scripts/compare_ai.py --pairs 2080 --seed 20261229
python scripts/compare_arrange.py --hands 320 --seed 5124017
```

[Roadmap](docs/ROADMAP.md)

[MIT](LICENSE)
