# Heads-up postflop solver

English · [简体中文](SOLVER.zh-CN.md)

PokerLab solves a no-rake game for two weighted ranges, an effective stack and a fixed set of bet sizes. Starting on the flop or turn, it evaluates every legal runout. The default is CFR+ on the CPU. Set `algorithm` to `"dcfr"` for discounted CFR.

## Edit a range

[Open the range editor](http://127.0.0.1:8787/lab). Pick a board and choose the player to edit. Set a weight, then drag across the grid to paint several hands. Use **查看** to inspect suited combinations without changing them. Undo a stroke with Ctrl+Z or ⌘Z.

To enter a range directly, expand **范围文本**. Try `QQ+ A5s-A2s:50% AK AsKd:0.25`. This selects queens or better, half of each suited wheel ace and every ace-king combination. The final entry changes A♠ K♦ to 25%. Later entries take precedence. The solver excludes hands blocked by the board.

![The board, bet sizes and weighted hand grid in the range editor](media/ranges.png)

## How often should you bluff?

On A♣ A♥ K♣ K♦ 2♦, the first player (OOP) holds either four aces or 3♣ 4♣ with equal probability. The second player (IP) always holds four kings. Both have 100 chips left in a 100-chip pot. A bet puts the entire stack in.

[Start the server](API-QUICKSTART.md) and [install the Python SDK](../sdk/README.md). Run this example with Python 3.11 or later.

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

## Read the result

OOP shoves almost every time with four aces and about half the time with 3♣ 4♣. That makes one in three shoves a bluff. IP pays 100 to contest a final pot of 300, so calling and folding have nearly equal value. OOP earns about **75 chips** on average across both hands.

- For each hand, `strategy` and `action_ev` follow the order of `actions`. The former gives action probabilities and the latter gives expected values in chips measured from the start of the solve.
- `gap` adds the gains each player could make by switching to a best response while the other keeps their strategy. Here it is about **0.033 chips** after 2,000 iterations. It measures convergence within the configured tree.
- To change the game, set `bets` to `[50, 100]` for half-pot and pot-sized bets, or give a hand a relative weight such as `{"combo": "3c4c", "weight": 0.5}`. A plain hand has weight 1.

## Save and resume

The example requests a checkpoint so you can keep the training state across server restarts. Run the following in the same Python session. Choose a fresh filename for each save.

```python
with open("river.rrcp", "xb") as out:
    client.checkpoint_to(job, out)

with open("river.rrcp", "rb") as saved:
    resumed = client.resume_checkpoint(saved, iterations=4000)

updated = result(resumed["id"])
print(updated["iterations"], updated["gap"])
```

The target is **4,000 total iterations**, so this adds 2,000. If the server still holds the completed job, `client.resume_job(job, iterations=4000)` returns a new job handle without transferring the file. Download checkpoints before stopping the server. Each file contains both ranges and the learned strategies.

## Developer references

- [Rust API](../crates/postflop-solver/src/lib.rs) · Call `postflop_solver::solve(&input)` with a `serde_json::Value`. Omit the server option `save_checkpoint`. Use `solve_with_checkpoint` for direct access to training state.
- [HTTP schema](../apps/arena-server/openapi.json) · For larger trees, preview the resource budget with `POST /api/jobs/estimate` before submitting to `POST /api/jobs`.
