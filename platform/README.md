# Game hub

English · [简体中文](README.zh-CN.md)

One sign-in covers the lobby, GuanDanLab and PokerLab. A registered player can host a room. Friends can use a private room link without creating accounts.

## Invite a friend

- **Account** — The site owner selects **邀请码** in the lobby. Each registration code works once, expires after 24 hours and can be revoked before use.
- **One room** — Choose **复制邀请** in GuanDanLab or **邀请好友** in PokerLab. A link works for two hours while the issuing player is seated and the room accepts new players. Guests can edit their suggested name, such as Guest 1. Bot names are reserved.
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

Use Python 3.12 and a single hub process. Keep the private directory outside both repositories with access limited to the service account. Run from the PokerLab root.

```sh
python -m pip install -r platform/requirements.txt
python platform/init_owner.py --private /srv/games/private
```

Start both current game builds on loopback. Set `GUANDANLAB_PLATFORM_KEY_FILE` and `POKERLAB_PLATFORM_KEY_FILE` for their respective processes to the absolute path of the generated `gateway.key`. Use ports 8892 and 8891 respectively. Keep PokerLab state and its encryption key separate from the gateway key.

```sh
python platform/server.py --private /srv/games/private --domain games.example.org
```

Forward HTTPS and WebSocket connections for the base host and its `gd` and `poker` subdomains to 127.0.0.1:8894. Preserve Host and Origin. Trust only operator-controlled subdomains because the session cookie covers this domain. Accept client address headers only from a trusted proxy. Block direct external access to the game servers.

The hub keeps accounts and invitations in SQLite. Each game owns its live matches. Restarting GuanDanLab drops live rooms. PokerLab needs its own persistent state configuration to recover hands after a restart. Protect the database, its journal and backups. See the OWASP guides to [sessions](https://cheatsheetseries.owasp.org/cheatsheets/Session_Management_Cheat_Sheet.html) and [WebSocket logout](https://cheatsheetseries.owasp.org/cheatsheets/WebSocket_Security_Cheat_Sheet.html).

## Verify

```sh
PYTHONPATH=platform python -m unittest discover -s platform/tests -v
node platform/tests/auth-ui.cjs
python platform/tests/stack.py
```

The browser checks use Playwright with Chromium. Set `POKERLAB_BIN`, `GUANDANLAB_BIN` and optionally `OPENSSL` before running the isolated HTTPS stack. Use `gd --timing` or `poker --timing` as arguments to exercise real host migration. Use `--abandoned` to check both empty rooms after 65 and 315 seconds.
