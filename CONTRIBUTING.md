# Contributing

Include the level, cards, action sequence and expected outcome when reporting a rules issue. Keep seat tokens and private room invitations out of issues and screenshots.

Run the checks below before opening a pull request. Use Node 22 or later for the browser tests and Python 3.11 or later for packaging. Append `.exe` to the binary path on Windows.

```sh
cargo fmt --all --check
cargo clippy --locked --all-targets -- -D warnings
cargo test --release --locked
cargo build --release --locked
python tests/session.py target/release/guandanlab
npm install --no-save playwright
npx playwright install chromium
node tests/browser.cjs target/release/guandanlab
node tests/gestures.cjs target/release/guandanlab
node tests/alignment.cjs target/release/guandanlab
```

For a new rule, add a small hand or a fixed deal that exercises it.

For UI changes, check a full hand on desktop and in landscape on a phone. Try the full-screen button where supported. The 16:9 table should fit the window, with all stacks aligned in one row. Split the hand into many groups and check that every rank and suit stays visible where stacks overlap.

## 参与开发

反馈规则问题时，请附上级牌、相关手牌、行动顺序和预期结果。请勿公开座位令牌和私人房间邀请。

提交前运行上面的检查。浏览器测试使用 Node 22 或更新版本，打包使用 Python 3.11 或更新版本。Windows 的程序路径需加上 `.exe`。

修改规则时，请补充可复现的手牌或固定对局。

调整界面时，请在桌面和横屏手机上检查 27 张手牌的操作，浏览器支持时也请点「全屏」检查。确认 16:9 牌桌完整显示，所有牌组对齐在同一行。手动拆成多组，检查相邻牌组搭叠时每张牌的点数和花色是否仍然可见。
