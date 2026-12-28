# Contributing to PokerLab

English · [简体中文](CONTRIBUTING.zh-CN.md)

Issues and pull requests are welcome in English or Chinese. For a rules or strategy question, a single hand often makes the best example. Include the blinds, starting stacks, action sequence and the result you expected. Use fictional players and remove room codes and tokens.

Please [report security issues privately](SECURITY.md).

## Run the tests

Use Rust 1.87 or later with `rustfmt` and `clippy`, and Python 3.11 or later. Run these commands from the repository root.

```sh
cargo fmt --all --check
cargo clippy --workspace --all-targets --locked -- -D warnings
cargo test --workspace --release --locked
cargo build --release --locked -p pokerlab
python tests/rooms.py -v
```

The room tests start a temporary server. Rebuild after editing the web app because the server embeds its assets.

### API and Python client

In a Python virtual environment, set `POKERLAB_BIN` to the server executable so the tests also exercise a local server.

```sh
export POKERLAB_BIN=target/release/pokerlab
```

In Windows PowerShell, use `$env:POKERLAB_BIN = "target/release/pokerlab.exe"` instead.

```sh
python -m pip install ./sdk
python tests/contracts.py
python sdk/test_sdk.py
python sdk/test_replay.py
```

### Web app

Use Node.js 20 or later. If you set `CHROME_BIN` to an installed Chrome executable, you can skip the Chromium download.

```sh
npm install --no-save --package-lock=false playwright
npx playwright install chromium
node tests/browser.cjs
```

## Open a pull request

Keep each change focused. Explain what users will see, how you tested it and any steps needed to reproduce the original problem.

- **Table rules** — Add a hand that checks the action order, chip totals and which cards each player can see.
- **Solver** — Include a small case with an independently checkable expected value. For performance comparisons, keep the ranges, betting tree and hardware fixed and report convergence alongside timing.
- **API** — Update the [OpenAPI specification](apps/arena-server/openapi.json), client and contract tests together.
- **Interface** — Show the change on desktop and mobile. For multiplayer changes, check both seats in separate browser sessions.

Keep English and Chinese guides in sync. Contributions use the [MIT license](LICENSE). Identify the source and license of any new dependencies, data or assets.
