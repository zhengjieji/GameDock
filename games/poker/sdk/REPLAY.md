# Hand review

English · [简体中文](REPLAY.zh-CN.md)

Run the examples in the PokerLab directory with Node.js 24. Start PokerLab on port 8787 for the review call.

## Review a decision

Pick the one-based frame number shown in the replay player. In this example the big blind bets 20 on the river. The review compares it with bets of 17 and 23.

```js
const {Client} = require('./sdk/client.cjs');
const {prepareReplay} = require('./sdk/replay.cjs');
const doc = require('./docs/examples/BB-replay.json');
const packet = prepareReplay(doc, 12, {
  include_to: [17, 23], seed: 42, max_samples: 64, budget_ms: 1500
});
console.log(packet.original, packet.request.include_to);
new Client().review(packet.request).then(result => console.table(result.actions));
```

`prepareReplay` checks the chip ledger and turn order locally. Only the request goes to the server. It contains your hole cards, the public board and earlier actions. The recorded action and the flag for assumed zero rake stay in the packet. Use `adaptive` with an optional `training_seed` for preflop training, or `response_check` to compare postflop call thresholds. The `explain` and `optimize_sizes` options are independent.

## Import a completed hand

```js
const {fromPhh, fromStars} = require('./sdk/history.cjs');
const {readFileSync} = require('node:fs');
const phh = fromPhh(readFileSync('hand.phh', 'utf8'), {hero: 1, scale: 1});
const cash = fromStars(readFileSync('hand.txt', 'utf8'), {scale: 100});
```

The display importer accepts one English PokerStars no-limit cash hand with a summary, or a flat PHH NT document with uniform antes and two blinds. Supply finishing stacks at showdown. Omit the zero-based hero index to watch as a spectator. The chip scale must convert each amount to a whole number. Imported hands use anonymous seat labels. Decision review requires the structured events and legal actions of a native PokerLab replay.

## Open Poker

`new Bridge({buyIn: 2000})` in [openpoker.cjs](openpoker.cjs) processes one decoded message at a time. Await `bridge.receive(event)` for the next reply or `null`. The default policy checks or folds. The optional `equityPolicy()` estimates equity locally against random hands. The public virtual-chip connection requires an explicit `publicLeague({optIn: true})` call and `OPENPOKER_API_KEY`. Tests run with synthetic events and a loopback estimator.
