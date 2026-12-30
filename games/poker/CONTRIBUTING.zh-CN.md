# 参与 PokerLab 开发

[English](CONTRIBUTING.md) · 简体中文

欢迎用中文或英文提交 Issue 和 Pull Request。讨论规则或策略时，举一手牌往往最清楚。请写明盲注、各座位的起始筹码、行动顺序和预期结果。用虚构的玩家名，删去房间号和访问令牌。

发现安全漏洞时，请[私下报告](SECURITY.zh-CN.md)。

## 运行测试

准备 Rust 1.87 或更高版本、`rustfmt`、`clippy` 和 Node.js 24 或更高版本。在 PokerLab 目录运行以下命令。

```sh
cargo fmt --all --check
cargo clippy --workspace --all-targets --locked -- -D warnings
cargo test --workspace --release --locked
cargo build --release --locked -p pokerlab
node tests/service.cjs
```

房间测试会启动临时服务。网页资源嵌在服务端程序中，修改界面后请重新构建。

### API 和 Node.js 客户端

将 `POKERLAB_BIN` 指向服务端程序，以便同时运行本地联调测试。

```sh
export POKERLAB_BIN=target/release/pokerlab
```

Windows PowerShell 用户请改用 `$env:POKERLAB_BIN = "target/release/pokerlab.exe"`。

```sh
node tests/api-contracts.cjs
node sdk/test.cjs
node sdk/replay.test.cjs
node sdk/openpoker.test.cjs
```

### 网页界面

使用 Node.js 24 或更高版本。如果已将 `CHROME_BIN` 指向本机的 Chrome 程序，可以跳过下载 Chromium 的步骤。

```sh
npm install --no-save --package-lock=false playwright
npx playwright install chromium
node tests/browser.cjs
```

需要复现早期发布的实验时，可从[对应的历史版本](https://github.com/zhengjieji/GameDock/tree/43f40237c6cd3cc858d013c84cf262af4b1eaa1a/games/poker/tests)获取原始基准测试脚本。

## 提交 Pull Request

每次围绕一个问题提交改动。说明用户会看到哪些变化、如何验证，以及怎样复现原来的问题。

- **牌桌规则** — 用一手牌检查行动顺序、筹码守恒和各座位能看到的牌。
- **求解器** — 补充一个能独立核算期望值的小例子。比较性能时，固定范围、下注树和硬件，同时给出耗时与收敛情况。
- **API** — 同步更新 [OpenAPI 规范](apps/arena-server/openapi.json)、客户端和接口测试。
- **界面** — 展示桌面端和移动端的效果。多人对战有改动时，用两个独立的浏览器会话分别检查双方视角。

请同步更新中英文指南。贡献内容采用 [MIT 许可证](LICENSE)。引入依赖、数据或素材时，请注明来源和许可证。
