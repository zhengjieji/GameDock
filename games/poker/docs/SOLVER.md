# Heads-up postflop solver

English · [简体中文](SOLVER.zh-CN.md)

PokerLab solves a heads-up game for two weighted ranges, an effective stack and a fixed set of bet sizes. Starting on the flop or turn, it evaluates every legal runout. The default is CFR+ on the CPU. Set `algorithm` to `"dcfr"` for discounted CFR.

## Cash game rake

In **双人牌局**, click **无抽水** to set a percentage and a per-hand cap. For 5% capped at 10 chips, send `"rake_bps": 500, "rake_cap": 10` with your solve. Use `cpu` or `auto`. Omitting both fields keeps rake off.

The solver returns uncalled chips, then deducts the fee once from the matched pot, rounding down before applying the cap. If the pot is 100 and a bet of 100 wins uncontested, the winner earns 95. A called bet makes the pot 300 and the fee 10. Ties split the net pot equally, including fractional chips. Actual tables award an odd chip by seat order.

With rake, the returned `expected_rake` plus both root EVs equals the starting pot, up to floating-point error. The fee can vary by action. Check `gap` for the gains from unilateral best responses to the actual strategies. Convergence guarantees for a zero-sum game do not carry over to variable rake.

## Edit a range

[Open the range editor](http://127.0.0.1:8787/lab). Pick a board and choose the player to edit. Set a weight, then drag across the grid to paint several hands. Use **查看** to inspect suited combinations without changing them. Undo a stroke with Ctrl+Z or ⌘Z.

To enter a range directly, expand **范围文本**. Try `QQ+ A5s-A2s:50% AK AsKd:0.25`. This selects queens or better, half of each suited wheel ace and every ace-king combination. The final entry changes A♠ K♦ to 25%. Later entries take precedence. The solver excludes hands blocked by the board.

![The board, bet sizes and weighted hand grid in the range editor](media/ranges.png)

## How often should you bluff?

On A♣ A♥ K♣ K♦ 2♦, the first player (OOP) holds either four aces or 3♣ 4♣ with equal probability. The second player (IP) always holds four kings. Both have 100 chips left in a 100-chip pot. A bet puts the entire stack in.

[Start the server](API-QUICKSTART.md) and [open the Node.js client guide](../sdk/README.md). Run this example with a Node.js 24 REPL.

```js
const { Client } = require('./sdk/client.cjs')
const client = new Client()
const job = await client.submit({
  board: ['Ac','Ah','Kc','Kd','2d'],
  oop: ['AsAd','3c4c'], ip: ['KsKh'],
  pot: 100, stack: 100, bets: [100],
  iterations: 2000, save_checkpoint: true
})
const { result } = await client.wait(job)
console.log(result.oop_ev, result.gap)
const root = result.nodes[0]
for (const hand of root.combos) {
  root.actions.forEach((a, i) =>
    console.log(hand.combo, a.label, hand.strategy[i], hand.action_ev[i]))
}
```

## Read the result

OOP shoves almost every time with four aces and about half the time with 3♣ 4♣. That makes one in three shoves a bluff. IP pays 100 to contest a final pot of 300, so calling and folding have nearly equal value. OOP earns about **75 chips** on average across both hands.

- For each hand, `strategy` and `action_ev` follow the order of `actions`. The former gives action probabilities and the latter gives expected values in chips measured from the start of the solve.
- `gap` adds the gains each player could make by switching to a best response while the other keeps their strategy. Here it is about **0.033 chips** after 2,000 iterations. It measures convergence within the configured tree.
- To change the game, set `bets` to `[50, 100]` for half-pot and pot-sized bets, or give a hand a relative weight such as `{"combo": "3c4c", "weight": 0.5}`. A plain hand has weight 1.

For a decision on any street, compare the values in `action_ev` under the saved strategy. To see what changes if you also optimize your later decisions, look up the same node and hand in `flop_quality`, `turn_quality` or `river_quality`. Each row holds the hand, its own path probability and the best continuation EV for each action. The opponent keeps playing the saved strategy.

When a holding conflicts with every possible opposing hand, its row has zero `reach` and null EVs. Skip it for training and strategy recommendations. The remaining hands keep their relative weights. At least one legal pairing must exist.

For all-ins before the river, the CPU solver can reuse win-minus-loss counts across iterations. Each legal pair has 44 possible river cards on the turn and 45 × 44 ordered runouts on the flop. For up to 8,192 pairs before card removal, the solver caches these counts and applies the current reach probabilities on each pass. Wider ranges use the same rank sweeps as the river.

## Heads-up push or fold

The trainer requests `refine: true` from `POST /api/study/hu_jam`. After CFR+, the solver tries to equalize the action EVs of up to eight mixed hand classes per player. It checks the sum of best-response gains across all 169 classes for both players. It returns `refined: true` only if this sum improves and is at most 10⁻¹² BB in the check. Otherwise it keeps the CFR+ average. The API defaults to the original CFR+ average. This model allows only a shove or fold from the small blind and a call or fold from the big blind, with no rake.

For a multiway all-in with known hands, `POST /api/study/showdown` calculates payouts and side pots for two to nine seats. Multiway decision reviews use simulations. The equilibrium solver covers two players.

## Save and resume

The example requests a checkpoint so you can keep the training state across server restarts. Run the following in the same Node.js session. Choose a fresh filename for each save.

```js
const fs = require('node:fs')
fs.writeFileSync('river.rrcp', await client.checkpoint(job), { flag: 'wx' })
const resumed = await client.resumeCheckpoint(fs.readFileSync('river.rrcp'), 4000)
const updated = await client.wait(resumed.id)
console.log(updated.result.iterations, updated.result.gap)
```

The target is **4,000 total iterations**, so this adds 2,000. If the server still holds the completed job, `client.resumeJob(job, 4000)` returns a new job handle without transferring the file. Download checkpoints before stopping the server. Each file contains both ranges and the learned strategies.

## Reproduce the measurements

Run from the PokerLab directory. The [river test](../crates/postflop-solver/tests/river_oracle.rs) prices all actions and best responses from a hand-written 4 × 5 payoff table. With a pot of 100, the gap fell from 46.609 chips after one iteration to 0.00086 with CFR+ and 0.00157 with DCFR after 2,000. The [flop test](../crates/postflop-solver/src/tests/showdown.rs) enumerates 1,980 ordered runouts per legal pairing and checks the weighted payouts for both players.

```sh
cargo test --release --locked -p postflop-solver --test river_oracle -- --nocapture
cargo test --release --locked -p postflop-solver --lib tests::showdown
cargo run --release --locked -p postflop-solver --example solve_time
```

The [timing example](../crates/postflop-solver/examples/solve_time.rs) measures a full CPU solve with one thread, DCFR and root-only output. Precomputing the win and loss boundaries for each river hand avoids repeated rank comparisons. Both versions returned identical OOP EV and gap on these inputs.

| Starting street | Hands per player | Iterations | [1017804](https://github.com/zhengjieji/PokerLab/commit/101780463adf03bdbe087bb483087fd458df48ec) | Cached boundaries |
| --- | ---: | ---: | ---: | ---: |
| Flop | 8 | 15 | 174.45 ms | 152.51 ms |
| Turn | 80 | 100 | 155.21 ms | 123.10 ms |
| River | 40 | 6,000 | 154.40 ms | 133.37 ms |
| River | 1,081 | 500 | 361.75 ms | 305.27 ms |

Medians of nine alternating runs per build on an Intel Core i9-14900K, Windows x64, Rust 1.87 GNU. Copy the same example into the earlier checkout to compare. Results depend on the tree and hardware. Timing excludes compilation, HTTP and rendering.

## Developer references

- [Rust API](../crates/postflop-solver/src/lib.rs) · Call `postflop_solver::solve(&input)` with a `serde_json::Value`. Omit the server option `save_checkpoint`. Use `solve_with_checkpoint` for direct access to training state.
- [HTTP schema](../apps/arena-server/openapi.json) · For larger trees, preview the resource budget with `POST /api/jobs/estimate` before submitting to `POST /api/jobs`.
