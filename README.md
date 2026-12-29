# GuanDanLab

English · [简体中文](README.zh-CN.md)

Play Guan Dan (掼蛋) at a four-seat table, compare ways to arrange a hand and revisit your decisions. One Rust executable serves the table and its Chinese-language interface. You can play offline with three bots or invite friends on a trusted network.

![A deal in GuanDanLab](docs/table.png)

## Start a table

Unpack the build for your platform and run `guandanlab` (`guandanlab.exe` on Windows). Open [127.0.0.1:8877](http://127.0.0.1:8877/) in a browser. Keep the server running while you play.

To build from source, install Rust 1.87 or later and run this command from the repository root.

```sh
cargo run --release --locked
```

- **Play (牌桌).** You lead the first deal. Select cards by tapping or dragging, or choose a group by its label. Use 提示 to see a suggestion in solo games.
- **Arrange (一键理牌).** Choose a balanced hand, fewer plays or stronger bomb retention. Select a combination and press 组牌 to lock it before arranging the rest. Tap the lock to release it.
- **Practice (理牌练习).** Deal a hand, enter cards or try the 12-card wild-heart puzzle. Only completed proofs receive a minimum label. A locked group restricts the search.
- **Review (复盘).** After a deal, step through your decisions and retry a turn with the answer hidden. The coach uses public actions and the cards you held. Its recommendations are heuristics, with no win probability or EV estimate.

## Invite friends

Run `guandanlab --bind 0.0.0.0:8877` on a trusted LAN. Open the host's LAN address in your browser, choose 好友房 and create a room. Share the invitation link or give friends the same server address and room code. Choose seats before starting. Bots fill empty seats.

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
