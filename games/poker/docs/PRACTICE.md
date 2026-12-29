# Practice a hand

English · [简体中文](PRACTICE.zh-CN.md) · [PokerLab](../README.md)

You hold **A♠ K♠** on the button at a six-handed table. Stacks start at 100 big blinds. With blinds of 5/10, the hijack opens to 25, you raise to 83 and the hijack calls. The flop is **T♠ 9♥ 8♦**. Your opponent checks. There are 181 chips in the pot.

Would you check back or bet 60?

[Open the exercise](http://127.0.0.1:8787/practice?players=6&scene=cbet&hand=AsKs&ranks=T98#flops) after starting PokerLab. Select T♠ 9♥ 8♦ at 100 BB and choose an action. To practice a mixed strategy, switch to **配频率** and divide 100% between the actions.

Use the arrow keys to move between actions and press Enter to choose one. In individual drills, **换一手** skips the hand without affecting your score.

## Read the feedback

![PokerLab compares checking and betting with ace-king of spades](media/flop.png)

| Action | Frequency | EV in chips | EV loss |
| --- | ---: | ---: | ---: |
| Check | 99.85% | 95.10 | 0 |
| Bet 60 | 0.15% | 90.54 | 4.57 |

For these ranges and bet sizes, checking earns about **4.57 chips** more on average. The bet wins immediately about 56% of the time, but that still leaves a valuable option on the table. Checking gets you to the turn for free with two overcards and a backdoor flush draw.

**Frequency** tells you how often the solved strategy takes an action. **EV loss** compares its expected return with the highest EV here. A rare action can have almost the same value as a frequent one. For a mix, the trainer weights each action’s EV by the percentage you entered.

Open **如果改变后续打法** to see how much you could earn by playing later decisions optimally against the same opponent strategy. Here, even the better continuation after betting earns only 92.16 chips. If the ranking is too uncertain, PokerLab shows the comparison without assigning a grade.

Select **重试** to try another line. After you answer, PokerLab compares the new EV with your first attempt on this question. In a frequency drill, you also see the change in frequency deviation. Retrying leaves your first score and mistake queue intact.

Choose **高损失优先** when reviewing mistakes to retry the most costly decisions first. PokerLab ranks each mistake by its latest EV loss as a fraction of the pot before you acted. This keeps results comparable across stakes.

## Review decisions

Choose **复盘** in a preflop or postflop drill. The list opens on the largest reliable EV loss relative to the pot. Select **最近作答** for the latest decisions or filter by street. Expand a decision to see every action, strategy frequency and EV. **策略 EV** weights the action EVs by the reference frequencies. **重练这一步** hides the answer and compares your new EV with the original.

Each page keeps its latest 100 decisions in the current tab when session storage is available. **清空记录** clears that page’s history. In a set, **本组成绩** shows the opening decision and each continuation. Only the opening answer counts toward the set score.

For example, if you have already put in 33 and face a raise, folding now costs zero additional chips. The 33 is already in the pot. The review uses EV at each decision, so compare actions within a step. Adding successive gaps would count overlapping parts of the hand.

## Explore the range

Select **范围分析** and choose AKs in the grid. Switch to **EV** to compare A♠ K♠ with the other suited combinations, or use **行动 EV 差** to see how the gap between two actions changes with the suits.

For hands you played, use [hand review](http://127.0.0.1:8787/#hand-review). Multiway estimates depend on the simulated opponents and sample size. Check the uncertainty before drawing conclusions from a small EV difference.

At the table, choose normal speed, double speed or no animation. In the replayer, set the speed from 0.5× to 2× and turn on **轮到我时暂停** to stop at your own decisions. Step with the arrow keys or use Home and End to jump to the first and last frames.

[Solver example](SOLVER.md) · [Try an all-in call](http://127.0.0.1:8787/practice/calls)
