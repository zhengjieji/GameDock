# How PokerLab works

English · [简体中文](ARCHITECTURE.zh-CN.md) · [PokerLab](../README.md)

One Rust process serves the browser app, hosts tables and runs analysis jobs. The browser and [Python client](../sdk/README.md) use the same [HTTP and WebSocket API](API-QUICKSTART.md). The server embeds the web assets at compile time, so rebuilding the server also updates the interface.

## From a bet to the next decision

1. The client submits an action with a seat token and the latest table sequence number.
2. The [server](../apps/arena-server/src/main.rs) checks the seat and sequence. [arena-core](../crates/arena-core/src/lib.rs) applies the betting rules, tracks each player's contributions and settles pots in integer chips.
3. The server sends a separate view to each seat over WebSocket. A stale command needs a fresh view before the client can act again.
4. [arena-bots](../crates/arena-bots/src/lib.rs) chooses actions using information available to the acting seat. To try a custom policy, edit the [example bot](../sdk/examples/seat_bot.py).

Rooms live in memory by default. The [private deployment](../deploy/README.md) adds accounts and encrypted room snapshots. Each state directory has a single writer. The host controls the deck and must be trusted by the players.

## Shared sign-in and multiplayer rooms

Set `POKERLAB_PLATFORM_KEY_FILE` to use a trusted local gateway. Bind PokerLab to loopback and keep the gateway's 32-byte random key (64 hex characters) separate from the snapshot key. The gateway authenticates the browser, replaces incoming identity headers and closes streams when a session ends. Every API request and WebSocket upgrade requires the gateway key. Guest access is limited to the invited room.

A player can hold one seat at a time. Opening the game on another device resumes that seat. The private gateway endpoint `GET /api/platform/resume` checks the signed-in identity without refreshing its presence. Both the seat ticket and the matching identity are required to view cards or act.

| Event | What happens |
| --- | --- |
| No heartbeat for 15 seconds | The player appears offline. New cash hands skip offline seats. The first tournament deal waits for everyone. |
| Host offline for 60 seconds | An online player takes over. The host can also transfer the role between hands. |
| A multiplayer turn reaches 60 seconds | The server checks if possible and folds otherwise. |
| A player stays offline for 5 minutes | After settlement the server releases the cash seat or assigns a bot to the tournament seat. |
| Everyone disconnects | The room expires after 5 minutes. The last player leaving explicitly closes it immediately. |
| No seat or game changes before the first deal for 30 minutes | The waiting room closes even if a browser is still connected. |

Between hands, the host can remove a player from a cash table or a tournament that has yet to start. Removed identities cannot rejoin that room. The gateway revokes outstanding invitations when it receives the removal response.

## Analysis

| Component | Responsibility |
| --- | --- |
| [postflop-solver](../crates/postflop-solver/src/lib.rs) | Heads-up game trees, weighted ranges, CFR+ and DCFR, best responses and checkpoints |
| [river-solver](../crates/river-solver/src/lib.rs) | A smaller river model with one bet size |
| [strategy-engine](../crates/strategy-engine/src/lib.rs) | Preflop strategy, equity, tournament payouts and simulated matches |
| [Web app](../apps/web) | Table animation, replays, range grids and practice feedback |

In a [postflop solve](SOLVER.md), the server queues a job and returns its ID. The client can fetch individual nodes, examine a specific hand or save a checkpoint. The embedded practice library includes the flop decisions, so the first exercise opens without a separate solver run.

For the original training data and validation code, see the [practice assets](../apps/arena-server/src/jobs/practice/pack), [example inputs](examples/) and [reference cases](benchmarks/). Run `python tests/pack_flops.py --offline` to verify the bundled flop data.
