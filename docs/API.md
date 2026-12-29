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
| `arrange` | `level`, unlocked `cards`, optional `mode`, `locked` and `played` | `groups` covers only `cards`. `exact: true` certifies the minimum group count for those cards. |
| `pick` | `level`, selected `cards`, target `kind` and `high` | Subsets of the same kind with greater strength. For fixed-length patterns only. |
| `remaining` | `level`, `seat`, remaining `cards`, public `played`, remaining `counts` for all four seats | A hand plan for an alternate play in review. |

These commands work without a room. For `arrange`, choose `balanced` (default) to reduce loose cards while keeping ways to regain the lead, `fewest` to minimize groups or `control` to preserve bombs and straight flushes.

```json
{"level":7,"cards":[0,54],"locked":[[1,2]],"played":[7,8],"mode":"balanced"}
```

- Send at least one unlocked card. `locked` is an array of piles, each with 1–10 IDs. Keep these piles on the client. Together with `cards` they can contain at most 27 cards.
- `played` is a flat array of IDs from earlier `play` events in this deal. Exclude exchanges. Both optional arrays default to `[]`. IDs must be unique across all three fields.

To pin a specific declaration for a wild card, supply `declarations` in `locked` order. Each item is `[kind, high]` or `null` for automatic interpretation. For example, at level 2 the pile `[4,8,12,16,2]` can be declared `["straight",6]` or `["flush",6]`.

Set `compare: true` on `arrange` to receive an `options` array instead. The requested mode comes first. Each option lists equivalent `modes`, playable `groups`, an `exact` flag and counts for `turns`, `singles`, `low_singles`, `low_pairs`, `bombs`, `flushes` and `kings`. Low groups have strength at most 10. Counts include playable locked piles. `unresolved` counts other locked piles excluded from the totals.

`straight_flushes` lists one playable example per suit and high card among the unlocked cards. It favors natural cards. To reserve one, move its IDs from `cards` into `locked`, append `["flush", high]` to the matching `declarations` and compare again.

Each entry in `recoveries` pairs a `lead` with a disjoint `reply`. Of the `possible` higher strengths of the same type that unseen cards could form, the reply beats `covered`. A pair qualifies when it covers at least half. These counts treat all unseen cards as one pool and do not measure odds.

An option’s `secure` array contains complete plays, including declared locks, that even the pooled unseen cards cannot beat. This test includes bombs, straight flushes and all four jokers. In balanced mode the search looks for a way to lead these groups before a final exposed play.

For `remaining`, send the position after the move. Derive `counts` from 27 cards per seat and the public plays. The counts plus the length of `played` must total 108. Optional `exchanges` contains the public transfers in order, each `[action, from, to, card_id]` with action `tribute` or `return`. Use its group metrics only.

A play contains `cards`, `kind`, `high` and `wild_as`. The last field lists substitutions in the order wild hearts appear in `cards`.

Kinds are `single`, `pair`, `triple`, `full`, `straight`, `tube` (three consecutive pairs), `plate` (two consecutive triples), `bomb`, `flush` (straight flush) and `kings` (four jokers). Use the returned `high` for the intended declaration. Runs use their high end. For singles and sets the level ranks at 15 and jokers at 16 and 17. The server checks plays against the current trick.

## Room commands

`hint` and `act` accept an optional `layout` of unlocked piles as arrays of card IDs. Send pinned piles separately in `locked`, with optional `declarations` in the same order as for `arrange`. The coach prefers an interchangeable copy outside the pins and can favor a similarly rated move of the same type to preserve them. A lock never prohibits a legal play. The coach can choose an intact pile if the declaration, rank composition, wild cards and straight flush options are equivalent. For a full house, the coach may also substitute a different kicker pair to keep a pile intact after comparing both remainders. The actual move always uses the IDs in `cards`.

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

## Seat state and review

State includes `owner`, `me`, `names`, `humans`, `phase`, `level`, `pace`, `solo`, `code` and `seq`. Seats 0 and 2 form team 0. Seats 1 and 3 form team 1. After the lobby, read `hand`, team `levels`, `round`, `turn`, `leader`, `top`, `options` and the following fields.

| Field | Meaning |
| --- | --- |
| `counts` | Four entries indexed by seat. Only `counts[me]` gives a live count. The other entries are `null`. |
| `can_beat` | Only present for the player facing a live `top`. `false` means even breaking up the hand yields no legal reply. The optional automatic pass is a client setting. |
| `reports` | Four public entries, initially `null`. The first play that leaves a seat with 1–10 cards sets its entry to that number. It stays fixed until the next deal, even after the player goes out. |
| `finish` | Seat IDs in finishing order. Show place instead of the report once a seat appears here. If partners take both top spots, only those two seats are listed. Otherwise settlement includes fourth place. |
| `winner` | Winning team ID, or `null` before settlement. |

During `play`, a null `top` means a fresh lead. Each entry in `events` has `seat`, `action`, `play` and `to` (target seat). Only the announcing play includes `event.report`. After the first lead, `trick` indexes the latest lead in `events`.

At `round_end` or `match_end`, pair `state.review[i]` with `state.advice[i]` for your plays and passes. Each decision captures `hand`, `seat`, `level`, `levels`, `leader`, `top`, `counts`, `reports` and `played` **before** the action. The same seat privacy rules apply. `index` points to the action in `events`, and `actual` is the play or `null` for a pass.

A decision also includes the trick start index `trick` and an `assessment` for the move you made. Both assessments and suggestions include `plan`. Its `role` is `run`, `support`, `block` or `develop`. The estimated partition after the move has `turns` groups, including `weak` loose singles, `bombs` of all types and `controls` likely to win the lead. The `secure` subset rules out an opposing reply given public cards and hand sizes. `endgame` indicates use of a bounded finish search.

A decision with playable locked piles stores them in `pins` as resolved plays. A move releases the piles it touches. Other piles retain their cards and declarations in the remaining hand. To evaluate a new move with `remaining`, send the intact piles in `locked` and `declarations`. Exclude them from `cards` but include them in `counts`. The response covers the whole remaining hand.

Each suggestion and assessment includes `groups` and `exact` alongside `plan`. These groups cover every physical card left after the action once, including the entire hand for a pass. `groups.length` equals `plan.turns`. The service compares a short arrangement with a balanced one to preserve control and secure finishes. Only `exact: true` certifies a minimum group count. `remaining` returns the same groups and flag alongside the plan fields at the top level. After a full house, `available_flush` can identify an alternative straight flush that uses cards in the displayed groups. Do not count it twice.

Suggestions use your cards and public actions before `index`. The coach infers remaining counts from those plays. It ranks moves without estimating win rates or EV. Read the review before starting the next deal.

## Turn clocks

`seconds` sets the time for each human decision, including tribute and return. Use 0 for unlimited time or an integer from 5 to 180. Solo defaults to 0. Friend rooms default to 30 and lock the setting when the host starts play.

Each snapshot includes `seconds`, `paused`, the elapsed time `elapsed_ms`, total allowance `turn_ms` and time left `remaining_ms`. The last two are null between deals, in the lobby and on unlimited human turns. On a bot turn they describe that bot's delay. Animate locally from each snapshot with a monotonic clock. A snapshot with the same `seq` can carry a fresher time.

Only the server advances the game. Its clock keeps running through a disconnect. On timeout the server passes if possible, otherwise it leads or exchanges a legal card for that seat. The player retains their seat. The corresponding public event and any private review entry carry `timeout: true`. A double exchange still waits for both choices before revealing either card.

Pausing a solo table freezes the current turn, including bot turns. Resume before requesting a hint or acting. Enabling a limit on an untimed turn starts the countdown immediately. Changing an existing limit preserves time already spent. The server rejects a new limit if the turn has already used it up.

## Live updates and errors

Connect to `ws://127.0.0.1:8877/ws`. Within five seconds send one text frame with the JSON `code` and `token` object, using the exact code returned by the server. The stream sends full seat snapshots. Keep sending commands over HTTP. Browser clients should use the same origin as the table.

On **409**, refresh with `state` and reconsider the action against the new sequence. Invalid game commands return **400** with an `error` string. Rooms live in memory. A restart clears them, and six hours without a room change makes them eligible for cleanup.
