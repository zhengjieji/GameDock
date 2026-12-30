# GuanDanLab house rules

English · [简体中文](RULES.zh-CN.md) · [GuanDanLab](../README.md)

## Playing a deal

Four players sit opposite their partners. Deal two decks with jokers, 27 cards each. Both teams start at the chosen level. You lead the first deal in solo play. Friends' rooms pick the first leader at random.

Lead any legal combination. Play moves counterclockwise. Beat the current play or pass. You may rejoin if someone raises. When everyone else passes, the last player to play leads again. If they went out, their partner takes the lead, *catching the wind*.

### Announcing ten or fewer cards

You can always see your own count. Other players see it when you have ten or fewer cards left. A straight that takes you from 13 cards to 8 shows **8**. Play a pair next and it changes to **6**. Passing leaves the count unchanged. Your finishing place replaces it when you go out.

## Comparing cards

Singles and sets rank from big joker to small joker, then the level rank, then A down to 2 skipping the level rank. Suits never break ties.

| Play | Cards | Compare by |
| --- | --- | --- |
| Single, pair or triple | One, two or three of a rank | Rank |
| Full house | Triple and a different pair | Triple |
| Straight | Five consecutive ranks | High end |
| Consecutive pairs | Three pairs in sequence | High end |
| Consecutive triples | Two triples in sequence | High end |

Ordinary plays beat lower plays of the same type. Runs use printed ranks, including the level. An ace can be low or high. A–2–3–4–5 and 10–J–Q–K–A work but Q–K–A–2–3 does not. Identical jokers can form a pair, even in a full house. Jokers cannot join runs.

**Power plays, strongest first**

All four jokers → bombs of six or more cards → straight flush → five-card bomb → four-card bomb → ordinary plays.

A bomb contains four to ten cards of one rank. Longer bombs win, then higher ranks. A straight flush is a five-card run in one suit. Compare straight flushes by their high end.

## Wild hearts

Both hearts of the level rank are wild. Each can stand for any non-joker. Played alone or together as a pair, they keep their level rank. At level 7, a mixed-suit 5–6–7–8 plus ♥7 can make 4–8 or 5–9. Declare the run you intend. A wild can complete a straight flush or take a different suit for an ordinary straight.

## Arranging your hand

**Balanced** reduces loose cards while keeping ways to regain the lead. **Fewest** favors fewer plays. **Control** keeps bombs and straight flushes together when possible. The arranger considers cards already played and leaves locked groups in place. You can still play across groups or split a locked group.

## Levels and winning

The first player out wins the deal for their team. The winners gain **3 levels** if the partner finishes second, **2** for third or **1** for last. The deal ends as soon as partners take first and second or three players have finished. The winners' new level, capped at A, sets the next deal.

Your first deal playing your own A counts as attempt 1. Take first place with your partner in second or third to win the match. After three failed attempts your team drops to 2, even if you finished first and your partner finished last.

Each team counts its own attempts. When the other team sets the level, your count pauses. Even if both teams are at A, only the team setting the level can win the match that deal. If the room starts at A, the opening deal counts as attempt 1 for both teams. Only a match win brings up the final scoreboard.

After each deal, the table arranges the remaining cards using the Balanced strategy, with wild hearts shown in their groups. Unless the match is over, the next deal starts after 10 seconds. Choose 下一副 to start early in solo play. In a friend room, everyone must agree to start early.

## Before the next deal

- **Tribute.** Last place gives first place their highest card, excluding wild hearts. Choose among ties.
- **Double tribute.** If partners finished first and second, both opponents pay. First takes the higher card. On a tie each card travels clockwise to the adjacent winner.
- **Return.** Give a card ranked 10 or lower back to the player who paid you. The level rank counts above A even if printed low. If none qualify, return your lowest card. The player who paid first place leads.
- **Resistance.** If the payer holds both big jokers, skip the exchange. In double tribute the two payers can hold them between them. Each holder shows their big jokers and keeps them. First place leads.

During double tribute, each pair of choices is revealed together. This also applies to returns.

## Hints and review

Bots, hints and review suggestions use the acting player's hand, the level, seat order and public history up to that turn. The coach counts cards from earlier plays and treats passes as clues. It compares legal plays with passing, plans the remaining hand and looks for chances to help a partner or block an opponent.

AI 托管 lets the AI play your seat, including exchanges, until you take over, leave the seat or finish the match. Only you see the AI’s grouping of your remaining cards. Taking over keeps the original deadline. A timeout covers just one move and always passes when possible.

After each deal, open 四家回放 to replay the deal with all four hands visible. In 出牌对比, compare your moves with the AI’s suggestions and read the reasons behind them. Tap 重新出牌 to try a move again. The suggestions are ranked without estimating win rates.
