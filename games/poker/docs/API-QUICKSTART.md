# PokerLab API quickstart

English · [简体中文](API-QUICKSTART.zh-CN.md)

PokerLab uses HTTP for analysis and table commands. WebSocket clients receive a live view of their seat.

## Start a local server

Run this command from the PokerLab directory with Rust 1.87 or later.

```sh
cargo run --release --locked -p pokerlab
```

Open [the health endpoint](http://127.0.0.1:8787/api/health) to check the server version. Run the examples from a second terminal in the same directory.

## Compare two ranges

The [sample request](../sdk/examples/range-equity.json) compares two weighted ranges on J♠ 8♥ 4♣. Use `curl.exe` in Windows PowerShell.

```sh
curl -fsS -H "Content-Type: application/json" --data-binary "@sdk/examples/range-equity.json" http://127.0.0.1:8787/api/study/range-equity
```

The out-of-position player (`oop`) has **47.72%** showdown equity and the in-position player (`ip`) has **52.28%**. One pairing uses A♠ twice, leaving five legal pairs of hands. The server evaluates 990 turn–river combinations per pair. The `next` array shows each possible turn card, its probability and both players’ equity given that card.

To compare bets instead, see the [Node.js solver example](../sdk/README.md).

## Connect to a table

In a Node.js 24 REPL, create a table with one bot, list the players and leave.

```js
const { Client } = require('./sdk/client.cjs')
const client = new Client()
await client.create(require('./sdk/examples/table.json'))
const view = await client.state()
console.log(view.players.map(player => player.name))
await client.command(view.seq, 'leave')
```

Each command includes the latest table version (`seq`). If the server returns HTTP 409, refresh the state and check which actions are still legal.

For live updates, connect to `ws://127.0.0.1:8787/api/ws`. Send `room` and `token` as a JSON object in the first text frame. Each subsequent message contains a full seat snapshot. The [bot example](../sdk/examples/seat_bot.cjs) plays a complete hand.

On servers with accounts, sign in at `POST /api/auth/session`. Pass the returned session in the `X-Session` header and include `session` in the first WebSocket message. Use HTTPS and WSS for remote connections. Keep session and seat tokens private.

[OpenAPI specification](../apps/arena-server/openapi.json) · [Live schema](http://127.0.0.1:8787/api/openapi.json) · [Node.js SDK](../sdk/README.md)
