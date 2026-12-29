# Host a private PokerLab table

English · [简体中文](README.zh-CN.md) · [PokerLab](../README.md)

For solo play, follow the [local setup](../README.md). To invite other players, this guide runs PokerLab behind Caddy with HTTPS, individual accounts and encrypted room snapshots. Only Caddy publishes ports. The table, API and WebSocket share one hostname.

Run the examples from the PokerLab directory in a Bash shell on Linux, as a regular user with Docker Compose and Rust 1.87 or later. Stop any separate instance started with the root `compose.yaml`.

## Start on localhost

Choose a shared password for the gateway. Enter it at the prompt and copy the full bcrypt hash into the single quotes below.

```sh
docker run --rm -it caddy:2-alpine caddy hash-password
```

```sh
export ROOM_USER='friends'
export ROOM_PASSWORD_HASH='REPLACE_WITH_BCRYPT_HASH'
export ROOM_BIND=127.0.0.1 ROOM_DOMAIN=localhost
export ROOM_PRIVATE_DIR="$HOME/.pokerlab-private"
export ROOM_UID="$(id -u)" ROOM_GID="$(id -g)"
umask 077
cargo build --release --locked --manifest-path deploy/Cargo.toml
deploy/target/release/pokerlab-admin accounts --dir "$ROOM_PRIVATE_DIR" add alice --role member
deploy/target/release/pokerlab-admin accounts --dir "$ROOM_PRIVATE_DIR" add bob --role player
```

Each account gets a random key in `$ROOM_PRIVATE_DIR/admin/`. The command prints its path. Send each person only their own key over a private channel. Keep this directory outside the repository. Docker mounts `server/` read-only and `state/` for writes. The keys in `admin/` stay on the host.

Keep both Compose files in every command. The base file alone uses a shared password and keeps rooms in memory. The second file enables accounts and storage.

```sh
pokerlab_compose() {
  docker compose -f deploy/compose.yaml -f deploy/secured.yaml "$@"
}
pokerlab_compose config --quiet
pokerlab_compose up -d --build
pokerlab_compose ps
```

Check the service using Caddy’s local root certificate. Enter the gateway password when prompted. This trusts the certificate for one request.

```sh
pokerlab_compose cp caddy:/data/caddy/pki/authorities/local/root.crt "$ROOM_PRIVATE_DIR/root.crt"
curl --fail --cacert "$ROOM_PRIVATE_DIR/root.crt" --user "$ROOM_USER" https://localhost/api/health
```

## Manage access

Visitors enter the shared credentials at the gateway, then sign in to PokerLab with their username and key. Share the room code with other players. Keep seat tokens private.

| Role | Access |
| --- | --- |
| `player` | Create and join tables, play hands and get advice for their own seat |
| `analyst` | Study ranges, run solves and manage their own jobs and checkpoints |
| `member` | Both sets of permissions |

To rotate a key, run the following commands in the same shell. To change a role or remove a user, replace `rotate alice` with `role bob --role member` or `remove bob`. Changes take effect when PokerLab restarts.

```sh
deploy/target/release/pokerlab-admin accounts --dir "$ROOM_PRIVATE_DIR" rotate alice
pokerlab_compose restart pokerlab
```

## Invite remote players

Point a domain you control at the gateway. Route TCP ports 80 and 443 to Caddy for redirects, certificate validation and HTTPS. Keep the backend port 8787 private. Replace the example address with an IPv4 address assigned to the host and use the bare hostname.

```sh
export ROOM_BIND=192.0.2.10 ROOM_DOMAIN=poker.example.com
pokerlab_compose up -d
curl --fail --user "$ROOM_USER" "https://$ROOM_DOMAIN/api/health"
```

Once the HTTPS check succeeds, share the site URL and send credentials separately. Keep Caddy’s certificate volumes across upgrades.

## Back up and restore rooms

Use one server per state directory. Stop it before each backup or upgrade. The backup includes room snapshots and an authenticated manifest. Store the original `server/state.key` and current `server/accounts.json` separately. You need both to restore. Save solver checkpoints separately as well.

```sh
BACKUP="$HOME/.pokerlab-backups/$(date -u +%Y%m%dT%H%M%SZ)"
mkdir -p "$HOME/.pokerlab-backups"
pokerlab_compose stop &&
  deploy/target/release/pokerlab-admin backup --dir "$ROOM_PRIVATE_DIR" create "$BACKUP" &&
  deploy/target/release/pokerlab-admin backup --dir "$ROOM_PRIVATE_DIR" verify "$BACKUP" &&
  pokerlab_compose start
```

To restore, set `BACKUP` to the chosen backup directory. This example takes the key and current account registry from the original installation. Restore into a fresh directory and recreate the containers to apply the new mounts.

```sh
pokerlab_compose stop &&
  NEXT="$(mktemp -d "$HOME/.pokerlab-recovered.XXXXXXXX")" &&
  mkdir "$NEXT/server" &&
  cp "$ROOM_PRIVATE_DIR/server/"{state.key,accounts.json} "$NEXT/server/" &&
  deploy/target/release/pokerlab-admin backup --dir "$NEXT" restore "$BACKUP" &&
  export ROOM_PRIVATE_DIR="$NEXT" &&
  pokerlab_compose up -d --no-build --force-recreate
```

Keep the new `ROOM_PRIVATE_DIR` for future runs. Sign in again and check the seats, stacks, pot and last action before resuming play.
