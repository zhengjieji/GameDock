# Dou Dizhu and Chinese Poker

English · [简体中文](README.zh-CN.md)

Open either game in [GameDock](../../README.md). Choose a solo game or invite friends. The host can fill empty seats with bots. A solo game is private. A friend room is listed for members unless its host turns off listing.

## Dou Dizhu

Three players each receive 17 cards. Bid 1, 2 or 3, raising the current bid, or pass. The highest bidder takes the three bottom cards and leads. Three passes trigger a redeal. Tap cards or drag across a range to select them. The hint button selects a play or highlights pass.

Straights start at five ranks, consecutive pairs at three, and consecutive triples at two. Runs stop at ace. Each triple can carry one single or a distinct pair. Four of a kind with two singles or two pairs is an ordinary play. Bombs and the two jokers played together double the stakes. A landlord win without a farmer play or a farmer win after the landlord's opening play alone doubles the stakes again. The landlord pays or receives both shares.

Bots weigh high cards and how quickly they can play out their hand when bidding. Hints and bots track the public bottom cards, plays and hand sizes to decide when to feed a partner or block the landlord. With nine cards or fewer left across the table, they search possible deals within a fixed budget. The result is an estimate. Neither bots nor hints read another player's hand.

## Chinese Poker

Choose two to four seats. Select cards and tap a row, or drag to place them. You can swap cards between rows and undo moves. Once all 13 cards are in place, tap a suggested layout to try it. The table flags rows that are out of order. The server checks all 13 cards and the row order before accepting a submission. Other players see only who has submitted until everyone finishes.

The front has three cards and cannot outrank the middle five. The back five must be at least as strong as the middle. Ties are pushes and suits do not break ties. Aces can be low in A–5. Each row normally pays one point.

| Winning hand | Front | Middle | Back |
| --- | ---: | ---: | ---: |
| Three of a kind | 3 | 1 | 1 |
| Full house | — | 2 | 1 |
| Four of a kind | — | 8 | 4 |
| Straight flush | — | 10 | 5 |

Hosts can independently enable sweeps and specials. Winning all three rows against one player doubles that result. Sweeping all three opponents at a four-seat table quadruples each result instead. A declared special beats an ordinary layout and pays a fixed amount without sweep multipliers. Tied specials push. The in-game rules list all 13 specials in descending order.

The suggestion engine checks all 72,072 row assignments and shows up to four legal layouts. It removes any layout that another matches or beats in every row. To estimate points, it combines a reference set of simulated layouts with samples drawn from the 39 cards outside your hand. The same scoring rules apply in simulation and at the table. A bot can decline a special if an ordinary split looks more profitable.

## Development

The Rust [gateway](../../platform/README.md) serves the games on the `ddz` and `sss` subdomains. The rules crate has no networking or database dependencies. To test from the repository root, build the services and configure Playwright as in the hosting guide.

```sh
cargo test --release --locked --manifest-path games/cards/Cargo.toml
node platform/tests/stack.cjs --script card-rooms.cjs
```

### Compare strategies

After the Rust tests, run `node games/cards/tests/compare/run.mjs` from a checkout containing commit `524d62c`. Add `--quick` for a smoke test. The script builds that revision in a temporary directory using the local Cargo cache. It checks saved deals for compatibility and reports results and latency.

- Dou Dizhu uses 4,096 deals. The first bidder takes the landlord role for three points. The two versions switch sides on the same deal, so bidding is excluded.
- Chinese Poker uses 400 deals each at two and three seats and 1,000 at four seats. Only one seat changes strategy at a time. The reference version scores both layouts with the default rules.

Rule references include the [JJ bidding rules](https://www.jj.cn/news/320/20110920103700018196.shtml) and [Chinese Poker variants](https://www.i3kgame.com/%E5%8D%81%E4%B8%89%E6%B0%B4.html). The scoring tables above describe the house rules used here.
