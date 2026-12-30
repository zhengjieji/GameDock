# Game hub

English · [简体中文](README.zh-CN.md)

One sign-in covers all four games. A registered player can host a room. Friends can use a private room link without creating accounts.

## Find a table

Open **房间** (Rooms) to return to your table or find another one. Search by room code or host nickname and filter by game. Select **加入** to choose a seat in GuanDanLab or confirm a buy-in in PokerLab.

New multiplayer rooms appear in the lobby by default. Hosts can turn off **在大厅公开** when creating the room or in the room itself. Members who know the room code can still join. Guests need an invitation link. Solo games never appear in search.

## Profile and navigation

Select your name or avatar to edit your nickname or change your password. Your sign-in name stays the same. New seats use your latest nickname. Seats in play keep their original names until you leave.

Select **GameDock** to return to the game library. Use **Leave room** in the game to release your seat. A guest can return to the invited room or sign out. Closing a personal replay restores the game and match filters in the same tab.

## Invite a friend

- **Account** — The site owner selects **邀请码** in the lobby. Each registration code works once, expires after 24 hours and can be revoked before use.
- **Room invitation** — Select **复制邀请** in GuanDanLab or **邀请好友** in PokerLab. Friends can sign in or choose **游客加入** and edit their guest name. Guests need no account or registration code. Choose a seat in GuanDanLab or confirm the buy-in in PokerLab. Links work for two hours while the sender is seated and the room is open to new players.
- **Return** — Reopen the game in the same browser. A registered player can also sign in elsewhere and confirm takeover. The old session loses both HTTP and WebSocket access. Tabs in one browser profile share a session. Member sessions last 24 hours and guest sessions last six hours.

## Room rules

| Event | Result |
| --- | --- |
| 15 seconds without a heartbeat | The seat appears offline. Closing the tab leaves a recovery window. |
| Host missing for 60 seconds | An online player becomes host. Rejoining restores the seat without reversing the transfer. |
| 5 minutes without a player | Release the seat. An active poker hand settles first. A computer can take over in GuanDanLab and in a running poker tournament. |
| Everyone disconnects | Hold the multiplayer room for up to five minutes after the last contact. The last human leaving explicitly closes it. |
| Idle before the first deal | Close after 30 minutes. In GuanDanLab the host can extend the wait when prompted. Solo GuanDanLab sessions expire after six hours of inactivity. |
| Host removes a player | Revoke existing invitations for that room and block the identity from returning. Removal is available between deals in GuanDanLab and cash poker, or before a tournament starts. |

A guest identity is tied to browser data. Someone using a different browser and a new invitation can appear as a new guest. Only share current links with people you trust.

The timers are local policy. [Photon](https://doc.photonengine.com/realtime/v5/troubleshooting/faq) separates seat recovery from empty-room retention. [Unity](https://docs.unity.com/en-us/mps-sdk/config-options) separates host migration from removal. [Discord](https://support.discord.com/hc/en-us/articles/208866998-Invites-101) documents invitation expiry and revocation.

## Run your own hub

Build with Rust 1.87 or newer. Run one gateway per database. Keep the private directory outside the repository with access limited to the service account. Run from the GameDock root.

Run `init` only for a fresh installation. For upgrades, back up the database, skip `init` and reuse `accounts.db`, `gateway.key` and your existing game stores. The gateway reads existing accounts, sessions, invitations and replays in place.

```sh
cargo build --release --locked --manifest-path platform/Cargo.toml
cargo build --release --locked --manifest-path games/guandan/Cargo.toml
cargo build --release --locked --manifest-path games/poker/Cargo.toml -p pokerlab
platform/target/release/gamedock init --private /srv/games/private
```

Start GuanDanLab and PokerLab on loopback. Dou Dizhu and Chinese Poker start automatically with the gateway. Set `GUANDANLAB_PLATFORM_KEY_FILE` and `POKERLAB_PLATFORM_KEY_FILE` for their respective processes to the absolute path of the generated `gateway.key`. Use ports 8892 and 8891 respectively. Keep PokerLab state and its encryption key separate from the gateway key.

```sh
platform/target/release/gamedock --private /srv/games/private --domain games.example.org
```

Forward HTTPS and WebSocket connections for the base host and its `gd`, `poker`, `ddz` and `sss` subdomains to 127.0.0.1:8894. Preserve Host and Origin. Trust only operator-controlled subdomains because the session cookie covers this domain. Accept client address headers only from a trusted proxy. Block direct external access to the game servers.

The hub keeps accounts and invitations in SQLite. Each game owns its live matches. GuanDanLab runs in memory unless you set both `GUANDANLAB_STATE` to a dedicated SQLite path and `GUANDANLAB_STATE_KEY_FILE` to a separate private file containing 32 random bytes encoded as 64 hex digits. See [room storage](../games/guandan/docs/API.md). PokerLab needs its own persistent state configuration to recover hands after a restart. Protect the database, its journal and backups. See the OWASP guides to [sessions](https://cheatsheetseries.owasp.org/cheatsheets/Session_Management_Cheat_Sheet.html) and [WebSocket logout](https://cheatsheetseries.owasp.org/cheatsheets/WebSocket_Security_Cheat_Sheet.html).

## Operations

The room list refreshes every eight seconds while visible. To update the site, enable maintenance, pause new solves and wait for the room and solver counts to reach zero. Back up the private stores and build the gateway and games from the same commit.

Open game tabs check for client changes. Refresh from the game lobby or between deals. A tab shows the prompt once per version. After dismissing it, reopen it from the account menu in the game lobby. Guan Dan's room vote takes priority.

Sign in as `owner` and open **管理**. Limits apply across the catalog. Start with 32 occupied human seats, eight rooms and 16 computer seats, including delegated seats. A player may host one room at a time. Lowering a limit blocks new allocations and preserves current seats. Offline takeovers can temporarily exceed the bot quota. Existing players can reconnect during maintenance.

PokerLab's heavy calculations share one worker permit. New calculations can be paused independently of room creation. Low free memory or disk space, or CPU usage above 75% for 30 seconds, pauses new rooms and heavy work (`503 server_busy`). The admin page shows the cause. Existing tables can still add bots or enable autoplay within the site-wide bot limit (`429 bots_full`). Retrying an active delegation takes no extra seat.

On Windows, pass the three running service process objects to [Limit-GameDock.ps1](Limit-GameDock.ps1) to cap their combined committed memory at 8 GiB and CPU time at six logical processors' share. Verify with the same arguments plus `-VerifyOnly`.

The gateway accepts uploads up to 64 MiB. Requests over 1 MiB and those without a known size share two upload slots. Ordinary seat actions can continue while both slots are in use.

The admin console records changes and requires a reason before closing a room, withdrawing invitations, signing a user out or changing access. The operator has no special replay permission. A player can filter personal records by game and opponent type, export an individual result or open an authorized replay. Replay payloads expire after 30 days or earlier when their combined compressed size exceeds 2 GiB. Summary records remain.

For an online snapshot of Dou Dizhu, run `gamedock backup-table PRIVATE/ddz.db BACKUP/ddz.db`. Repeat for `sss.db`. Each command writes a new SQLite file with the encrypted rooms and pending results. Protect the matching `.db.key` files separately. To recover, stop the gateway and use a fresh directory with the restored databases and their original keys. Avoid mixing old journal files with restored snapshots.

With persistence enabled, GuanDanLab commits results and room state together. Retain `GUANDANLAB_RESULTS_DIR` until the hub has accepted all earlier results. PokerLab uses its encrypted room store. The hub acknowledges a batch only after committing scores and private views. Keep the database, game stores and keys protected. To create a consistent snapshot, run `platform/target/release/gamedock backup SOURCE.db SNAPSHOT.db`. Restore to a fresh file with `platform/target/release/gamedock restore SNAPSHOT.db NEW.db`. This invalidates old sessions and invitations. Stop the hub before switching files.

## Verify

```sh
cargo test --release --locked --manifest-path platform/Cargo.toml
npm install --no-save playwright
npx playwright install chromium
export POKERLAB_BIN=games/poker/target/release/pokerlab
export GUANDANLAB_BIN=games/guandan/target/release/guandanlab
node platform/tests/auth-ui.cjs
node platform/tests/stack.cjs
node platform/tests/stack.cjs --script navigation.cjs
node platform/tests/stack.cjs --script card-rooms.cjs
node platform/tests/stack.cjs --script admin.cjs
node platform/tests/stack.cjs --script guandan-history.cjs
node platform/tests/stack.cjs --script poker-history.cjs
```

Browser checks use Node.js 24, OpenSSL, Playwright and Chromium. Set `POKERLAB_BIN`, `GUANDANLAB_BIN` and optionally `OPENSSL` before running the isolated HTTPS stack. Pass `gd --timing` to `node platform/tests/stack.cjs` or `poker --timing` as arguments to exercise real host migration. Use `--abandoned` to check both empty rooms after 65 and 315 seconds.
