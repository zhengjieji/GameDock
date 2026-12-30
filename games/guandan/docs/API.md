# Local API

English · [简体中文](API.zh-CN.md) · [Rules](RULES.md) · [GuanDanLab](../README.md)

The default address is `http://127.0.0.1:8877`. `GET /api/health` returns the server version in `version`. All commands below use `POST /api/<command>` with a JSON object and `Content-Type: application/json`. The request limit is 16 KiB.

## Play the first turn

Start the server, then save this example as `play.mjs` and run `node play.mjs` with Node 22 or later. It creates a solo table, plays the coach's first suggestion and leaves the table.

```js
async function post(command, args) {
  const response = await fetch("http://127.0.0.1:8877/api/" + command, {
    method: "POST",
    headers: {"Content-Type": "application/json"},
    body: JSON.stringify(args),
    signal: AbortSignal.timeout(10000)
  });
  if (!response.ok) throw Error(await response.text());
  return response.json();
}

const {state, token} = await post("create", {level: 2, solo: true});
const seat = {code: state.code, token};
try {
  const turn = {...seat, seq: state.seq};
  const [{play}] = await post("hint", turn);
  const next = await post("act", {...turn, action: "play", ...play});
  console.log(next.phase, next.counts);
} finally {
  await post("leave", seat);
}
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

- Send at least one unlocked card. `locked` is an array of piles, each with 1–10 IDs. Keep these piles on the client. For `arrange`, `cards` and all locked piles together can contain up to 28 cards, including a tribute you just received. The hand limit for `resolve`, `pick` and `remaining` stays at 27.
- `played` is a flat array of IDs from earlier `play` events in this deal. Exclude exchanges. Both optional arrays default to `[]`. IDs must be unique across all three fields.

To pin a specific declaration for a wild card, supply `declarations` in `locked` order. Each item is `[kind, high]` or `null` for automatic interpretation. For example, at level 2 the pile `[4,8,12,16,2]` can be declared `["straight",6]` or `["flush",6]`.

Set `compare: true` on `arrange` to receive an `options` array instead. The requested mode comes first. Each option lists equivalent `modes`, playable `groups`, an `exact` flag and counts for `turns`, `singles`, `low_singles`, `low_pairs`, `bombs`, `flushes` and `kings`. Low groups have strength at most 10. Counts include playable locked piles. `unresolved` counts other locked piles excluded from the totals.

`straight_flushes` lists one playable example per suit and high card among the unlocked cards. It favors natural cards. To reserve one, move its IDs from `cards` into `locked`, append `["flush", high]` to the matching `declarations` and compare again.

Each entry in `recoveries` pairs a `lead` with a disjoint `reply`. Of the `possible` higher strengths of the same type, the reply beats `covered`. A pair qualifies when it covers at least half. These are counts of distinct strengths.

An option’s `secure` array contains complete plays that neither opponent could beat, including declared locks. This test includes bombs, straight flushes and all four jokers. In balanced mode the search looks for a way to lead these groups before a final exposed play.

For `arrange`, include `seat` and `counts` after exchanges to estimate each opponent's replies separately. Omit them to pool all unaccounted cards. For `remaining`, include both fields and use the position after the move. Start each seat at 27 cards and subtract public plays. The counts plus the length of `played` must total 108. Include locked cards in the player's count.

Both endpoints accept public transfers in `exchanges`, in order, each `[action, from, to, card_id]` with action `tribute` or `return`. For resistance, send `jokers` instead, with the two seats that revealed cards 53 and 107 in that order. Only use events up to the decision.

A play contains `cards`, `kind`, `high` and `wild_as`. The last field lists substitutions in the order wild hearts appear in `cards`.

Kinds are `single`, `pair`, `triple`, `full`, `straight`, `tube` (three consecutive pairs), `plate` (two consecutive triples), `bomb`, `flush` (straight flush) and `kings` (four jokers). Use the returned `high` for the intended declaration. Runs use their high end. For singles and sets the level ranks at 15 and jokers at 16 and 17. The server checks plays against the current trick.

## Room commands

`hint` and `act` accept an optional `layout` of unlocked piles as arrays of card IDs. Send pinned piles separately in `locked`, with optional `declarations` in the same order as for `arrange`. The coach prefers an interchangeable copy outside the pins and can favor a similarly rated move of the same type to preserve them. A lock never prohibits a legal play. The coach can choose an intact pile if the declaration, rank composition, wild cards and straight flush options are equivalent. For a full house, the coach may also substitute a different kicker pair to keep a pile intact after comparing both remainders. The actual move always uses the IDs in `cards`.

`create` and `join` return a private `token` and a seat-specific `state`. Nicknames must be unique at the table. Matching ignores case, whitespace and full-width ASCII variants. Numbered bot names are reserved. On GameDock, omit `name` to use the account nickname. On HTTP 400 with `code: "name_taken"`, retry with a different `name` for that table. Share only the invitation link or the room code with friends. All subsequent room commands need `code` and `token`. Include the latest `state.seq` as `seq` except for `state` and `leave`.

| Command | Fields and result |
| --- | --- |
| `create` | Required `level` from 2 to 14. Optional `name`, `pace`, `solo` and `seconds`. Solo starts immediately. Otherwise the host opens a lobby. |
| `join` | Lobby `code`, optional `name` and either absolute `seat` (0–3) or `offset` (1–3 from the host, 2 for partner). Include `preview_owner` with an offset to reject a stale host. Automatic seating prefers an open seat with the fewest people considering it, breaking ties in favor of the host’s partner. |
| `state` | Read the current seat's state. |
| `start` | The host starts the game. Bots fill empty seats. Returns state. |
| `next` | At `round_end`, send `round` to request an early deal. Solo advances immediately. In a friend room, the last required vote starts the deal. |
| `upgrade` | At `round_end` or `match_end`, send `round`, the offered `version` and `action` set to `confirm` or `later`. Returns the updated state. |
| `autoplay` | Send `round` and boolean `enabled` to delegate or reclaim your seat during `tribute`, `return`, `play` or `round_end`. Returns state. |
| `ritual` | Send `round` (0 in the lobby), `action` (`cut` or `wash`) and boolean `enabled`. Returns `round` and private `rituals`. Only the GameDock account with user ID `owner` can request `wash`. |
| `partner-layout` | During play, send the current `round`, a `layout` of card ID arrays and optional `declarations` when your partner has finished. The groups must cover your hand exactly once. Only the finished partner receives the layout. |
| `pace` | Host sets `pace`, the delay in milliseconds for subsequent bot turns. Zero selects 850. Other values are clamped to 120–2400. Returns state. |
| `clock` | Host sets `seconds` in a lobby or during solo play. Returns state. |
| `pause` | Solo only. Send `round` and `paused: true` to freeze play or the next-deal countdown. Use `paused: false` to resume. |
| `act` | On your turn send `action` set to `play` with `cards`, `kind`, `high`, or `pass` with no cards. For `tribute` or `return`, send that action and one ID from `options` in the `cards` array. Returns state. |
| `hint` | On your turn during `play` at either table type, returns ranked objects containing only `play`. A pass is `{"play":null}`. Reasons are available in review after the deal. |
| `review` | After settlement, returns one list of suggestions per decision in your `state.review`, also available as `state.advice`. |
| `leave` | Releases your seat and returns `{}`. If needed, ownership passes to another player. The last human leaving closes the room. |
| `transfer` | The host passes ownership to another online human by absolute `seat` (0–3). Returns the updated state. |
| `kick` | The host removes another human by absolute `seat` during `lobby` or `round_end`. Returns the updated state. |
| `extend` | Any player can renew the lobby when `lobby_expiring` is true. |

For `next` and `autoplay`, use `round` and `seq` from the same snapshot. Multiple players can ready from the same `round_end` revision. Repeating a ready request while waiting leaves `seq` unchanged. If everyone still seated is ready after a departure, the next deal starts immediately. `autoplay` accepts intervening moves within the deal. A stale toggle cannot undo a newer toggle for your seat.

You can call `arrange` during `tribute` and `return` without changing the room or resetting the clock. Only `act` submits your choice. Use the current seat’s `options` even if the card belongs to a locked pile.

## Web client updates

Set `GUANDANLAB_UPDATES` on the server to the directory it should watch. GameDock defaults to `gd-clients` beside the server executable. Standalone servers have updates off by default. To publish the web client embedded in a new executable, run that executable against the same directory.

```sh
guandanlab --stage-ui DIRECTORY unique_id
```

Use a fresh ID of 1–48 ASCII letters, digits, hyphens or underscores. `bundled` is reserved. The running server only activates compatible web clients. Schedule backend upgrades separately, after live games finish.

New rooms use the latest client. Existing rooms keep `room.build` until the table agrees to switch. At settlement, `room.update` may contain a proposed `version` and four `confirmed` flags indexed by seat. Send `upgrade` with your `code` and `token`, the snapshot’s `seq` and `round`, the offered `version` and your chosen `action`. On HTTP 409, fetch a fresh snapshot.

- `later` withdraws only the caller's confirmation. The per-seat `confirmed` and `deferred` flags persist across deals for that version. A ready player or the end of the countdown closes the voting window for this deal. The next settlement allows manual changes without another automatic prompt.
- At least one human must confirm. The table waits for all other humans, including those who briefly disconnect. Bots and players marked `away` after a minute offline are exempt.
- When `room.build` changes, reload `/?build=<id>` with the same seat credentials. Reconnecting clients follow the room’s build. Keep an open review visible until the player returns to the table. Updating preserves the settled deal and restarts the 10-second countdown unless the match has ended.

## Seat state and review

Private seat state advertises each configured track independently. Fetch `GET /media/table.mp3` for `table_music: true` and `GET /media/report.mp3` for `report_music: true` on the game origin. For a missing track the flag is absent and the endpoint returns 404.

During an active attempt at A, loop the endgame track for all four seats starting with the opening sequence. A paused attempt does not count. On other grades, loop table music and switch to endgame music once in live `play` when `finish` is empty and all four `reports` are between 1 and 10. Later reports do not restart playback.

Each seat's `rituals` contains `cut`, `wash`, `can_wash` and a private `revision`. Each request applies once. Before a requested deal the server sends `phase: "ritual"` with `intro.wash` and `intro.cut` seat lists, `names`, `remaining_ms` and `duration_ms`. Washing takes 1,550 ms and all cuts play together for 1,450 ms. The server reveals cards and starts the turn clock afterward. With no requests the deal opens immediately.

During play, a finished seat whose partner is still playing receives `partner_view` with the partner's `seat` and `hand`. Render optional `groups` or `layout` in the partner's order. A layout change can arrive with the same room `seq` and a higher `partner_view.revision`. Keep the original `me` and `hand` for commands. Observers cannot play or ask for hints on behalf of their partner.

State includes `owner`, `me`, `names`, `humans`, `phase`, `level`, `pace`, `solo`, `code` and `seq`. Seats 0 and 2 form team 0. Seats 1 and 3 form team 1. After the lobby, read `hand`, team `levels`, `round`, `turn`, `leader`, `top`, `options` and the following fields.

| Field | Meaning |
| --- | --- |
| `counts` | Four entries indexed by seat. Only `counts[me]` gives a live count. The other entries are `null`. |
| `can_beat` | Only present for the player facing a live `top`. `false` means even breaking up the hand yields no legal reply. The optional automatic pass is a client setting. |
| `reports` | Four public counts. Each play leaving 1–10 cards updates the corresponding entry. Passing preserves the count. Going out clears it to `null`. |
| `level_team` | Team setting this deal’s level, by seat parity. The opening deal has a shared level and returns `null`. |
| `mountain` | Two attempt counts, including the current deal. A paused team keeps its count. After a third failure, the result shows 3 and level 2. The count resets on the next deal. |
| `autoplay` | Four booleans. Explicit delegation persists across deals until cancelled, the seat is released or the match ends. Readiness remains separate. |
| `autoplay_groups` | Private to the delegated seat during play and exchanges. Declared plays cover each held card exactly once. A pass preserves the layout. |
| `end_hands` | Remaining physical card IDs by seat, including `[]` for a player who went out. Present only at `round_end` and `match_end`. |
| `end_groups` | Display order for `end_hands` at both deal endings. Each seat has an array of plays, or `[]` for an empty hand. Render groups and `cards` in order, applying `wild_as` to wild hearts in sequence. |
| `ready` | Four booleans at `round_end` only. A seat is `true` once its player requests an early deal with `next`. |
| `next_in_ms` | Milliseconds until the next deal at `round_end`, otherwise `null`. The server deals after 10 seconds without a client command, even on untimed tables. Pausing solo play or losing all connections freezes the timer. |
| `finish` | Seat IDs in finishing order. Show place instead of the report once a seat appears here. If partners take both top spots, only those two seats are listed. Otherwise settlement includes fourth place. |
| `winner` | Winning team ID, or `null` before settlement. |

During `play`, a null `top` means a fresh lead. Each entry in `events` has `seat`, `action`, `play` and `to` (target seat). Each play leaving 1–10 cards includes `report`. After the first lead, `trick` indexes the latest lead in `events`.

The server groups each remaining hand once with the Balanced arranger, using the deal’s level and the cards played. Every seat receives the same layout until the next deal.

To reconstruct all four hands before event `i`, copy `end_hands` and undo the events in reverse order through `i` inclusive. For `play`, add `play.cards` back to `seat`. For `tribute` or `return`, move the same IDs from `to` back to `seat`. Other events leave the cards in place.

At `round_end` or `match_end`, pair `state.review[i]` with `state.advice[i]` for your plays and passes. Each decision captures `hand`, `seat`, `level`, `levels`, `leader`, `top`, `counts`, `reports` and `played` **before** the action. The same seat privacy rules apply. `index` points to the action in `events`, and `actual` is the play or `null` for a pass.

A decision also includes the trick start index `trick` and an `assessment` for the move you made. Both assessments and suggestions include `plan`. Its `role` is `run`, `support`, `block` or `develop`. The estimated partition after the move has `turns` groups, including `weak` loose singles, `bombs` of all types and `controls` likely to win the lead. The `secure` subset rules out an opposing reply given public cards and hand sizes. `endgame` indicates use of a bounded finish search.

A decision with playable locked piles stores them in `pins` as resolved plays. A move releases the piles it touches. Other piles retain their cards and declarations in the remaining hand. To evaluate a new move with `remaining`, send the intact piles in `locked` and `declarations`. Exclude them from `cards` but include them in `counts`. The response covers the whole remaining hand.

Each suggestion and assessment includes `groups` and `exact` alongside `plan`. These groups cover every physical card left after the action once, including the entire hand for a pass. `groups.length` equals `plan.turns`. The service compares a short arrangement with a balanced one to preserve control and secure finishes. Only `exact: true` certifies a minimum group count. `remaining` returns the same groups and flag alongside the plan fields at the top level. After a full house, `available_flush` can identify an alternative straight flush that uses cards in the displayed groups. Do not count it twice.

Suggestions use your cards and public actions before `index`. The coach infers remaining counts from those plays. It ranks moves without estimating win rates or EV. Read the review before starting the next deal.

## Turn clocks

`seconds` sets the time for each human decision, including tribute and return. Use 0 for unlimited time or an integer from 5 to 180. Solo defaults to 0. Friend rooms default to 30 and lock the setting when the host starts play.

Each snapshot includes `seconds`, `paused`, the elapsed time `elapsed_ms`, total allowance `turn_ms` and time left `remaining_ms`. The last two are null between deals, in the lobby and on unlimited human turns. On a bot turn they describe that bot's delay. Animate locally from each snapshot with a monotonic clock. A snapshot with the same `seq` can carry a fresher time.

With `autoplay` enabled, the AI can lead, follow, pass and exchange. Its actions and corresponding decisions carry `autoplay: true`. The server rejects manual `act` and `hint` requests until you reclaim control. The AI delay is capped by the time left on your turn. Taking back control preserves the original deadline.

The clock keeps running while a human is online. On timeout the server passes if possible, otherwise it leads or exchanges a legal card for that seat. The player retains their seat. The corresponding public event and any private review entry carry `timeout: true`. A double exchange still waits for both choices before revealing either card.

Pausing a solo table freezes the current turn, including bot turns. Resume before requesting a hint or acting. Enabling a limit on an untimed turn starts the countdown immediately. Changing an existing limit preserves time already spent. The server rejects a new limit if the turn has already used it up.

## Live updates and errors

To preview a friend lobby, open a separate `/ws` connection and send `{"action":"preview","code":"ABCDEF","offset":2}`. Use `null` for automatic seating. Update a preference with `{"offset":1,"preview_owner":0}`. The server sends `owner`, occupied `names`, per-seat `selecting` counts and your absolute `choice` or `null`. Counts include your own choice. The waiting room also receives `selecting` and `selection_seq`. Changes to preferences leave the game revision and idle timer alone.

Only `join` takes a seat. Closing the picker, changing hosts or filling a seat clears the affected choices. A preview ends when the game starts. Guests can preview only the room on their invitation.

On resistance, `events[0].jokers` gives the two seat indices holding cards 53 and 107, in that order. A seat may appear twice. Both cards stay in hand.

Connect to `ws://127.0.0.1:8877/ws`. Within five seconds send one text frame with the JSON `code` and `token` object, using the exact code returned by the server. The stream sends full seat snapshots. Keep sending commands over HTTP. Browser clients should use the same origin as the table.

On **409**, refresh with `state` and reconsider the action against the new sequence. Invalid game commands return **400** with an `error` string.

## Disconnects and recovery

The server pings each WebSocket every five seconds. A browser replies automatically. Clients can also send the text `ping` and expect `pong`. An HTTP-only client should poll `state` every five seconds.

Friend rooms track each human seat from its last authenticated request or heartbeat.

| Silence | Effect |
| --- | --- |
| 15 seconds | The seat's `online` flag turns false. When nobody is online, the clock pauses until someone returns. |
| 60 seconds | The seat's `away` flag turns true. A bot acts for the player, even on untimed turns. The seat no longer delays the next deal. If the host is away, an online player takes over. |
| 5 minutes | The seat is released. A bot keeps playing in a live match. A room with no human seats closes. |

Reconnect with the original credentials before release. Temporary bot control ends on return. Manual `autoplay` survives reconnection. Host transfers persist. A solo seat expires after six hours without contact.

After 28 minutes without lobby actions, `lobby_expiring` turns true. The room closes after 30 minutes of inactivity with WebSocket close code 4410. Heartbeats and state reads do not extend the wait.

## Room storage

Rooms live in memory by default. To keep them across restarts, set both environment variables before launching the first game.

| Variable | Value |
| --- | --- |
| `GUANDANLAB_STATE` | Path to a dedicated SQLite file in a private, writable directory, for example `var/gd.db`. |
| `GUANDANLAB_STATE_KEY_FILE` | Path to a private file containing 32 random bytes written as 64 hex digits. Use a separate key from the account gateway. |

Use one server process per database. Keep the key outside the repository and back it up separately. The service encrypts room and result records with XChaCha20-Poly1305. A missing key, an account mode mismatch or an invalid record prevents startup. A failed room write stops play and returns **503**. Fix storage and restart with the original key.

The last connected browser closing pauses the turn or next deal. After restart all seats begin offline. Reconnect with the original credentials to resume the same hands, exchanges, score, AI controls and review. A solo game paused by its player stays paused. Time spent with the server stopped does not count toward a turn or a seat timeout. The server records the shared clock once per second while tables are open.

GameDock settlements and their pending results commit together. Acknowledgements remove the pending results. If upgrading from `GUANDANLAB_RESULTS_DIR`, keep it configured until the gateway has acknowledged the older JSON files.

## Optional account gateway

Set `GUANDANLAB_PLATFORM_KEY_FILE` to a file containing a private 64-digit hexadecimal key. In this mode the server accepts only a loopback bind address. The gateway must authenticate users, strip client-supplied `X-Platform-*` headers and set the following headers on API requests and WebSocket upgrades. Preserve the public host and origin.

| Header | Value |
| --- | --- |
| `X-Platform-Key` | The shared server key |
| `X-Platform-User` | Stable account ID. IDs beginning with `g` are reserved for guests. |
| `X-Platform-Name` | Percent-encoded UTF-8 nickname |
| `X-Platform-Room` | Required six-character room code for guests. Omit for members. |

Each account can hold one seat across solo and friend tables. Rejoining the same room returns that seat, including after play begins. Leave the current table before starting a new one or accepting another room’s invitation. The token and account must match. A guest can join only the invited room. A removed account cannot rejoin until the room closes. Only the direct `kick` response includes `removed_user` for the gateway to revoke access.

`GET /api/platform/resume` returns `{"active":false}` or the player's private `active`, `code`, `token`, `solo`, `host` and `can_join` fields. This lets players recover a solo or friend table on another device. Only a friend lobby with a free seat can have `can_join: true`. The gateway should issue invitations only to registered players at that table. The optional browser bridge provides `window.GameHub` with `id`, `name`, `guest`, `room`, `home()`, `account()`, `logout()` and an asynchronous `invite(code)` that returns a full URL.

Without the key file the server ignores platform headers. Local games use seat tokens, so a removed player can rejoin under a new identity.
