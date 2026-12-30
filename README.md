# GameDock

English · [简体中文](README.zh-CN.md)

GameDock is a self-hosted multiplayer lobby for friends. Find an open table by game, room code or host nickname. Start a room and share an invitation with friends, who can join as guests. Sign in on another device to return to your seat or replay a deal from your match history.

| Game | Players | Features |
| --- | --- | --- |
| [GuanDanLab](games/guandan/README.md) | 4 | Team play, hand arrangement, bots and four-seat review |
| [PokerLab](games/poker/README.md) | 2–9 | No-limit Hold'em, tournaments, hand review, practice and range analysis |
| [Dou Dizhu](games/cards/README.md) | 3 | Bidding, team play, bots and turn-by-turn replay |
| [Chinese Poker](games/cards/README.md) | 2–4 | Manual and suggested arrangements, optional specials and sweeps |

## Getting started

Follow the [hosting guide](platform/README.md) to run the four games on Windows, macOS or Linux. The Rust gateway includes Dou Dizhu and Chinese Poker. GuanDanLab and PokerLab run as separate Rust services and can also be used on their own.

Hosts can view active rooms, manage accounts and set resource limits in the admin console. See [operations and recovery](platform/README.md#operations) for the defaults.

## Development

The lobby loads game entries from a [catalog](platform/catalog.json). Follow the [integration guide](platform/EXTENDING.md) to add a cover, declare supported features and connect a game server. Dou Dizhu and Chinese Poker share a [rules crate](games/cards) and ship with the gateway.

Run the [platform tests](platform/README.md#verify) and the affected game's tests before submitting a change.

## License

GameDock and its games are distributed under the [MIT license](LICENSE).
