# How PokerLab works

English · [简体中文](ARCHITECTURE.zh-CN.md) · [PokerLab](../README.md)

One Rust process serves the browser app, hosts tables and runs analysis jobs. The browser and [Python client](../sdk/README.md) use the same [HTTP and WebSocket API](API-QUICKSTART.md). The server embeds the web assets at compile time, so rebuilding the server also updates the interface.

## From a bet to the next decision

1. The client submits an action with a seat token and the latest table sequence number.
2. The [server](../apps/arena-server/src/main.rs) checks the seat and sequence. [arena-core](../crates/arena-core/src/lib.rs) applies the betting rules, tracks each player's contributions and settles pots in integer chips.
3. The server sends a separate view to each seat over WebSocket. A stale command needs a fresh view before the client can act again.
4. [arena-bots](../crates/arena-bots/src/lib.rs) chooses actions using information available to the acting seat. To try a custom policy, edit the [example bot](../sdk/examples/seat_bot.py).

Rooms live in memory by default. The [private deployment](../deploy/README.md) adds accounts and encrypted room snapshots. Each state directory has a single writer. The host controls the deck and must be trusted by the players.

## Analysis

| Component | Responsibility |
| --- | --- |
| [postflop-solver](../crates/postflop-solver/src/lib.rs) | Heads-up game trees, weighted ranges, CFR+ and DCFR, best responses and checkpoints |
| [river-solver](../crates/river-solver/src/lib.rs) | A smaller river model with one bet size |
| [strategy-engine](../crates/strategy-engine/src/lib.rs) | Preflop strategy, equity, tournament payouts and simulated matches |
| [Web app](../apps/web) | Table animation, replays, range grids and practice feedback |

In a [postflop solve](SOLVER.md), the server queues a job and returns its ID. The client can fetch individual nodes, examine a specific hand or save a checkpoint. The embedded practice library includes the flop decisions, so the first exercise opens without a separate solver run.

For the original training data and validation code, see the [practice assets](../apps/arena-server/src/jobs/practice/pack), [example inputs](examples/) and [reference cases](benchmarks/). Run `python tests/pack_flops.py --offline` to verify the bundled flop data.
