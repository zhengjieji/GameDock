//! Test the public hint and delegated action against a separate rules tree.
//! For hidden hands compute the decision just once, before enumerating
//! every compatible deal. Never feed an allocation to the player.
use super::tests::oracle;
use crate::{
    ai::{delegated_play, suggest, View},
    cards::{resolve, Play},
    game::{Event, Game},
};

fn choose(g: &Game) -> Option<Play> {
    // Every absent card has been played. Unseen seat assignments are not inputs.
    let played: Vec<_> = (0..108)
        .filter(|id| !g.hands.iter().any(|h| h.contains(id)))
        .collect();
    let v = View {
        hand: &g.hands[g.turn],
        seat: g.turn,
        counts: g.hands.each_ref().map(Vec::len),
        level: g.level,
        levels: g.levels,
        ace_tries: g.active_attempts(),
        leader: g.leader,
        top: g.top.as_ref(),
        played: &played,
        history: &g.events,
    };
    let pick = suggest(&v).remove(0);
    assert_eq!(delegated_play(&v).map(|x| x.0), pick.play);
    pick.play
}

fn branch(g: &Game, play: Option<&Play>) -> Option<Game> {
    let mut next = g.clone();
    if let Some(p) = play {
        next.apply(g.turn, "play", &p.cards, &p.kind, p.high).ok()?;
    } else {
        next.apply(g.turn, "pass", &[], "", 0).ok()?;
    }
    Some(next)
}

// Enumerate physical subsets at the root, independently of the bot's move
// generator, duplicate collapsing, cache and search budget. Game::apply
// decides which declarations beat the last play, whether a pass is legal,
// and whether the trick closes with a wind.
fn branches(g: &Game) -> Vec<Game> {
    let hand = &g.hands[g.turn];
    let mut children: Vec<_> = branch(g, None).into_iter().collect();
    for bits in 1..1 << hand.len() {
        let cards: Vec<_> = hand
            .iter()
            .enumerate()
            .filter_map(|(i, &id)| (bits & (1 << i) != 0).then_some(id))
            .collect();
        for p in resolve(&cards, g.level) {
            if let Some(child) = branch(g, Some(&p)) {
                children.push(child);
            }
        }
    }
    children
}

// Count positions where the decision matters separately from forced
// passes and positions where all continuations score the same.
fn verify(g: &Game, action: &Option<Play>, children: &[Game]) -> bool {
    let points = |child: &Game| oracle(child, g.turn % 2);
    let scores: Vec<_> = children.iter().map(points).collect();
    let got = points(&branch(g, action.as_ref()).expect("bot chose a legal action"));
    let best = *scores.iter().max().unwrap();
    assert_eq!(
        got, best,
        "seat {} hands {:?} top {:?} action {:?} scores {:?}",
        g.turn, g.hands, g.top, action, scores
    );
    scores.iter().any(|&n| n != best)
}

// Start with an opponent winning first place. Their five is followed by
// our partner's eight. Either remaining seat can still claim the trick.
fn race(level: u8, mine: Vec<u8>, other: Vec<u8>) -> Game {
    let mut g = Game::new((0..108).collect(), level, 3);
    g.hands = [mine, other, vec![24], vec![12]];
    g.apply(3, "play", &[12], "", 0).unwrap();
    g.apply(0, "pass", &[], "", 0).unwrap();
    g.apply(1, "pass", &[], "", 0).unwrap();
    g.apply(2, "play", &[24], "", 0).unwrap();
    assert_eq!(g.finish, [3, 2]);
    g
}

fn take_wind(g: &mut Game) {
    g.apply(0, "pass", &[], "", 0).unwrap();
    g.apply(1, "pass", &[], "", 0).unwrap();
    assert_eq!(g.turn, 0);
    assert!(g.top.is_none());
}

#[test]
fn compare_stopping_three_cards_against_all_ten_allocations() {
    // Partner has finished first. The unseen cards are 777QQ. A straight
    // flush stops the opposing king but leaves four scattered singles.
    // Evaluate before revealing whether the leader can play three sevens.
    let hidden = [22u8, 23, 76, 94, 96];
    let mut g = Game::new((0..108).collect(), 13, 0);
    g.finish = vec![2];
    g.hands = [
        vec![16, 54, 66, 104, 14, 46, 64, 8, 72],
        hidden[3..].to_vec(),
        vec![],
        hidden[..3].to_vec(),
    ];
    g.leader = 3;
    g.top = Some(resolve(&[101], 13).remove(0));
    let pick = choose(&g);
    let flush = resolve(&[54, 46, 8, 66, 16], 13).remove(0);
    assert_eq!(flush.kind, "flush");
    let mut totals = [0; 2];
    for i in 0..5 {
        for j in 0..i {
            g.hands[1] = vec![hidden[i], hidden[j]];
            g.hands[3] = hidden
                .iter()
                .copied()
                .filter(|c| !g.hands[1].contains(c))
                .collect();
            for (score, action) in totals.iter_mut().zip([None, Some(&flush)]) {
                let mut next = branch(&g, action).unwrap();
                next.events.clear();
                *score += oracle(&next, 0);
            }
        }
    }
    assert_eq!(pick.is_none(), totals[0] > totals[1], "{totals:?}");
    // Passing wins a double in nine deals. The tenth concedes second
    // place, but the flush would have left our side last in every deal.
    assert_eq!(totals, [28, 10]);
}

#[test]
fn every_split_and_reply_in_a_six_card_race() {
    // Two players have gone out. Every unplayed card outside my hand
    // belongs to the last opponent. Check every 2–4, 3–3 and 4–2 split.
    let deck = [2, 4, 5, 8, 16, 53]; // wild, a pair, two singles, big joker
    let (mut deals, mut checked, mut decisive) = (0, 0, 0);
    for bits in 0u8..64 {
        if !(2..=4).contains(&bits.count_ones()) {
            continue;
        }
        let mut hands = [vec![], vec![]];
        for (i, &card) in deck.iter().enumerate() {
            hands[usize::from(bits & (1 << i) == 0)].push(card);
        }
        let [mine, other] = hands;
        let mut g = race(2, mine, other);
        // Seat zero can beat the exiting partner or take the wind.
        let check = |pos: &Game| verify(pos, &choose(pos), &branches(pos));
        decisive += usize::from(check(&g));
        checked += 1;
        take_wind(&mut g);
        let leads = branches(&g);
        decisive += usize::from(verify(&g, &choose(&g), &leads));
        checked += 1;
        for reply in leads.iter().filter(|child| child.winner.is_none()) {
            decisive += usize::from(check(reply));
            checked += 1;
        }
        deals += 1;
    }
    assert_eq!((deals, checked, decisive), (50, 303, 87));
}

#[test]
fn defend_the_third_ace_attempt_with_two_wilds() {
    // The opposing team already has first place. Every legal reply to
    // our line must still let us take third and send them back to two.
    fn stops(g: &Game) -> bool {
        if g.winner.is_some() {
            return g.levels[1] == 2;
        }
        if g.turn == 0 {
            branches(g).iter().any(stops)
        } else {
            branches(g).iter().all(stops)
        }
    }
    let mut g = race(14, vec![50, 104, 36, 15, 28, 4, 32, 39], vec![9, 41]);
    g.level_team = Some(1);
    g.levels = [10, 14];
    g.mountain = [0, 3];
    take_wind(&mut g);
    // The previous cutoff skipped the entire search and led a three.
    // The other hand is exactly 4,Q. Leading a five defends the match.
    let lead = |id| branch(&g, resolve(&[id], 14).first()).unwrap();
    assert!(!stops(&lead(4)));
    assert!(stops(&lead(15)));
    assert!(stops(&branch(&g, choose(&g).as_ref()).unwrap()));
}

#[test]
fn one_public_decision_covers_or_yields_across_every_allocation() {
    for lead in [53, 12] {
        let mut g = Game::new((0..108).collect(), 2, 2);
        g.hands = [vec![8, 9, 10, 11, 16], vec![24], vec![28, lead], vec![32]];
        g.apply(2, "play", &[lead], "", 0).unwrap();
        g.apply(3, "pass", &[], "", 0).unwrap();
        let action = choose(&g);
        if lead == 53 {
            assert!(action.is_none());
        } else {
            assert_eq!(action.as_ref().unwrap().kind, "bomb");
        }
        // All six ways of assigning the three unseen singles. A pass on
        // the low five was voluntary and doesn't rule out any assignment.
        let (mut checked, mut decisive) = (0, 0);
        for a in [24, 28, 32] {
            for b in [24, 28, 32].into_iter().filter(|&b| b != a) {
                g.hands[1][0] = a;
                g.hands[2][0] = b;
                g.hands[3][0] = 24 + 28 + 32 - a - b;
                decisive += usize::from(verify(&g, &action, &branches(&g)));
                checked += 1;
            }
        }
        // On one joker allocation either action gives the same result.
        // On every other deal the wrong decision costs at least a level.
        assert_eq!((checked, decisive), (6, if lead == 53 { 5 } else { 6 }));
    }
}

#[test]
fn send_to_a_revealed_joker_with_no_access_to_the_other_two_hands() {
    let mut g = Game::new((0..108).collect(), 2, 0);
    g.hands = [vec![4, 16, 32], vec![20], vec![53], vec![24]];
    // Both red jokers were shown during resistance. One has gone.
    g.events.push(Event {
        seat: 0,
        action: "resist".into(),
        play: None,
        to: Some(1),
        jokers: Some([2, 0]),
        report: None,
        timeout: false,
        autoplay: false,
    });
    let action = choose(&g);
    assert_eq!(action.as_ref().unwrap().cards, [32]);
    for _ in 0..2 {
        assert!(verify(&g, &action, &branches(&g)));
        g.hands.swap(1, 3);
    }
}
