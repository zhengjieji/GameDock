# Dou Dizhu and Chinese Poker

English · [简体中文](README.zh-CN.md)

Open either game in [GameDock](../../README.md). Choose a solo game or invite friends. The host can fill empty seats with bots. A solo game is private. A friend room is listed for members unless its host turns off listing.

## Dou Dizhu

Three players each receive 17 cards. Bid 1, 2 or 3, raising the current bid, or pass. The highest bidder takes the three bottom cards and leads. Three passes trigger a redeal. Tap cards or drag across a range to select them. The hint button selects a play or highlights pass.

Straights start at five ranks, consecutive pairs at three, and consecutive triples at two. Runs stop at ace. Each triple can carry one single or a distinct pair. Four of a kind with two singles or two pairs is an ordinary play. Bombs and the two jokers played together double the stakes. A landlord win without a farmer play or a farmer win after the landlord's opening play alone doubles the stakes again. The landlord pays or receives both shares.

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

The suggestion engine checks all 72,072 row assignments. It discards fouls and any layout another layout matches or beats in every row. It ranks the remaining choices by estimated row strength and royalties, then shows up to four ways to play your hand. It uses only your cards.

## Development

The Rust [gateway](../../platform/README.md) serves the games on the `ddz` and `sss` subdomains. The rules crate has no networking or database dependencies. To test from the repository root, build the services and configure Playwright as in the hosting guide.

```sh
cargo test --release --locked --manifest-path games/cards/Cargo.toml
node platform/tests/stack.cjs --script card-rooms.cjs
```

Rule references include the [JJ bidding rules](https://www.jj.cn/news/320/20110920103700018196.shtml) and [Chinese Poker variants](https://www.i3kgame.com/%E5%8D%81%E4%B8%89%E6%B0%B4.html). The scoring tables above describe the house rules used here.
