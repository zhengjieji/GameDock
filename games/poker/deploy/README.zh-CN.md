# 部署 PokerLab 私人牌桌

[English](README.md) · 简体中文 · [PokerLab](../README.zh-CN.md)

一个人练习时，按[本机运行指南](../README.zh-CN.md)启动即可。邀请好友对战时，可以按下文启用 HTTPS、独立账号和加密房间快照。只有 Caddy 对外开放端口，网页、API 和 WebSocket 共用一个域名。

以下命令适用于安装了 Docker Compose 和 Rust 1.87 或更高版本的 Linux 主机。请用普通用户在 PokerLab 目录打开 Bash。若之前通过根目录的 `compose.yaml` 启动过其他实例，请先停掉它。

## 先在本机启动

为网关设置一个共享口令。在提示符下输入口令，将输出的完整 bcrypt 哈希粘贴到下方的单引号内。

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

每个账号的随机密钥保存在 `$ROOM_PRIVATE_DIR/admin/` 下，命令会打印文件路径。请通过私密渠道将密钥分别交给账号本人。私有目录应放在仓库之外。容器只读挂载 `server/`，可写入 `state/`，无法访问宿主机上的 `admin/`。

每次运行 Compose 都要带上两个配置文件。基础配置只验证共享口令，房间保存在内存中。第二份配置启用独立账号和持久化存储。

```sh
pokerlab_compose() {
  docker compose -f deploy/compose.yaml -f deploy/secured.yaml "$@"
}
pokerlab_compose config --quiet
pokerlab_compose up -d --build
pokerlab_compose ps
```

用 Caddy 的本地根证书检查服务。按提示输入网关口令。以下命令只为这一次请求指定信任的证书。

```sh
pokerlab_compose cp caddy:/data/caddy/pki/authorities/local/root.crt "$ROOM_PRIVATE_DIR/root.crt"
curl --fail --cacert "$ROOM_PRIVATE_DIR/root.crt" --user "$ROOM_USER" https://localhost/api/health
```

## 管理访问权限

玩家先用共享用户名和口令通过网关，再用个人账号和密钥登录 PokerLab。邀请其他玩家时，分享房间号即可。请妥善保管自己的座位令牌。

| 角色 | 权限 |
| --- | --- |
| `player` | 创建和加入牌桌、对战、查看自己座位的行动建议 |
| `analyst` | 分析范围、运行求解器、管理自己的任务和检查点 |
| `member` | 以上两组权限 |

在同一终端运行以下命令可以更换密钥。要修改角色或移除账号，将 `rotate alice` 换成 `role bob --role member` 或 `remove bob`。变更在 PokerLab 重启后生效。

```sh
deploy/target/release/pokerlab-admin accounts --dir "$ROOM_PRIVATE_DIR" rotate alice
pokerlab_compose restart pokerlab
```

## 邀请远程玩家

将自己的域名解析到网关。把 TCP 端口 80 和 443 转发给 Caddy，用于重定向、证书验证和 HTTPS 访问。后端端口 8787 保持内网可见。将示例地址换成主机网卡的实际 IPv4 地址，域名只填主机名。

```sh
export ROOM_BIND=192.0.2.10 ROOM_DOMAIN=poker.example.com
pokerlab_compose up -d
curl --fail --user "$ROOM_USER" "https://$ROOM_DOMAIN/api/health"
```

HTTPS 检查成功后再分享网址，登录凭据另行发送。升级时请保留 Caddy 的证书卷。

## 备份与恢复房间

每个状态目录只供一个服务进程使用。备份或升级前先停服。备份包含房间快照和带认证码的清单。请另外妥善保存原始的 `server/state.key` 和最新的 `server/accounts.json`，恢复时两者都需要。求解任务的检查点也要单独保存。

```sh
BACKUP="$HOME/.pokerlab-backups/$(date -u +%Y%m%dT%H%M%SZ)"
mkdir -p "$HOME/.pokerlab-backups"
pokerlab_compose stop &&
  deploy/target/release/pokerlab-admin backup --dir "$ROOM_PRIVATE_DIR" create "$BACKUP" &&
  deploy/target/release/pokerlab-admin backup --dir "$ROOM_PRIVATE_DIR" verify "$BACKUP" &&
  pokerlab_compose start
```

恢复时，将 `BACKUP` 设为选定的备份目录。下例从原部署目录读取密钥和当前账号表，恢复到新目录后重建容器，使新的挂载路径生效。

```sh
pokerlab_compose stop &&
  NEXT="$(mktemp -d "$HOME/.pokerlab-recovered.XXXXXXXX")" &&
  mkdir "$NEXT/server" &&
  cp "$ROOM_PRIVATE_DIR/server/"{state.key,accounts.json} "$NEXT/server/" &&
  deploy/target/release/pokerlab-admin backup --dir "$NEXT" restore "$BACKUP" &&
  export ROOM_PRIVATE_DIR="$NEXT" &&
  pokerlab_compose up -d --no-build --force-recreate
```

以后启动服务时，继续使用新的 `ROOM_PRIVATE_DIR`。重新登录并核对座位、剩余筹码、底池和最后一次行动，再继续对局。
