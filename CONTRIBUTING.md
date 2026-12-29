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

For a new rule, add a small hand or a fixed deal that exercises it. For UI work, check both a narrow phone and a desktop with a full hand.

## 参与开发

反馈规则问题时，请附上级牌、相关手牌、行动顺序和预期结果。请勿公开座位令牌和私人房间邀请。

提交前运行上面的检查。浏览器测试使用 Node 22 或更新版本，打包使用 Python 3.11 或更新版本。Windows 的程序路径需加上 `.exe`。

修改规则时，请补充可复现的手牌或固定对局。调整界面时，请在小屏手机和桌面上检查 27 张手牌的操作。
