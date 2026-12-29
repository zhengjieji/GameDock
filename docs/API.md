# Local API

English · [简体中文](API.zh-CN.md) · [Rules](RULES.md) · [GuanDanLab](../README.md)

The default address is `http://127.0.0.1:8877`. `GET /api/health` returns the server version in `version`. All commands below use `POST /api/<command>` with a JSON object and `Content-Type: application/json`. The request limit is 16 KiB.

## Play the first turn

Start the server, then run this Python 3 example. It creates a solo table, plays the coach's first suggestion and leaves the table.

```python
import json
from urllib.request import Request, urlopen

def post(command, **args):
    req = Request("http://127.0.0.1:8877/api/" + command,
                  data=json.dumps(args).encode(),
                  headers={"Content-Type": "application/json"})
    with urlopen(req, timeout=10) as response:
        return json.load(response)

room = post("create", level=2, solo=True)
state = room["state"]
seat = {"code": state["code"], "token": room["token"]}
try:
    turn = dict(seat, seq=state["seq"])
    play = post("hint", **turn)[0]["play"]
    state = post("act", **turn, action="play", cards=play["cards"],
                 kind=play["kind"], high=play["high"])
    print(state["phase"], state["counts"])
finally:
    post("leave", **seat)
```

## Cards and arrangements

Card IDs are integers from 0 to 107. For `f = id % 54`, 52 and 53 are the small and big jokers. Otherwise the rank is `2 + f // 4` and the suit is `"CDHS"[f % 4]` (clubs, diamonds, hearts, spades). Identical faces in different decks have different IDs.

| Command | Request | Response |
| --- | --- | --- |
| `deal` | `{}` | Array of 27 random IDs |
| `resolve` | `level` (2–14), `cards` (1–27 distinct IDs) | All declarations using every selected card, or `[]` |
| `arrange` | Same, optional `mode` of `balanced`, `control` or `fewest` | `groups` of plays and `exact`, true when the minimum group count is proved |

These commands are independent of rooms. To keep a group locked, omit its cards from the arrangement request. A play contains `cards`, `kind`, `high` and `wild_as`. The last field lists substitutions in the order wild hearts appear in `cards`.

Kinds are `single`, `pair`, `triple`, `full`, `straight`, `tube` (three consecutive pairs), `plate` (two consecutive triples), `bomb`, `flush` (straight flush) and `kings` (four jokers). Use the returned `high` for the intended declaration. Runs use their high end. For singles and sets the level ranks at 15 and jokers at 16 and 17. The server checks plays against the current trick.

## Room commands

`create` and `join` return a private `token` and a seat-specific `state`. Share only `state.code` with friends. All subsequent room commands need `code` and `token`. Include the latest `state.seq` as `seq` except for `state` and `leave`.

| Command | Fields and result |
| --- | --- |
| `create` | Required `level` from 2 to 14. Optional `name`, `pace`, `solo` and `seconds`. Solo starts immediately. Otherwise the host opens a lobby. |
| `join` | Lobby `code`, optional `name` and either absolute `seat` (0–3) or `offset` (1–3 from the host, 2 for partner). Defaults to the opposite seat if free. |
| `state` | Read the current seat's state. |
| `start`, `next` | Host starts the game with bots filling empty seats, or advances from `round_end`. Returns state. |
| `pace` | Host sets `pace`, the delay in milliseconds for subsequent bot turns. Zero selects 850. Other values are clamped to 120–2400. Returns state. |
| `clock` | Host sets `seconds` in a lobby or during solo play. Returns state. |
| `pause` | Solo only. Send `paused: true` to freeze play or `paused: false` to resume. Returns state. |
| `act` | On your turn send `action` set to `play` with `cards`, `kind`, `high`, or `pass` with no cards. For `tribute` or `return`, send that action and one ID from `options` in the `cards` array. Returns state. |
| `hint` | On your solo turn during `play`, returns ranked suggestions. Each has `reason` and `play`, with `null` for a pass. |
| `review` | After settlement, returns one list of suggestions per decision in your `state.review`, also available as `state.advice`. |
| `leave` | Releases the seat and returns `{}`. The last human leaving closes the room. |

State includes `owner`, `me`, `names`, `humans`, `phase`, `level`, `pace`, `solo`, `code` and `seq`. After the lobby, read `hand`, `counts`, team `levels`, `round`, `turn`, `leader`, `top`, `events`, `trick`, `options`, `finish` and `winner`. Seats 0 and 2 form team 0. Seats 1 and 3 form team 1.

During `play`, a null `top` means a fresh lead. Each event has `seat`, `action`, optional play data in `play` and a target seat in `to` when applicable. Once play begins, `trick` indexes the most recent lead in `events`.

At `round_end` or `match_end`, each review entry records the position before your action, the event `index` and `actual` play (null for a pass). The coach uses the visible position and heuristics. Suggestions carry no win rates or EV. Read the review before starting another deal.

## Turn clocks

`seconds` sets the time for each human decision, including tribute and return. Use 0 for unlimited time or an integer from 5 to 180. Solo defaults to 0. Friend rooms default to 30 and lock the setting when the host starts play.

Each snapshot includes `seconds`, `paused`, the elapsed time `elapsed_ms`, total allowance `turn_ms` and time left `remaining_ms`. The last two are null between deals, in the lobby and on unlimited human turns. On a bot turn they describe that bot's delay. Animate locally from each snapshot with a monotonic clock. A snapshot with the same `seq` can carry a fresher time.

Only the server advances the game. Its clock keeps running through a disconnect. On timeout the server passes if possible, otherwise it leads or exchanges a legal card for that seat. The player retains their seat. The corresponding public event and any private review entry carry `timeout: true`. A double exchange still waits for both choices before revealing either card.

Pausing a solo table freezes the current turn, including bot turns. Resume before requesting a hint or acting. Enabling a limit on an untimed turn starts the countdown immediately. Changing an existing limit preserves time already spent. The server rejects a new limit if the turn has already used it up.

## Live updates and errors

Connect to `ws://127.0.0.1:8877/ws`. Within five seconds send one text frame with the JSON `code` and `token` object, using the exact code returned by the server. The stream sends full seat snapshots. Keep sending commands over HTTP. Browser clients should use the same origin as the table.

On **409**, refresh with `state` and reconsider the action against the new sequence. Invalid game commands return **400** with an `error` string. Rooms live in memory. A restart clears them, and six hours without a room change makes them eligible for cleanup.
