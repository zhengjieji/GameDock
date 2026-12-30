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

## GameDock room visibility

The GameDock web client creates friend tables with `solo: false, listed: true`. Omit `listed` to keep the table off the lobby list. Solo tables stay hidden. When the host sees `listed` in the seat snapshot, they can send `{"action":"set_listing","seq":12,"listed":false}` before play or between cash hands. Replace `12` with the latest `seq`.

When joining from the GameDock lobby, pass the room instance ID as `listing` in the join request. If the table disappears, return to the lobby and choose again. Omit `listing` for a direct invitation or a manually entered room code.

## Preselect an action

While another player acts, `hand.pre_action.call_add` gives the chips needed to call, capped at your stack. If the price is zero, check `hand.pre_action.check`. A value of `true` lets you preselect a check. A value of `false` means you have already acted and can preselect a fold against a new bet or raise.

Keep the selection in the client. When `hand.legal` arrives, verify the hand, street and price before sending a regular command with the latest `seq`. Clear the selection on a disconnect or street change. Cancel a fixed call if the price changes and ask for confirmation before calling all in.

## Deal the next hand

Use `start` to deal the first hand. Between hands the server publishes `next_hand.deadline_ms` as a Unix timestamp in milliseconds. Display the countdown and wait for the new state. The server deals after ten seconds, even if the host takes no action. A null deadline means the clock is paused or the table needs more eligible players. When `next_hand.can_pause` is true, send `pause_next` or `resume_next` with the current `seq`. Resuming starts a fresh ten seconds.

## Top up a cash stack

Choose a target stack between `top_up.min` and `top_up.max`. A null minimum means the stack has reached the limit. Between hands, send `rebuy` with the target as `buy_in`. During a hand, reserve a one-time top-up for settlement. For example, on a live cash table with 800 chips in range, run the following in the connected client.

```js
const live = await client.state()
const reserved = await client.command(live.seq, 'reserve_rebuy', {
  buy_in: 800,
  rebuy_revision: live.top_up.revision
})
console.log(reserved.top_up.pending)
```

To change the target, repeat the command with the latest state. Use `buy_in: 0` to cancel an existing reservation. Each change advances your private `top_up.revision` while the table's `seq` stays the same. For the same seat and `seq`, ignore snapshots carrying an older revision.

Settlement adds only the shortfall. Read the updated stack from `players[me].stack`. For the hand result, find the seat index `i` whose `roster_index` equals `me` and use `hand.payouts[i] - hand.seats[i].paid`.

[OpenAPI specification](../apps/arena-server/openapi.json) · [Live schema](http://127.0.0.1:8787/api/openapi.json) · [Node.js SDK](../sdk/README.md)
