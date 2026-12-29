# PokerLab client

English · [简体中文](README.zh-CN.md)

Use Node.js 24 to connect to a local PokerLab server. The client uses built-in modules. Start the server and run these examples in a second terminal from `games/poker`.

```sh
node sdk/examples/seat_bot.cjs
```

The [bot](examples/seat_bot.cjs) follows a seat over WebSocket and plays one hand against a computer player. Change the blinds and buy-in in [table.json](examples/table.json). To compare two ranges, run the following in a Node.js REPL.

```js
const { Client } = require('./sdk/client.cjs')
const client = new Client()
const ranges = require('./sdk/examples/range-equity.json')
console.log(await client.study('range-equity', ranges))
```

Keep `client.ticket()` private when reconnecting. Exclude seat tokens from shared hands and logs. Use `client.suggest()` to evaluate a decision and `client.apply()` to commit it. `client.wait()` returns the job state. Read the result when the status is `done`.

[Solving and checkpoints](../docs/SOLVER.md) · [Replay and imports](REPLAY.md) · [API](../docs/API-QUICKSTART.md)
