# PokerLab

English · [简体中文](README.zh-CN.md)

Play no-limit Texas Hold’em with friends or bots, replay a hand, and study the decisions that changed its value. PokerLab runs locally with a Rust server, a browser interface and a Node.js SDK. Tables use play chips.

[Quick start](#quick-start) · [Practice a hand](docs/PRACTICE.md) · [Solver](docs/SOLVER.md) · [API](docs/API-QUICKSTART.md) · [Node.js SDK](sdk/README.md)

![Three players bet, go all in and settle a main pot and a side pot in PokerLab](docs/media/table.gif)

## Quick start

Install [Rust](https://rustup.rs/) 1.87 or later on Windows, macOS or Linux.

```sh
git clone https://github.com/zhengjieji/PokerLab.git
cd PokerLab
cargo run --release --locked -p pokerlab
```

Open [localhost:8787](http://127.0.0.1:8787/). The web interface is in Simplified Chinese. Choose **人机对战** (play against bots), set the blinds and buy-in, then select **开始对战** (start). You can enter the buy-in in chips or big blinds (BB).

Select **BB** at the table to enter bets in big blinds. PokerLab rounds to whole chips and shows the amount before you act. At blinds of 7/13, a raise to 2.25 BB commits a total of 29 chips. Switching units keeps that total.

After the first deal, the server starts the next hand automatically after a ten-second break. The host can deal early. Solo players can pause the countdown, and reviewing a hand pauses it automatically. At a multiplayer table, the next deal brings everyone back from review.

While another player acts, you can preselect a check, check/fold, fold or a call at the displayed price. Tap again to cancel. A new bet cancels a check, and a raise cancels a fixed call. Preselections expire at the end of the street. All-in calls always require confirmation.

At a cash table, choose **补充筹码** between hands or **预约补充筹码** during play. Enter the stack you want, up to the table maximum. A reservation adds only the difference after settlement and expires after one hand. It never reduces your winnings. Tournaments use fixed starting stacks.

Open the keyboard menu to enable or change shortcuts. **F** selects fold, **C** checks or calls, and **R** selects bet or raise. Use **1–4** to choose a preset size. Press **Enter** to confirm or **Esc** to cancel. All-in bets have a separate confirmation.

If you prefer Docker, run `docker compose up --build` from the PokerLab directory. Both options listen on localhost by default. To invite friends, follow the [private table guide](deploy/README.md).

The optional [game hub](https://github.com/zhengjieji/GameDock/blob/main/platform/README.md) shares sign-in with GuanDanLab and supports invitation codes, guest links and seat recovery across devices.

## Explore

| | What to try |
| --- | --- |
| [Table](http://127.0.0.1:8787/) | Set up 2–9 seats, mix players and bots, and customize bet sizes. |
| [Hand review](http://127.0.0.1:8787/#hand-review) | Replay a four-way pot, compare action EVs at each decision and retry a spot. |
| [Practice](http://127.0.0.1:8787/practice#flops) | Pick from 120 built-in flop spots. Choose an action or enter a mix, then compare frequencies and expected value (EV). |
| [Range analysis](http://127.0.0.1:8787/lab#ranges) | Compare two ranges on J♠ 8♥ 4♣. Select a hand in the 13×13 grid to inspect individual suit combinations. |

The postflop solver studies heads-up play with your ranges, bet sizes and optional capped rake. Multiway hand reviews use simulations and report uncertainty. See [how to read the results](docs/PRACTICE.md).

## Build with PokerLab

Use the [HTTP and WebSocket API](docs/API-QUICKSTART.md) or the [Node.js SDK](sdk/README.md) to run a solve or seat your own bot. With the server running, try a hand in a second terminal with Node.js 24 or later.

```sh
node sdk/examples/seat_bot.cjs
```

[Architecture](docs/ARCHITECTURE.md) · [Contributing](CONTRIBUTING.md) · [Security](SECURITY.md) · [MIT license](LICENSE)
