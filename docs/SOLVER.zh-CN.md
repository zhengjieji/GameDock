# 双人翻后求解器

[English](SOLVER.md) · 简体中文

PokerLab 根据双方的带权范围、有效筹码和指定的下注尺度，求解无抽水的双人牌局。从翻牌或转牌开始求解时，会计算所有合法的后续发牌。默认在 CPU 上运行 CFR+，将 `algorithm` 设为 `"dcfr"` 可切换到折扣式 CFR。

## 编辑手牌范围

[打开范围编辑器](http://127.0.0.1:8787/lab)，选好公共牌和要编辑的一方。设定权重，拖过矩阵中的多个格子即可批量修改。选「查看」可以检查各花色组合。按 Ctrl+Z 或 ⌘Z 撤销整次拖动。

展开「范围文本」，试着输入 `QQ+ A5s-A2s:50% AK AsKd:0.25`。这会选中 QQ、KK、AA，权重各为 50% 的 A5s 至 A2s，以及所有 AK 组合。最后一项将 A♠ K♦ 的权重改为 25%。重复指定时以后一次为准。求解会自动排除与公共牌冲突的组合。

![范围编辑器中的公共牌、下注尺度和手牌权重](media/ranges.png)

## 应该多频繁地诈唬？

河牌面为 A♣ A♥ K♣ K♦ 2♦。先手方（OOP）有一半机会拿到四条 A，另一半机会拿到 3♣ 4♣。后手方（IP）始终持有四条 K。底池有 100 枚筹码，双方各剩 100 枚，下注即全下。

先[启动服务器](API-QUICKSTART.zh-CN.md)并[安装 Python SDK](../sdk/README.zh-CN.md)，再用 Python 3.11 或更高版本运行以下示例。

```python
from pokerlab import Client

client = Client()
job = client.submit({
    "board": ["Ac", "Ah", "Kc", "Kd", "2d"],
    "oop": ["AsAd", "3c4c"], "ip": ["KsKh"],
    "pot": 100, "stack": 100, "bets": [100],
    "iterations": 2000, "save_checkpoint": True,
})

def result(job_id):
    state = client.wait(job_id)
    if state["status"] != "done":
        raise RuntimeError(state.get("error") or state["status"])
    return state["result"]

report = result(job)
print(f"OOP EV {report['oop_ev']:.2f}, gap {report['gap']:.4f}")
root = report["nodes"][0]
for hand in root["combos"]:
    for action, freq, ev in zip(root["actions"], hand["strategy"], hand["action_ev"], strict=True):
        print(f"{hand['combo']}  {action['label']:12} {freq:7.2%}  EV {ev:.2f}")
```

## 读懂结果

OOP 拿到四条 A 时几乎总是全下，拿到 3♣ 4♣ 时约有一半的概率全下。因此，每三次全下中约有一次是诈唬。IP 跟注 100 枚筹码就能争夺最终 300 枚筹码的底池，此时跟注和弃牌的期望收益几乎相同。对两种手牌取平均，OOP 的期望收益约为 **75 枚筹码**。

- 每手牌的 `strategy` 和 `action_ev` 都与 `actions` 的顺序一一对应，分别给出行动概率和从求解起点计算的期望收益（EV），单位为筹码。
- 假设对手维持原策略，计算自己改用最佳回应能增加多少收益。把双方各自能增加的收益相加，就得到 `gap`。本例迭代 2,000 轮后约为 **0.033 枚筹码**。这个数值反映给定下注树内的收敛程度。
- 试试把 `bets` 改为 `[50, 100]`，让玩家可以下半池或满池。也可以用 `{"combo": "3c4c", "weight": 0.5}` 调整手牌的相对权重，未指定时权重为 1。

## 保存检查点并续算

上面的示例启用了检查点，服务器重启后仍可从本地文件恢复训练进度。在同一个 Python 会话中继续运行以下代码。每次保存请使用新的文件名。

```python
with open("river.rrcp", "xb") as out:
    client.checkpoint_to(job, out)

with open("river.rrcp", "rb") as saved:
    resumed = client.resume_checkpoint(saved, iterations=4000)

updated = result(resumed["id"])
print(updated["iterations"], updated["gap"])
```

这里的目标是**总共迭代 4,000 轮**，因此会再算 2,000 轮。如果服务器还保留着已完成的任务，直接调用 `client.resume_job(job, iterations=4000)` 即可获取新任务，无需传输文件。请在关闭服务器前下载检查点。文件包含双方的范围和训练所得的策略。

## 开发参考

- [Rust 接口](../crates/postflop-solver/src/lib.rs) · 将 `serde_json::Value` 传给 `postflop_solver::solve(&input)`，省略服务端选项 `save_checkpoint`。需要直接访问训练状态时可调用 `solve_with_checkpoint`。
- [HTTP 接口定义](../apps/arena-server/openapi.json) · 对于规模较大的下注树，可先通过 `POST /api/jobs/estimate` 估算资源需求，再向 `POST /api/jobs` 提交任务。
