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

The table keeps a 16:9 aspect ratio. Turn your phone sideways to play. Tap 全屏 for full screen where supported. Your hand stays in one row. If you split it into many groups, neighboring stacks overlap slightly so you can still see each rank and suit.

- **Select cards.** Tap a card, swipe across several, or tap a group label. Start a swipe on a selected card to deselect. Trace back before releasing to correct it. Drag from a gap or use the box tool to draw a rectangle. Tap the table or press Esc to clear.
- **Move cards (手动理牌).** Drag cards onto another stack or between stacks. Drag a label to move a whole group. You can also split, group, undo or redo. Choose 完成 to return to play.
- **Arrange (一键理牌).** Choose a balanced hand, fewer plays or stronger bomb retention. Select cards and press 组牌 to keep them together. Tap the lock to release them. You can still play any legal combination.
- **Review (复盘).** After a deal, step through your decisions and retry a turn with the answer hidden. The coach uses public actions and the cards you held. Its recommendations are heuristics, with no win probability or EV estimate.

## Turn timer

Solo games start with an elapsed timer. You can set a turn limit in 牌桌设置 and pause at any time. Friend rooms default to 30 seconds per turn. When time runs out, the server passes if possible and makes a legal move if required. Reconnecting preserves the deadline.

## Invite friends

Run `guandanlab --bind 0.0.0.0:8877` on a trusted LAN. Open the host's LAN address in your browser and choose 好友房 to create a room. On phones, open 牌桌设置 to find 好友房 during a game. Share the invitation link or give friends the same server address and room code. Choose seats before starting. Bots fill empty seats.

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

[MIT](LICENSE)
