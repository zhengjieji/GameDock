# GameDock

English · [简体中文](README.zh-CN.md)

GameDock is a self-hosted multiplayer lobby for friends. Find an open table by game, room code or host nickname. Start a room and share an invitation with friends, who can join as guests. Sign in on another device to return to your seat or replay a deal from your match history.

| Game | Players | Features |
| --- | --- | --- |
| [GuanDanLab](games/guandan/README.md) | 4 | Team play, hand arrangement, bots and four-seat review |
| [PokerLab](games/poker/README.md) | 2–9 | No-limit Hold'em, tournaments, hand review, practice and range analysis |

## Getting started

The gateway and both game servers are native Rust programs. Follow the [hub guide](platform/README.md) to host both games behind one sign-in. Each game also runs independently on Windows, macOS and Linux.

Hosts can view active rooms, manage accounts and set resource limits in the admin console. See [operations and recovery](platform/README.md#operations) for the defaults.

## Development

The lobby loads game entries from a [catalog](platform/catalog.json). Follow the [integration guide](platform/EXTENDING.md) to add a cover, declare supported features and connect a game server. Each game has its own Rust manifest, tests and release process.

Run the [platform tests](platform/README.md#verify) and the affected game's tests before submitting a change.

## License

GameDock, PokerLab and GuanDanLab are distributed under the [MIT license](LICENSE).
