# Roadmap

English · [简体中文](ROADMAP.zh-CN.md) · [GuanDanLab](../README.md)

## Local play

GuanDanLab supports solo matches and private tables on a trusted network. Each player arranges a single row of cards and can revisit their own decisions after the deal.

Compare forced finishes and partner assists against a small exact reference set. Track the points gained across complete matches, including returns and repeated attempts at ace. Add examples where a shorter hand costs the team the lead.

For mobile play, test selection, cancellation, fullscreen, rotation and reconnects on physical iOS and Android devices. Check small and large displays with the browser controls visible.

## Internet rooms

Before hosting public games, add encrypted connections, expiring invitations, recoverable seats, rate limits and room recovery after restarts. Test a full match with interrupted connections across networks. The current server is intended for loopback or a trusted LAN.

## Shared game library

A small launcher could list GuanDanLab and PokerLab, show which tables are running and reopen an existing session. Each game would keep its own release cycle, rules, strategy engine and private review data. A third game should only need to register its name, icon, launch command and health check.
