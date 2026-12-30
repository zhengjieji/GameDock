# Adding a game

English · [简体中文](EXTENDING.zh-CN.md)

Start with the [catalog](catalog.json). Each entry describes a game on an operator-controlled subdomain. The home page, room finder, game selector, history and admin console use the same registry. To keep an unfinished game private, leave it out of the catalog.

## Register a service

```json
{
  "id": "board",
  "name": "棋类",
  "title": "Board",
  "min": 2,
  "max": 2,
  "capabilities": ["rooms", "history", "replay"],
  "adapter": "standard",
  "port": 8901,
  "socket": "/ws",
  "storagePrefixes": ["board."]
}
```

Add an entry to a copy of the catalog. Pass it to the hub with `--catalog`, configure HTTPS for the exact new subdomain and restart the hub. In this example `board.games.example.org` maps to the hub, which connects to the game on loopback port 8901. The ID is stable across releases. Changing it splits existing records. Min and max count people, excluding bots.

- **Presentation** — The catalog renders a generic cover when no artwork matches. To add a cover, supply an `art` key, create a matching `art-KEY` template in [index.html](web/index.html) and scope its styles by `data-art`. A custom metric renderer can extend [history.js](web/history.js). Keep the generic path tested.
- **Navigation** — Serve an HTML page with a `<head>` tag. The hub injects [client.js](web/client.js) before game scripts. Use `GameHub.home()`, `account()`, `invite(code)` and `logout()`. Consume `#join=CODE` and `#replay=ID` on entry, then clear the fragment. A room code identifies a room. Check access on the server.
- **Adapters** — [catalog.rs](src/catalog.rs) turns capacity-changing actions into admissions. Standard servers implement POST `/api/create` with an optional integer `bots` and POST `/api/join` with `code`. Register an adapter for other mutations such as adding bots. Reserve capacity before accepting a command. Handle reconnects as existing seats.

### Shared header

Call `GameHub.mountHeader({host, title, nav, tools, beforeNavigate})` on each game entry screen. Provide a header element and arrays of existing navigation and tool elements. Mark the current item with `aria-current="page"`. The hub supplies the account menu, permissions and lobby link. Return `false` from the optional async `beforeNavigate(destination)` to cancel a transition. A seated game can keep its own compact controls.

Use `GameHub.name` when seating a player. Listen for `gamedock:profile` to refresh a suggested name without changing an occupied seat. Call `GameHub.history()` when closing a replay opened from personal history.

Register the game's web directory in [build.rs](build.rs). Call `GameHub.setUpdateWindow(true)` when a reload can preserve the player's seat and work. Pass `false` before a deal, action, dialog or review. Updates start disabled. Keep the window closed during a room version vote.

## Server contract

The gateway supplies the trusted platform key, user ID, role, percent-encoded display name and optional guest room in the `X-Platform-*` headers. Reject direct requests and strip identity headers from client traffic. Only the private service identity `dock_service` with a valid key, member role and no guest scope may call the last four routes.

| Route | Response or input |
| --- | --- |
| GET `/api/platform/resume` | Return `active:false` or the calling player's room code, seat token, host status and `can_join`. A lookup must not count as a heartbeat. |
| GET `/api/platform/rooms` | Return `rooms` and optional `solves`. Each live room has a unique instance ID, six-character code, phase, capacity, solo flag, admission status and occupied seats. |
| POST `/api/platform/close` | Match both `code` and `id`. Notify occupants and close. Never act on a reused code alone. |
| GET `/api/platform/results` | Return a bounded `results` batch with stable IDs and end times in Unix seconds. Preserve each participant's original identity. |
| POST `/api/platform/ack` | Remove acknowledged `ids`. Accept retries. Retain results until the hub commits the transaction. |

For public rooms, report `listed:true` and an optional `blocked` array of user IDs on the trusted rooms endpoint. Omitted flags keep older rooms private. Restrict listing changes to the registered host. A link from the lobby includes `listing=<instance ID>` in its fragment. Forward that value to the join request and verify the instance, visibility and seat availability together before seating the player.

Use `waiting`, `playing`, `between` and `finished` for public phases. Each occupied seat reports `uid`, `name`, `seat`, `online`, `bot` and `host`. Never put hidden game state in the room directory.

Each result supplies `id`, `room`, `ended`, and `players` with seat, identity, name, bot, win and signed delta. Include rank and team where appropriate. A game can provide `replays` indexed by user ID. Exports must already be filtered for that player. [history.rs](src/history.rs) verifies ownership again on read.

## Acceptance

Register a third game on a test domain. Verify that its cover, filters and join action appear without a change to the home page. Exercise concurrent admission, disconnect, transfer, rejected guest access, closing a reused code, retry after a lost acknowledgement, and cross-account replay denial. External clients can use a separate adapter service for readiness and launch. Only accept authoritative results for competitive statistics.
