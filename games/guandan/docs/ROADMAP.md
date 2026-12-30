# Roadmap

English · [简体中文](ROADMAP.zh-CN.md) · [GuanDanLab](../README.md)

## Local play

GuanDanLab supports solo matches and private tables on a trusted network. Each player arranges a single row of cards and can revisit their own decisions after the deal.

Compare forced finishes and partner assists against a small exact reference set. Track the points gained across complete matches, including returns and repeated attempts at ace. Add examples where a shorter hand costs the team the lead.

For mobile play, test selection, cancellation, fullscreen, rotation and reconnects on physical iOS and Android devices. Check small and large displays with the browser controls visible.

## Internet rooms

GameDock provides account and guest access, public room search and seat recovery. [Encrypted room storage](API.md#room-storage) also supports service restarts. Test a full match across networks with interrupted connections, including during a double tribute and between deals. Keep standalone HTTP on loopback or a trusted LAN.

## Shared game library

The [GameDock catalog](https://github.com/zhengjieji/GameDock/blob/main/platform/EXTENDING.md) lists the games, their services and their capabilities. Keep room discovery and history consistent as more games join the lobby.
